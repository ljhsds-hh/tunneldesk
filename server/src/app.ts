import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  AppConfig,
  AppSnapshot,
  BastionProfile,
  BastionPublicProfile,
  ConnectionType,
  HostConfig,
  HostPublicConfig,
  MappingConfig,
  ProxySettings,
  VmPowerPhase,
  VmPowerSnapshot,
} from './types.js';
import { ConfigStore, clampPort, defaultConfig, ensureAppDirs, sanitizeProxy } from './config/store.js';
import { Logger } from './util/logger.js';
import { summarizeError } from './util/text.js';
import { appDataDir, keysDir, newId } from './util/paths.js';
import { isPortFree, isValidHostname, isValidPort } from './util/net.js';
import { SshLink } from './ssh/link.js';
import { connectClient, execOnClient, powershell } from './ssh/client.js';
import { provisionHost, verifyKeyLogin } from './ssh/provision.js';
import { loadHostCredentials } from './ssh/keys.js';
import {
  FirewallManager,
  buildRuleRemovalScript,
  firewallOwned,
  type FirewallDesiredPort,
} from './firewall/manager.js';
import {
  clearGroupInConfig,
  normalizeGroupName,
  normalizeGroupOrder,
  renameGroupInConfig,
} from './config/groups.js';
import { ForwardManager } from './forward/manager.js';
import { HttpProxyServer } from './proxy/httpProxy.js';
import { BastionManager, publicBastionProfile } from './bastion/manager.js';
import { BASTION_LOCAL_PORT } from './bastion/command.js';
import { encryptPassword } from './bastion/dpapi.js';
import { cleanRdpDir } from './bastion/rdp.js';
import { validateBastionInput } from './bastion/validate.js';
import { VmPowerController, isVmStoppedOrStopping, resolveGuardDecision } from './bastion/vm.js';
import { maskSecrets } from './bastion/mask.js';
import { buildDiagnosticsReport } from './util/diagnostics.js';
import { APP_VERSION } from './version.js';

export interface SetupHostInput {
  name?: string;
  connectionType?: ConnectionType;
  host: string;
  port: number;
  username: string;
  password: string;
  /** password：用一次性密码安装新公钥；key：使用已有私钥。 */
  authMode?: 'password' | 'key';
  privateKey?: string;
  passphrase?: string;
}

export interface BastionInput {
  name?: string;
  resourceGroup?: string;
  targetResourceId?: string;
  rdpUsername?: string;
  rdpPassword?: string;
  clearRdpPassword?: boolean;
  autoStartTunnel?: boolean;
  rdpUseAllMonitors?: boolean;
}

export interface HostConnectionInput {
  connectionType: ConnectionType;
  host?: string;
  port?: number;
}

export interface MappingInput {
  name?: string;
  hostId: string;
  bindAddress?: string;
  localPort: number;
  targetHost: string;
  targetPort: number;
  enabled?: boolean;
  syncFirewall?: boolean;
  autoStart?: boolean;
  group?: string;
}

const VM_GUARD_TTL_MS = 5 * 60_000;
const VM_STOPPED_MESSAGE = 'VM 当前已关机，请先在「连接管理 → Azure Bastion → VM 电源」启动';
const RESTORE_TUNNEL_RETRY_MS = 10_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

export class AppError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

/**
 * Application service: owns configuration, the SSH link, both businesses and
 * the aggregated runtime state consumed by the console UI.
 */
export class App extends EventEmitter {
  // File logging is disabled under Vitest so unit tests never touch the real
  // %APPDATA%\TunnelDesk directory.
  readonly logger = new Logger({
    fileDir: process.env.VITEST ? undefined : path.join(appDataDir(), 'logs'),
  });
  readonly store = new ConfigStore();
  readonly link: SshLink;
  readonly forward: ForwardManager;
  readonly firewall: FirewallManager;
  readonly proxy: HttpProxyServer;
  readonly bastion: BastionManager;
  readonly vmPower: VmPowerController;
  readonly startedAt = Date.now();

  private ticker: NodeJS.Timeout | null = null;
  private firewallTimer: NodeJS.Timeout | null = null;
  private firewallChain: Promise<unknown> = Promise.resolve();
  private previous = new Map<string, { bytesIn: number; bytesOut: number }>();
  private previousProxy = { bytesIn: 0, bytesOut: 0 };
  private rates = new Map<string, { rateIn: number; rateOut: number }>();
  private proxyRate = { rateIn: 0, rateOut: 0 };
  private frameCache: { at: number; body: string } | null = null;

  constructor() {
    super();
    this.link = new SshLink(this.logger);
    this.forward = new ForwardManager(this.link, this.logger);
    this.firewall = new FirewallManager(this.link, this.logger);
    const settings = defaultConfig().proxy;
    this.proxy = new HttpProxyServer(this.link, this.logger, settings);
    this.bastion = new BastionManager({
      logger: this.logger,
      profile: () => this.store.get().bastion,
      dataDir: () => appDataDir(),
      // 隧道意外退出时先读一次电源相位：VM 已被外部停机就不再空转重连。
      readPowerPhase: () => this.vmPower.readPhase().catch(() => null),
    });
    this.vmPower = new VmPowerController({
      logger: this.logger,
      profile: () => this.store.get().bastion,
      beforeStop: async () => {
        this.link.disconnect();
        await this.bastion.stopAll();
      },
      afterRunning: () => this.restoreBastionTunnel(),
    });

    this.link.on('state', () => this.emit('change'));
    this.link.on('online', () => {
      void this.handleOnline();
    });
    this.bastion.on('change', () => this.emit('change'));
    this.vmPower.on('change', () => this.emit('change'));
    this.bastion.on('down', () => {
      // 隧道不可用时暂停 SSH 自动重连，避免对 127.0.0.1:50022 的必然失败重试。
      this.link.setAutoReconnect(false);
    });
    this.bastion.on('ready', () => {
      void this.handleBastionReady();
    });
    this.store.on('warning', (message: string) => this.logger.warn('config', message));
  }

  async init(): Promise<void> {
    ensureAppDirs();
    cleanRdpDir(path.join(appDataDir(), 'rdp'));
    const config = await this.store.load();
    this.link.setAutoReconnect(config.settings.reconnect);
    await this.forward.sync(config.mappings);

    if (config.proxy.enabled) {
      await this.proxy.apply(config.proxy);
    }

    const host = this.store.getActiveHost();
    if (host && host.connectionType === 'azure-bastion') {
      const profile = config.bastion;
      if (!profile) {
        this.logger.warn('bastion', 'Bastion 配置缺失，请在「连接管理」重新保存配置');
      } else if (profile.autoStartTunnel) {
        this.logger.info('app', `正在启动 Azure Bastion 隧道（${BASTION_LOCAL_PORT}）`);
        void this.autoStartBastionTunnel().catch((error: Error) => {
          this.logger.warn('bastion', `隧道自动启动失败：${summarizeError(error)}`);
        });
      } else {
        this.logger.info('bastion', '自动启动已关闭，请先手动启动 50022 隧道');
      }
    } else if (host && config.settings.reconnect) {
      this.logger.info('app', `正在连接 ${host.name} (${host.host}:${host.port})`);
      this.link.connect(host).catch(() => undefined);
    }

    this.ticker = setInterval(() => this.tick(), 1000);
    this.ticker.unref();

    // Low-frequency reconciliation catches rules left behind after a crash or power loss.
    this.firewallTimer = setInterval(() => {
      if (!this.link.isOnline()) return;
      void this.syncFirewall().catch(() => undefined);
    }, 60 * 60 * 1000);
    this.firewallTimer.unref();
  }

  async shutdown(): Promise<void> {
    if (this.ticker) clearInterval(this.ticker);
    if (this.firewallTimer) clearInterval(this.firewallTimer);
    this.vmPower.cancel();
    this.link.disconnect();
    await this.bastion.shutdown();
    await this.proxy.stop();
    await this.forward.stopAll();
    this.logger.close();
  }

  snapshot(): AppSnapshot {
    const config = this.store.get();
    const host = this.store.getHost(config.activeHostId);
    const mappings = config.mappings.map((mapping) => ({
      ...mapping,
      runtime: {
        ...this.forward.runtimeFor(mapping.id),
        rateIn: this.rates.get(mapping.id)?.rateIn ?? 0,
        rateOut: this.rates.get(mapping.id)?.rateOut ?? 0,
      },
    }));
    return {
      serverTime: new Date().toISOString(),
      version: APP_VERSION,
      uptimeMs: Date.now() - this.startedAt,
      dataDir: appDataDir(),
      settings: config.settings,
      link: { ...this.link.info(), hostLabel: host?.name ?? null },
      host: host ? publicHost(host) : null,
      bastion: { ...this.bastion.snapshot(), vm: this.vmPower.snapshot() },
      mappings,
      mappingGroupOrder: config.mappingGroupOrder,
      proxy: {
        ...config.proxy,
        runtime: {
          ...this.proxy.runtime,
          rateIn: this.proxyRate.rateIn,
          rateOut: this.proxyRate.rateOut,
        },
      },
      firewall: {
        rules: this.firewall.rules,
        lastReconciledAt: this.firewall.lastReconciledAt,
        lastError: this.firewall.lastError,
        removedOrphans: this.firewall.removedOrphans,
      },
      // The streaming frame only needs enough history to paint the overview;
      // the full buffer is served on demand by GET /api/logs.
      proxyLogs: this.proxy.logs.slice(0, 50),
      logs: this.logger.list().slice(-30),
    };
  }

  /**
   * Serialized snapshot shared by every SSE client for a short window.
   * Without this, each open tab re-serializes the same structure every second.
   */
  snapshotFrame(): string {
    const now = Date.now();
    if (this.frameCache && now - this.frameCache.at < 250) return this.frameCache.body;
    const body = JSON.stringify(this.snapshot());
    this.frameCache = { at: now, body };
    return body;
  }

  /** Sanitized JSON report for troubleshooting; safe to share. */
  diagnosticsArtifact(): { filename: string; body: string } {
    const snapshot = this.snapshot();
    snapshot.logs = this.logger.list();
    snapshot.proxyLogs = this.proxy.logs;
    return buildDiagnosticsReport({
      snapshot,
      dataDir: appDataDir(),
      bastion: this.store.get().bastion,
    });
  }

  getConfig(): AppConfig {
    return this.store.get();
  }

  // ---------------------------------------------------------------- hosts

  async setupHost(input: SetupHostInput): Promise<HostPublicConfig> {
    const connectionType: ConnectionType =
      input.connectionType === 'azure-bastion' ? 'azure-bastion' : 'ssh';
    const authMode = input.authMode === 'key' ? 'key' : 'password';
    const username = String(input.username ?? '').trim();
    let host = String(input.host ?? '').trim();
    let port = clampPort(input.port, 22);

    if (!username) throw new AppError('请填写 SSH 用户名');
    if (authMode === 'password' && !input.password) throw new AppError('请填写 SSH 密码');
    if (authMode === 'key') {
      if (!String(input.privateKey ?? '').trim()) throw new AppError('请选择或粘贴私钥内容');
      if (String(input.privateKey).length > 128 * 1024) throw new AppError('私钥内容过大');
      if ((input.passphrase?.length ?? 0) > 256) throw new AppError('私钥口令过长（最多 256 个字符）');
    }

    if (connectionType === 'azure-bastion') {
      const profile = this.store.get().bastion;
      if (!profile) throw new AppError('请先完成 Azure Bastion 配置', 409);
      host = '127.0.0.1';
      port = BASTION_LOCAL_PORT;
      await this.assertVmRunning();
      try {
        await this.bastion.ensure();
      } catch (error) {
        throw new AppError(`Azure Bastion 隧道不可用：${summarizeError(error, 400)}`, 502);
      }
    } else {
      if (!isValidHostname(host)) throw new AppError('主机地址不合法');
    }

    if (
      this.store.get().hosts.some(
        (item) => item.host === host && item.username === username && item.port === port,
      )
    ) {
      throw new AppError('该主机已存在，请直接连接或先删除旧配置');
    }

    const id = newId('host');
    const comment = authMode === 'key' ? `imported@${id}` : `tunneldesk@${id}`;
    const now = new Date().toISOString();
    let record: HostConfig;

    if (authMode === 'key') {
      this.logger.info('host', `开始使用已有私钥配置 ${username}@${host}:${port}`);
      const keyPath = path.join(keysDir(), `${id}_key`);
      let cipher: string | null = null;
      let fingerprint: string | null = null;
      try {
        fs.mkdirSync(keysDir(), { recursive: true });
        fs.writeFileSync(keyPath, String(input.privateKey ?? ''), { encoding: 'utf8', mode: 0o600 });
        if (input.passphrase) cipher = await encryptPassword(input.passphrase);
        const session = await connectClient({
          host,
          port,
          username,
          privateKeyPem: String(input.privateKey ?? ''),
          passphrase: input.passphrase,
          readyTimeoutMs: 15000,
        });
        fingerprint = session.hostKeyFingerprint;
        session.client.end();
      } catch (error) {
        fs.rmSync(keyPath, { force: true });
        throw new AppError(`私钥登录失败：${summarizeError(error, 500)}`, 502);
      }
      record = {
        id,
        name: (input.name ?? host).trim() || host,
        connectionType,
        host,
        port,
        username,
        keyPath,
        keyComment: comment,
        hostKeyFingerprint: fingerprint,
        keyPassphraseCipher: cipher,
        createdAt: now,
        updatedAt: now,
      };
    } else {
      this.logger.info('host', `开始为 ${username}@${host}:${port} 配置密钥登录`);
      let provisioned;
      try {
        provisioned = await provisionHost({
          id,
          name: input.name ?? host,
          host,
          port,
          username,
          password: input.password,
          keysDir: keysDir(),
        });
      } catch (error) {
        throw new AppError(`SSH 配置失败：${summarizeError(error, 500)}`, 502);
      }
      record = {
        id,
        name: (input.name ?? host).trim() || host,
        connectionType,
        host,
        port,
        username,
        keyPath: provisioned.keyPath,
        keyComment: comment,
        hostKeyFingerprint: provisioned.hostKeyFingerprint,
        keyPassphraseCipher: null,
        createdAt: now,
        updatedAt: now,
      };
    }

    await this.store.update((draft) => {
      draft.hosts.push(record);
      draft.activeHostId = record.id;
    });

    this.logger.info('host', `密钥登录已配置完成：${record.name}`);
    this.link.disconnect();
    this.link.setAutoReconnect(this.store.get().settings.reconnect);
    await this.link.connect(record).catch((error: Error) => {
      this.logger.warn('host', `首次连接失败：${summarizeError(error)}`);
    });
    return publicHost(record);
  }

  async activateHost(id: string): Promise<void> {
    const host = this.store.getHost(id);
    if (!host) throw new AppError('主机不存在', 404);
    this.link.disconnect();
    this.firewall.reset();
    await this.store.update((draft) => {
      draft.activeHostId = id;
    });
    this.logger.info('host', `已切换到主机 ${host.name}（${host.username}@${host.host}:${host.port}）`);
    await this.prepareBastion(host);
    this.link.setAutoReconnect(this.store.get().settings.reconnect);
    await this.link.connect(host).catch(() => undefined);
  }

  async updateHostConnection(id: string, input: HostConnectionInput): Promise<void> {
    const existing = this.store.getHost(id);
    if (!existing) throw new AppError('主机不存在', 404);
    if (input.connectionType !== 'ssh' && input.connectionType !== 'azure-bastion') {
      throw new AppError('连接方式不合法');
    }

    let host = existing.host;
    let port = existing.port;
    if (input.connectionType === 'azure-bastion') {
      if (!this.store.get().bastion) throw new AppError('请先完成 Azure Bastion 配置', 409);
      host = '127.0.0.1';
      port = BASTION_LOCAL_PORT;
    } else {
      if (input.host !== undefined) host = String(input.host).trim();
      if (input.port !== undefined) port = clampPort(input.port, existing.port);
      if (!isValidHostname(host)) throw new AppError('主机地址不合法');
      if (!isValidPort(port)) throw new AppError('SSH 端口不合法');
    }

    if (
      this.store.get().hosts.some(
        (item) =>
          item.id !== id &&
          item.host === host &&
          item.port === port &&
          item.username === existing.username,
      )
    ) {
      throw new AppError('已存在相同地址与用户名的主机，请先删除旧配置');
    }

    const wasActive = this.store.get().activeHostId === id;
    if (wasActive) this.link.disconnect();
    await this.store.update((draft) => {
      const record = draft.hosts.find((item) => item.id === id);
      if (!record) throw new AppError('主机不存在', 404);
      record.connectionType = input.connectionType;
      record.host = host;
      record.port = port;
      record.updatedAt = new Date().toISOString();
    });
    this.emit('change');

    if (!wasActive) return;
    const updated = this.store.getHost(id);
    if (!updated) return;
    try {
      await this.prepareBastion(updated);
    } catch (error) {
      this.logger.warn('host', `连接方式已切换，但隧道未就绪：${summarizeError(error)}`);
      return;
    }
    await this.link.connect(updated).catch(() => undefined);
  }

  async renameHost(id: string, name: string): Promise<void> {
    if (!name.trim()) throw new AppError('名称不能为空');
    await this.store.update((draft) => {
      const host = draft.hosts.find((item) => item.id === id);
      if (!host) throw new AppError('主机不存在', 404);
      host.name = name.trim();
      host.updatedAt = new Date().toISOString();
    });
  }

  /**
   * Removes a host together with its mappings, and - the part that used to be
   * silently skipped - the firewall rules those mappings own on that host.
   * For a non-active host the rules are cleaned through a short-lived SSH
   * connection, otherwise they would survive forever: reconciliation only ever
   * runs against the active host.
   */
  async removeHost(
    id: string,
  ): Promise<{ mappingsRemoved: number; rulesCleaned: number; cleanupNote: string | null }> {
    const config = this.store.get();
    const host = this.store.getHost(id);
    if (!host) throw new AppError('主机不存在', 404);
    const isActive = config.activeHostId === id;
    const ownedMappings = config.mappings.filter((mapping) => mapping.hostId === id);
    const ruleIds = config.mappings
      .filter((mapping) => mapping.hostId === id && firewallOwned(mapping))
      .map((mapping) => mapping.id);

    let rulesCleaned = 0;
    let cleanupNote: string | null = null;
    if (ruleIds.length > 0) {
      try {
        rulesCleaned = await this.purgeRules(host, ruleIds, isActive);
        if (rulesCleaned > 0) {
          this.logger.info('firewall', `删除主机 ${host.name} 前已清理 ${rulesCleaned} 条规则`);
        }
      } catch (error) {
        cleanupNote = `有 ${ruleIds.length} 条 B 侧防火墙规则未能清理：${summarizeError(error)}`;
        this.logger.warn('firewall', cleanupNote);
      }
    }

    if (isActive) this.link.disconnect();
    await this.store.update((draft) => {
      draft.hosts = draft.hosts.filter((item) => item.id !== id);
      draft.mappings = draft.mappings.filter((mapping) => mapping.hostId !== id);
      if (draft.activeHostId === id) draft.activeHostId = draft.hosts[0]?.id ?? null;
    });
    this.firewall.reset();
    await this.forward.sync(this.store.get().mappings);
    this.logger.info(
      'host',
      `已删除主机 ${host.name}${ownedMappings.length > 0 ? `，同时删除 ${ownedMappings.length} 条映射` : ''}`,
    );
    this.emit('change');
    return { mappingsRemoved: ownedMappings.length, rulesCleaned, cleanupNote };
  }

  /**
   * Removes the named rules from `host`. Uses the live link when the host is
   * the active one, otherwise opens a temporary connection with the stored key.
   * Never touches rules outside the `TunnelDesk-` namespace.
   */
  private async purgeRules(host: HostConfig, mappingIds: string[], isActive: boolean): Promise<number> {
    if (mappingIds.length === 0) return 0;
    const script = `${buildRuleRemovalScript(mappingIds)}; Write-Output 'PURGED'`;
    if (isActive && this.link.isOnline()) {
      await this.link.exec(powershell(script), 15000);
      return mappingIds.length;
    }

    let privateKey: string;
    let passphrase: string | undefined;
    try {
      const credentials = await loadHostCredentials(host);
      privateKey = credentials.privateKey.toString('utf8');
      passphrase = credentials.passphrase;
    } catch (error) {
      throw new Error(`无法读取该主机的私钥：${summarizeError(error)}`);
    }
    const { client } = await connectClient({
      host: host.host,
      port: host.port,
      username: host.username,
      privateKeyPem: privateKey,
      passphrase,
      readyTimeoutMs: 8000,
      expectedFingerprint: host.hostKeyFingerprint,
    });
    try {
      await execOnClient(client, powershell(script), 10000);
      return mappingIds.length;
    } finally {
      try {
        client.end();
      } catch {
        client.destroy();
      }
    }
  }

  async connect(): Promise<void> {
    const host = this.store.getActiveHost();
    if (!host) throw new AppError('尚未配置主机');
    this.link.setAutoReconnect(this.store.get().settings.reconnect);
    await this.prepareBastion(host);
    await this.link.connect(host);
  }

  /**
   * Trusts the host key observed during the failed handshake and reconnects.
   * The new fingerprint always comes from the live link, never from the client,
   * so a stale or forged request cannot whitelist an arbitrary key.
   */
  async trustHostFingerprint(id: string): Promise<{ fingerprint: string }> {
    const host = this.store.getHost(id);
    if (!host) throw new AppError('主机不存在', 404);
    if (this.store.get().activeHostId !== id) throw new AppError('只能确认当前活动主机的指纹', 409);
    const mismatch = this.link.info().hostKeyMismatch;
    if (!mismatch) throw new AppError('没有待确认的主机指纹', 409);

    await this.store.update((draft) => {
      const record = draft.hosts.find((item) => item.id === id);
      if (!record) throw new AppError('主机不存在', 404);
      record.hostKeyFingerprint = mismatch.actual;
      record.updatedAt = new Date().toISOString();
    });
    this.logger.info('ssh', `已确认主机 ${host.name} 的新指纹 ${mismatch.actual}`);
    this.emit('change');

    const updated = this.store.getHost(id);
    if (updated) {
      await this.link.connect(updated).catch((error: Error) => {
        this.logger.warn('ssh', `确认指纹后连接失败：${summarizeError(error)}`);
      });
    }
    return { fingerprint: mismatch.actual };
  }

  async disconnect(): Promise<void> {
    this.link.disconnect();
  }

  async testHost(id: string): Promise<{ ok: boolean; message: string }> {
    const host = this.store.getHost(id);
    if (!host) throw new AppError('主机不存在', 404);
    if (this.store.get().activeHostId === id && this.link.info().hostKeyMismatch) {
      return { ok: false, message: '主机指纹已变更，请先在连接卡片确认新指纹' };
    }
    await this.prepareBastion(host);
    const ok = await verifyKeyLogin(host);
    return {
      ok,
      message: ok ? '密钥登录正常，SSH 通道可用' : '密钥登录失败，请检查 B 的 OpenSSH 配置或重新配置密钥',
    };
  }

  /**
   * Replaces the private key of an existing host. The new key is verified
   * before the old one is touched, so a wrong key or passphrase leaves the
   * current working configuration intact.
   */
  async reimportHostKey(
    id: string,
    input: { privateKey: string; passphrase?: string },
  ): Promise<{ ok: true }> {
    const host = this.store.getHost(id);
    if (!host) throw new AppError('主机不存在', 404);
    const privateKey = String(input.privateKey ?? '');
    if (!privateKey.trim()) throw new AppError('请选择或粘贴私钥内容');
    if (privateKey.length > 128 * 1024) throw new AppError('私钥内容过大');
    if ((input.passphrase?.length ?? 0) > 256) throw new AppError('私钥口令过长（最多 256 个字符）');

    await this.prepareBastion(host);

    let fingerprint: string | null = null;
    try {
      const session = await connectClient({
        host: host.host,
        port: host.port,
        username: host.username,
        privateKeyPem: privateKey,
        passphrase: input.passphrase,
        readyTimeoutMs: 15000,
        expectedFingerprint: host.hostKeyFingerprint,
      });
      fingerprint = session.hostKeyFingerprint;
      session.client.end();
    } catch (error) {
      throw new AppError(`新私钥验证失败：${summarizeError(error, 500)}`, 502);
    }

    let cipher: string | null = null;
    if (input.passphrase) {
      try {
        cipher = await encryptPassword(input.passphrase);
      } catch (error) {
        throw new AppError(`口令加密失败：${summarizeError(error, 500)}`, 500);
      }
    }

    const tempPath = `${host.keyPath}.new`;
    try {
      fs.mkdirSync(path.dirname(host.keyPath), { recursive: true });
      fs.writeFileSync(tempPath, privateKey, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tempPath, host.keyPath);
    } catch (error) {
      fs.rmSync(tempPath, { force: true });
      throw new AppError(`写入新私钥失败：${summarizeError(error, 500)}`, 500);
    }

    await this.store.update((draft) => {
      const record = draft.hosts.find((item) => item.id === id);
      if (!record) return;
      record.keyComment = `imported@${id}`;
      record.keyPassphraseCipher = cipher;
      if (!record.hostKeyFingerprint && fingerprint) record.hostKeyFingerprint = fingerprint;
      record.updatedAt = new Date().toISOString();
    });
    this.logger.info('host', `已重新导入主机 ${host.name} 的私钥`);
    this.emit('change');

    const updated = this.store.getHost(id);
    if (updated && this.store.get().activeHostId === id) {
      this.link.disconnect();
      this.link.setAutoReconnect(this.store.get().settings.reconnect);
      await this.link.connect(updated).catch((error: Error) => {
        this.logger.warn('host', `重新导入私钥后连接失败：${summarizeError(error)}`);
      });
    }
    return { ok: true };
  }

  // -------------------------------------------------------------- bastion

  async saveBastion(input: BastionInput): Promise<BastionPublicProfile> {
    const existing = this.store.get().bastion;
    let validated: ReturnType<typeof validateBastionInput>;
    try {
      validated = validateBastionInput({
        name: input.name !== undefined ? input.name : existing?.name,
        resourceGroup: input.resourceGroup !== undefined ? input.resourceGroup : existing?.resourceGroup,
        targetResourceId:
          input.targetResourceId !== undefined ? input.targetResourceId : existing?.targetResourceId,
        rdpUsername: input.rdpUsername !== undefined ? input.rdpUsername : existing?.rdpUsername,
      });
    } catch (error) {
      throw new AppError((error as Error).message, 400);
    }
    if (input.rdpPassword && input.rdpPassword.length > 256) {
      throw new AppError('RDP 密码过长（最多 256 个字符）', 400);
    }

    let cipher = existing?.rdpPasswordCipher ?? null;
    if (input.clearRdpPassword) cipher = null;
    if (input.rdpPassword) {
      try {
        cipher = await encryptPassword(input.rdpPassword);
      } catch (error) {
        throw new AppError((error as Error).message, 500);
      }
    }

    const targetChanged = Boolean(
      existing &&
        (existing.name !== validated.name ||
          existing.resourceGroup !== validated.resourceGroup ||
          existing.targetResourceId !== validated.targetResourceId),
    );

    const profile: BastionProfile = {
      ...validated,
      rdpPasswordCipher: cipher,
      autoStartTunnel: input.autoStartTunnel ?? existing?.autoStartTunnel ?? true,
      rdpUseAllMonitors: input.rdpUseAllMonitors ?? existing?.rdpUseAllMonitors ?? false,
      updatedAt: new Date().toISOString(),
    };

    if (targetChanged) {
      this.link.disconnect();
      await this.bastion.stopAll();
      // 目标 VM 变了：旧 VM 的电源状态、错误与完成记录全部作废。
      this.vmPower.reset();
    }

    await this.store.update((draft) => {
      draft.bastion = profile;
    });
    this.emit('change');

    if (targetChanged) {
      const host = this.store.getActiveHost();
      if (host?.connectionType === 'azure-bastion' && profile.autoStartTunnel) {
        void this.autoStartBastionTunnel().catch((error: Error) => {
          this.logger.warn('bastion', `隧道重新启动失败：${summarizeError(error)}`);
        });
      }
    }
    return publicBastionProfile(profile);
  }

  async resetBastion(): Promise<void> {
    if (!this.store.get().bastion) throw new AppError('尚未配置 Azure Bastion', 404);
    this.link.disconnect();
    await this.bastion.stopAll();
    this.vmPower.reset();
    cleanRdpDir(path.join(appDataDir(), 'rdp'));
    await this.store.update((draft) => {
      draft.bastion = null;
    });
    this.logger.info('bastion', 'Azure Bastion 配置已重置');
    this.emit('change');
  }

  async startBastionTunnel(): Promise<void> {
    if (!this.store.get().bastion) throw new AppError('尚未配置 Azure Bastion', 409);
    await this.assertVmRunning();
    try {
      await this.bastion.ensure();
    } catch (error) {
      throw new AppError((error as Error).message, 502);
    }
  }

  async stopBastionTunnel(): Promise<void> {
    this.link.disconnect();
    await this.bastion.stop();
  }

  async killBastionPortOwner(): Promise<void> {
    if (!this.store.get().bastion) throw new AppError('尚未配置 Azure Bastion', 409);
    await this.assertVmRunning();
    this.link.disconnect();
    try {
      await this.bastion.killPortOwner();
    } catch (error) {
      throw new AppError((error as Error).message, 502);
    }
  }

  async openRdp(): Promise<{ id: string; localPort: number }> {
    if (!this.store.get().bastion) throw new AppError('尚未配置 Azure Bastion', 409);
    await this.assertVmRunning();
    try {
      const session = await this.bastion.openRdp();
      return { id: session.id, localPort: session.localPort };
    } catch (error) {
      throw new AppError((error as Error).message, 502);
    }
  }

  async refreshVmPower(): Promise<VmPowerSnapshot> {
    if (!this.store.get().bastion) throw new AppError('尚未配置 Azure Bastion', 409);
    return this.vmPower.refresh();
  }

  async startVm(): Promise<void> {
    if (!this.store.get().bastion) throw new AppError('尚未配置 Azure Bastion', 409);
    try {
      await this.vmPower.start();
    } catch (error) {
      throw new AppError((error as Error).message, 409);
    }
  }

  async deallocateVm(): Promise<void> {
    if (!this.store.get().bastion) throw new AppError('尚未配置 Azure Bastion', 409);
    try {
      await this.vmPower.deallocate();
    } catch (error) {
      throw new AppError((error as Error).message, 409);
    }
  }

  /** Best-effort power read; `null` means the state could not be determined. */
  private async readVmPowerSafe(): Promise<VmPowerPhase | null> {
    if (!this.store.get().bastion) return null;
    try {
      const phase = await this.vmPower.readPhase();
      if (phase === null) {
        this.logger.warn(
          'vm',
          this.vmPower.isBusy() ? '电源操作进行中，暂不读取电源状态' : '读取 VM 电源状态失败，保持现有行为',
        );
      }
      return phase;
    } catch (error) {
      this.logger.warn('vm', `读取 VM 电源状态失败：${summarizeError(error, 200)}`);
      return null;
    }
  }

  /**
   * Blocks tunnel-dependent actions when the VM is known to be stopped. The
   * cached phase is used first so ordinary connects do not pay for an extra
   * `az` call; a stale "stopped" verdict is re-checked once before the caller
   * is refused, so a VM started elsewhere is not blocked forever.
   */
  private async assertVmRunning(): Promise<void> {
    const decision = resolveGuardDecision(this.vmPower.snapshot(), Date.now(), VM_GUARD_TTL_MS);
    if (decision === 'running') return;
    if (decision === 'blocked') throw new AppError(VM_STOPPED_MESSAGE, 409);
    const phase = await this.readVmPowerSafe();
    if (phase && isVmStoppedOrStopping(phase)) throw new AppError(VM_STOPPED_MESSAGE, 409);
  }

  /** 自动拉起隧道前先确认 VM 在运行；读不到状态时保持原有行为。 */
  private async autoStartBastionTunnel(): Promise<void> {
    const phase = await this.readVmPowerSafe();
    if (phase && isVmStoppedOrStopping(phase)) {
      this.logger.info('bastion', `VM 当前为 ${phase}，跳过自动启动 50022 隧道`);
      return;
    }
    await this.bastion.ensure();
  }

  /** VM 刚启动时 sshd 可能还没就绪，重试几次再放弃。 */
  private async restoreBastionTunnel(): Promise<void> {
    const profile = this.store.get().bastion;
    if (!profile) return;
    if (!profile.autoStartTunnel) {
      this.logger.info('bastion', 'VM 已运行；自动启动已关闭，请手动启动 50022 隧道');
      return;
    }
    let lastError: unknown;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        await this.bastion.ensure();
        return;
      } catch (error) {
        lastError = error;
        this.logger.warn(
          'bastion',
          maskSecrets(
            `恢复 50022 隧道失败（第 ${attempt}/3 次）：${summarizeError(error, 200)}`,
            profile,
          ),
        );
        if (attempt < 3) await sleep(RESTORE_TUNNEL_RETRY_MS);
      }
    }
    throw lastError;
  }

  private async prepareBastion(host: HostConfig): Promise<void> {
    if (host.connectionType !== 'azure-bastion') return;
    const profile = this.store.get().bastion;
    if (!profile) throw new AppError('请先完成 Azure Bastion 配置', 409);
    await this.assertVmRunning();
    if (!profile.autoStartTunnel) {
      if (!this.bastion.isReady()) throw new AppError('请先启动 50022 隧道', 409);
      return;
    }
    try {
      await this.bastion.ensure();
    } catch (error) {
      throw new AppError((error as Error).message, 502);
    }
  }

  // ------------------------------------------------------------- mappings

  async createMapping(input: MappingInput): Promise<MappingConfig> {
    const config = this.store.get();
    const localPort = clampPort(input.localPort, 0);
    const targetPort = clampPort(input.targetPort, 0);
    const bindAddress = input.bindAddress ?? '127.0.0.1';
    const targetHost = String(input.targetHost ?? '').trim() || '127.0.0.1';
    const hostId = input.hostId || config.activeHostId || '';

    if (!hostId || !config.hosts.some((host) => host.id === hostId)) throw new AppError('请选择目标主机');
    if (!isValidPort(localPort)) throw new AppError('本地端口不合法');
    if (!isValidPort(targetPort)) throw new AppError('目标端口不合法');
    if (!isValidHostname(targetHost)) throw new AppError('目标地址不合法');
    if (
      config.mappings.some(
        (mapping) => mapping.localPort === localPort && mapping.bindAddress === bindAddress,
      )
    ) {
      throw new AppError(`本地端口 ${localPort} 已被其他映射占用`);
    }
    if (!(await isPortFree(localPort, bindAddress))) {
      throw new AppError(`本地端口 ${localPort} 已被系统其他程序占用`);
    }

    const now = new Date().toISOString();
    const mapping: MappingConfig = {
      id: newId('map'),
      name: (input.name ?? '').trim() || `${targetHost}:${targetPort}`,
      hostId,
      bindAddress,
      localPort,
      targetHost,
      targetPort,
      enabled: input.enabled ?? true,
      autoStart: input.autoStart ?? true,
      syncFirewall: input.syncFirewall ?? true,
      group: normalizeGroupName(input.group),
      createdAt: now,
      updatedAt: now,
    };

    await this.store.update((draft) => {
      draft.mappings.push(mapping);
      draft.mappingGroupOrder = normalizeGroupOrder(draft.mappingGroupOrder, draft.mappings);
    });
    await this.forward.sync(this.store.get().mappings);
    this.scheduleFirewallSync();
    this.logger.info(
      'mapping',
      `已创建映射「${mapping.name}」：${bindAddress}:${localPort} → ${targetHost}:${targetPort}${mapping.enabled ? '' : '（未启用）'}`,
    );
    this.emit('change');
    return mapping;
  }

  async updateMapping(id: string, input: Partial<MappingInput>): Promise<MappingConfig> {
    const config = this.store.get();
    const current = config.mappings.find((mapping) => mapping.id === id);
    if (!current) throw new AppError('映射不存在', 404);
    // ConfigStore mutates the live config object, so the audit diff needs a
    // copy taken before the update - otherwise both sides are the same object.
    const existing: MappingConfig = { ...current };

    const localPort =
      input.localPort !== undefined ? clampPort(input.localPort, existing.localPort) : existing.localPort;
    const targetPort =
      input.targetPort !== undefined ? clampPort(input.targetPort, existing.targetPort) : existing.targetPort;
    const bindAddress = input.bindAddress ?? existing.bindAddress;
    const targetHost = input.targetHost ? String(input.targetHost).trim() : existing.targetHost;
    if (!isValidPort(localPort) || !isValidPort(targetPort)) throw new AppError('端口不合法');
    if (!isValidHostname(targetHost)) throw new AppError('目标地址不合法');
    if (
      config.mappings.some(
        (mapping) =>
          mapping.id !== id &&
          mapping.localPort === localPort &&
          mapping.bindAddress === bindAddress,
      )
    ) {
      throw new AppError(`本地端口 ${localPort} 已被其他映射占用`);
    }
    if (localPort !== existing.localPort && !(await isPortFree(localPort, bindAddress))) {
      throw new AppError(`本地端口 ${localPort} 已被系统其他程序占用`);
    }

    await this.store.update((draft) => {
      const mapping = draft.mappings.find((item) => item.id === id);
      if (!mapping) return;
      if (input.name !== undefined) mapping.name = input.name.trim() || mapping.name;
      mapping.bindAddress = bindAddress;
      mapping.localPort = localPort;
      mapping.targetHost = targetHost;
      mapping.targetPort = targetPort;
      if (input.enabled !== undefined) mapping.enabled = input.enabled;
      if (input.syncFirewall !== undefined) mapping.syncFirewall = input.syncFirewall;
      if (input.autoStart !== undefined) mapping.autoStart = input.autoStart;
      if (input.group !== undefined) mapping.group = normalizeGroupName(input.group);
      mapping.updatedAt = new Date().toISOString();
      draft.mappingGroupOrder = normalizeGroupOrder(draft.mappingGroupOrder, draft.mappings);
    });

    await this.forward.sync(this.store.get().mappings);
    // Reconciliation runs behind the API response: a name or group edit must
    // not wait for two PowerShell round trips on the B side.
    this.scheduleFirewallSync();
    const updated = this.store.get().mappings.find((mapping) => mapping.id === id) as MappingConfig;
    const changes = describeMappingChanges(existing, updated);
    if (changes.length > 0) {
      this.logger.info('mapping', `已更新映射「${updated.name}」：${changes.join('；')}`);
    }
    this.emit('change');
    return updated;
  }

  /**
   * Renames a mapping group and moves every mapping that belongs to it.
   * Purely a display concern: listeners, tunnels and firewall rules are untouched.
   */
  async renameMappingGroup(from: string, to: string): Promise<{ renamed: number; name: string }> {
    const fromName = normalizeGroupName(from);
    const toName = normalizeGroupName(to);
    if (!fromName) throw new AppError('分组不存在', 404);
    if (!toName) throw new AppError('分组名称不能为空（「未分组」是保留名称）');
    const config = this.store.get();
    const belongs = (name: string) => normalizeGroupName(name) === fromName;
    if (!config.mappings.some((mapping) => belongs(mapping.group))) {
      throw new AppError('分组不存在', 404);
    }
    if (
      fromName !== toName &&
      config.mappings.some((mapping) => !belongs(mapping.group) && normalizeGroupName(mapping.group) === toName)
    ) {
      throw new AppError(`分组「${toName}」已存在`);
    }
    let renamed = 0;
    await this.store.update((draft) => {
      renamed = renameGroupInConfig(draft, fromName, toName);
      draft.mappingGroupOrder = normalizeGroupOrder(draft.mappingGroupOrder, draft.mappings);
    });
    this.logger.info('mapping', `分组「${fromName}」已重命名为「${toName}」，${renamed} 条映射随之移动`);
    this.emit('change');
    return { renamed, name: toName };
  }

  /** Deletes a group view; its mappings fall back to "未分组" and stay untouched otherwise. */
  async deleteMappingGroup(name: string): Promise<{ moved: number }> {
    const target = normalizeGroupName(name);
    if (!target) throw new AppError('「未分组」不能删除');
    if (!this.store.get().mappings.some((mapping) => normalizeGroupName(mapping.group) === target)) {
      throw new AppError('分组不存在', 404);
    }
    let moved = 0;
    await this.store.update((draft) => {
      moved = clearGroupInConfig(draft, target);
    });
    this.logger.info('mapping', `已删除分组「${target}」，${moved} 条映射移至「未分组」`);
    this.emit('change');
    return { moved };
  }

  /** Persists the drag-and-drop group order after filtering out stale names. */
  async setMappingGroupOrder(order: unknown): Promise<{ order: string[] }> {
    let next: string[] = [];
    await this.store.update((draft) => {
      next = normalizeGroupOrder(order, draft.mappings);
      draft.mappingGroupOrder = next;
    });
    this.logger.info('mapping', `分组顺序已更新：${next.length > 0 ? next.join(' → ') : '（空）'}`);
    this.emit('change');
    return { order: next };
  }

  async deleteMapping(id: string): Promise<void> {
    const mapping = this.store.get().mappings.find((item) => item.id === id);
    if (!mapping) throw new AppError('映射不存在', 404);
    await this.store.update((draft) => {
      draft.mappings = draft.mappings.filter((item) => item.id !== id);
      draft.mappingGroupOrder = normalizeGroupOrder(draft.mappingGroupOrder, draft.mappings);
    });
    await this.forward.sync(this.store.get().mappings);
    const cleanedNow = this.link.isOnline();
    if (cleanedNow) {
      // Targeted removal: this already deletes exactly the two rules for this
      // mapping and refreshes the list, so a full reconcile would only add a
      // second round trip.
      await this.enqueueFirewall(() => this.firewall.removeMapping(id)).catch(() => undefined);
    }
    this.logger.info(
      'mapping',
      cleanedNow
        ? `已删除映射「${mapping.name}」并清理 B 侧规则`
        : `已删除映射「${mapping.name}」（隧道离线，B 侧规则将在下次连接时清理）`,
    );
    this.emit('change');
  }

  async findFreePort(preferred: number): Promise<number> {
    const used = new Set(this.store.get().mappings.map((mapping) => mapping.localPort));
    for (let port = clampPort(preferred, 10000); port < 65535; port += 1) {
      if (used.has(port)) continue;
      if (await isPortFree(port, '127.0.0.1')) return port;
    }
    throw new AppError('找不到可用本地端口', 500);
  }

  /**
   * Opens a short-lived SSH channel to the mapping target and closes it.
   * A successful open means B managed to establish the TCP connection, so this
   * checks the real path without sending any application data.
   */
  async testMapping(id: string): Promise<{ ok: boolean; ms: number; message: string }> {
    const mapping = this.store.get().mappings.find((item) => item.id === id);
    if (!mapping) throw new AppError('映射不存在', 404);
    if (!this.link.isOnline()) throw new AppError('隧道未连接', 409);

    const started = Date.now();
    try {
      const channel = await this.link.openStream(mapping.targetHost, mapping.targetPort, 5000);
      channel.destroy();
      return {
        ok: true,
        ms: Date.now() - started,
        message: `B 侧 ${mapping.targetHost}:${mapping.targetPort} 可达`,
      };
    } catch (error) {
      return {
        ok: false,
        ms: Date.now() - started,
        message: summarizeError(error),
      };
    }
  }

  // --------------------------------------------------------------- proxy

  async updateProxy(input: Partial<ProxySettings>): Promise<ProxySettings> {
    const config = this.store.get();
    const before = config.proxy;
    const next = sanitizeProxy(input, before);
    await this.store.update((draft) => {
      draft.proxy = next;
    });
    await this.proxy.apply(next);
    const changes = describeProxyChanges(before, next);
    if (changes.length > 0) this.logger.info('proxy', `代理设置已更新：${changes.join('；')}`);
    this.emit('change');
    return next;
  }

  async testProxy(url: string): Promise<{ ok: boolean; status: number | null; ms: number; note: string }> {
    if (!this.link.isOnline()) throw new AppError('隧道未连接', 409);
    return this.proxy.probe(url);
  }

  /** Every B-side firewall command - removal, reconciliation and the hourly sweep - shares this chain. */
  private enqueueFirewall<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.firewallChain.then(fn, fn);
    this.firewallChain = next.catch(() => undefined);
    return next;
  }

  /**
   * Fire-and-forget reconciliation for config mutations. Firewall failures are
   * surfaced in the log and in `snapshot().firewall.lastError`, not as an error
   * on an operation that already succeeded locally.
   */
  private scheduleFirewallSync(): void {
    void this.syncFirewall().catch((error: Error) => {
      this.logger.warn('firewall', `规则同步失败：${summarizeError(error)}`);
    });
  }

  syncFirewall(): Promise<{ added: number; removed: number }> {
    return this.enqueueFirewall(async () => {
      if (!this.link.isOnline()) return { added: 0, removed: 0 };
      const desired: FirewallDesiredPort[] = this.store
        .get()
        .mappings.filter(firewallOwned)
        .map((mapping) => ({
          mappingId: mapping.id,
          port: mapping.targetPort,
          targetHost: mapping.targetHost,
          sync: mapping.syncFirewall,
        }));
      return this.firewall.sync(desired);
    });
  }

  async updateSettings(input: Partial<AppConfig['settings']>): Promise<AppConfig['settings']> {
    const before = this.store.get().settings;
    await this.store.update((draft) => {
      draft.settings = { ...draft.settings, ...input };
    });
    const settings = this.store.get().settings;
    if (before.reconnect !== settings.reconnect) {
      this.logger.info('settings', settings.reconnect ? '自动重连已启用' : '自动重连已关闭');
    }
    if (before.theme !== settings.theme) {
      this.logger.info('settings', `主题已切换为${settings.theme === 'light' ? '浅色' : '深色'}`);
    }
    const host = this.store.getActiveHost();
    const tunnelDown = host?.connectionType === 'azure-bastion' && !this.bastion.isReady();
    this.link.setAutoReconnect(tunnelDown ? false : settings.reconnect);
    this.emit('change');
    return settings;
  }

  dataDir(): string {
    return appDataDir();
  }

  private async handleBastionReady(): Promise<void> {
    const config = this.store.get();
    const host = this.store.getActiveHost();
    if (!host || host.connectionType !== 'azure-bastion') return;
    this.link.setAutoReconnect(config.settings.reconnect);
    if (!config.settings.reconnect) return;
    if (this.link.isOnline()) return;
    this.logger.info('app', 'Bastion 隧道已就绪，正在恢复 SSH 连接');
    await this.link.connect(host).catch((error: Error) => {
      this.logger.warn('app', `SSH 连接失败：${summarizeError(error)}`);
    });
  }

  private async handleOnline(): Promise<void> {
    this.logger.info('app', '隧道在线，正在恢复业务');
    await this.persistFirstFingerprint();
    await this.forward.sync(this.store.get().mappings);
    try {
      const result = await this.syncFirewall();
      if (result.added || result.removed) {
        this.logger.info('firewall', `规则已同步（新增 ${result.added}，清理 ${result.removed}）`);
      }
    } catch (error) {
      this.logger.warn('firewall', `规则同步失败：${summarizeError(error)}`);
    }
    this.emit('change');
  }

  /** TOFU for hosts created before fingerprints were recorded. */
  private async persistFirstFingerprint(): Promise<void> {
    const host = this.store.getActiveHost();
    const observed = this.link.info().fingerprint;
    if (!host || host.hostKeyFingerprint || !observed) return;
    await this.store.update((draft) => {
      const record = draft.hosts.find((item) => item.id === host.id);
      if (record && !record.hostKeyFingerprint) {
        record.hostKeyFingerprint = observed;
        record.updatedAt = new Date().toISOString();
      }
    });
    this.logger.info('ssh', `已记录主机 ${host.name} 的指纹`);
  }

  private tick(): void {
    for (const mapping of this.store.get().mappings) {
      const runtime = this.forward.runtimeFor(mapping.id);
      const before = this.previous.get(mapping.id);
      const rateIn = before ? Math.max(0, runtime.bytesIn - before.bytesIn) : 0;
      const rateOut = before ? Math.max(0, runtime.bytesOut - before.bytesOut) : 0;
      this.rates.set(mapping.id, { rateIn, rateOut });
      this.previous.set(mapping.id, { bytesIn: runtime.bytesIn, bytesOut: runtime.bytesOut });
    }

    const proxyRuntime = this.proxy.runtime;
    this.proxyRate = {
      rateIn: Math.max(0, proxyRuntime.bytesIn - this.previousProxy.bytesIn),
      rateOut: Math.max(0, proxyRuntime.bytesOut - this.previousProxy.bytesOut),
    };
    this.previousProxy = { bytesIn: proxyRuntime.bytesIn, bytesOut: proxyRuntime.bytesOut };

    this.emit('tick', Date.now());
  }

  resolveWebDist(): string | null {
    return findWebDist();
  }
}

/**
 * Human-readable diff used for the audit log. Order follows the UI so the log
 * line reads like the change the user made.
 */
export function describeMappingChanges(before: MappingConfig, after: MappingConfig): string[] {
  const changes: string[] = [];
  if (before.name !== after.name) changes.push(`名称「${before.name}」→「${after.name}」`);
  if (before.enabled !== after.enabled) changes.push(after.enabled ? '已启用监听' : '已停用监听');
  if (before.syncFirewall !== after.syncFirewall) {
    changes.push(after.syncFirewall ? '开启防火墙同步' : '关闭防火墙同步');
  }
  if (before.bindAddress !== after.bindAddress || before.localPort !== after.localPort) {
    changes.push(
      `本地监听 ${before.bindAddress}:${before.localPort} → ${after.bindAddress}:${after.localPort}`,
    );
  }
  if (before.targetHost !== after.targetHost || before.targetPort !== after.targetPort) {
    changes.push(`B 侧目标 ${before.targetHost}:${before.targetPort} → ${after.targetHost}:${after.targetPort}`);
  }
  if ((before.group ?? '') !== (after.group ?? '')) {
    changes.push(`分组「${before.group || '未分组'}」→「${after.group || '未分组'}」`);
  }
  return changes;
}

/** Strips the DPAPI key passphrase before a host config leaves the server. */
export function publicHost(host: HostConfig): HostPublicConfig {
  const { keyPassphraseCipher, ...rest } = host;
  void keyPassphraseCipher;
  return rest;
}

export function describeProxyChanges(before: ProxySettings, after: ProxySettings): string[] {
  const changes: string[] = [];
  if (before.enabled !== after.enabled) changes.push(after.enabled ? '已启用' : '已停止');
  if (before.port !== after.port) changes.push(`端口 ${before.port} → ${after.port}`);
  if (before.bindAddress !== after.bindAddress) changes.push(`绑定地址 → ${after.bindAddress}`);
  if (before.allowLan !== after.allowLan) changes.push(after.allowLan ? '允许局域网访问' : '仅本机访问');
  if (before.routingMode !== after.routingMode) {
    changes.push(`分流模式 → ${after.routingMode === 'whitelist' ? '仅白名单' : '全部走代理'}`);
  }
  if (before.whitelist.join(',') !== after.whitelist.join(',')) {
    changes.push(`白名单 ${after.whitelist.length} 项`);
  }
  if (before.logLimit !== after.logLimit) changes.push(`日志上限 ${before.logLimit} → ${after.logLimit}`);
  return changes;
}

function findWebDist(): string | null {
  const starts = [process.cwd(), path.dirname(fileURLToPath(import.meta.url))];
  for (const start of starts) {
    let dir = start;
    for (let i = 0; i < 6; i += 1) {
      const candidate = path.join(dir, 'web', 'dist');
      if (fs.existsSync(path.join(candidate, 'index.html'))) return candidate;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return null;
}
