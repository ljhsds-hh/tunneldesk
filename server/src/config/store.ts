import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import type { AppConfig, BastionProfile, HostConfig, MappingConfig, ProxySettings } from '../types.js';
import { writeFileAtomicAsync } from '../util/atomic.js';
import { appDataDir, ensureDir } from '../util/paths.js';
import { validateBastionInput } from '../bastion/validate.js';
import { BASTION_LOCAL_PORT } from '../bastion/command.js';
import { isValidBindAddress, isValidHostname, isValidPort } from '../util/net.js';
import { normalizeGroupName, normalizeGroupOrder } from './groups.js';

const CONFIG_VERSION = 3;

export function defaultConfig(): AppConfig {
  return {
    version: CONFIG_VERSION,
    activeHostId: null,
    hosts: [],
    mappings: [],
    mappingGroupOrder: [],
    proxy: {
      enabled: false,
      bindAddress: '127.0.0.1',
      port: 8888,
      allowLan: false,
      logLimit: 200,
      routingMode: 'all',
      whitelist: [],
    },
    bastion: null,
    settings: {
      theme: 'dark',
      // 默认沿用旧行为：代理是启用状态时随程序启动；用户可在设置里关掉。
      startProxyOnBoot: true,
      startMappingsOnBoot: true,
      reconnect: true,
    },
  };
}

export function configPath(): string {
  return path.join(appDataDir(), 'config.json');
}

function coerceConfig(raw: unknown): AppConfig {
  const fallback = defaultConfig();
  if (!raw || typeof raw !== 'object') return fallback;
  const input = raw as Partial<AppConfig>;
  const mappings = Array.isArray(input.mappings)
    ? (input.mappings.map(coerceMapping).filter(Boolean) as MappingConfig[])
    : [];
  const settings = sanitizeSettings(input.settings, fallback.settings);
  // v2 及更早版本没有真正的开机策略：只要代理是启用状态就随程序启动。
  // 升级时按旧行为迁移，避免用户升级后代理悄悄不再启动。
  if (typeof input.version !== 'number' || input.version < 3) settings.startProxyOnBoot = true;
  return {
    version: CONFIG_VERSION,
    activeHostId: typeof input.activeHostId === 'string' ? input.activeHostId : null,
    hosts: Array.isArray(input.hosts) ? input.hosts.map(coerceHost).filter(Boolean) as HostConfig[] : [],
    mappings,
    mappingGroupOrder: normalizeGroupOrder(input.mappingGroupOrder, mappings),
    proxy: sanitizeProxy((input.proxy ?? {}) as Partial<ProxySettings>, fallback.proxy),
    bastion: coerceBastion(input.bastion),
    settings,
  };
}

/** 旧配置或手改 JSON 可能把布尔值写成字符串，这里统一兜底。 */
export function sanitizeSettings(
  input: unknown,
  fallback: AppConfig['settings'],
): AppConfig['settings'] {
  const raw = (input && typeof input === 'object' ? input : {}) as Partial<AppConfig['settings']>;
  return {
    theme: raw.theme === 'light' ? 'light' : raw.theme === 'dark' ? 'dark' : fallback.theme,
    startProxyOnBoot:
      typeof raw.startProxyOnBoot === 'boolean' ? raw.startProxyOnBoot : fallback.startProxyOnBoot,
    startMappingsOnBoot:
      typeof raw.startMappingsOnBoot === 'boolean' ? raw.startMappingsOnBoot : fallback.startMappingsOnBoot,
    reconnect: typeof raw.reconnect === 'boolean' ? raw.reconnect : fallback.reconnect,
  };
}

function coerceHost(value: unknown): HostConfig | null {
  if (!value || typeof value !== 'object') return null;
  const host = value as Partial<HostConfig>;
  if (!host.id || !host.host || !host.username || !host.keyPath) return null;
  const connectionType = host.connectionType === 'azure-bastion' ? 'azure-bastion' : 'ssh';
  const port = Number(host.port ?? 22);
  return {
    id: String(host.id),
    name: String(host.name ?? host.host).trim().slice(0, 80) || String(host.host),
    connectionType,
    // Bastion 主机固定走本地隧道，旧配置里即使写错了地址也纠正回来。
    host: connectionType === 'azure-bastion' ? '127.0.0.1' : String(host.host),
    port: connectionType === 'azure-bastion' ? BASTION_LOCAL_PORT : isValidPort(port) ? port : 22,
    username: String(host.username),
    keyPath: String(host.keyPath),
    keyComment: String(host.keyComment ?? 'tunneldesk'),
    hostKeyFingerprint: host.hostKeyFingerprint ?? null,
    keyPassphraseCipher:
      typeof host.keyPassphraseCipher === 'string' && host.keyPassphraseCipher.trim()
        ? host.keyPassphraseCipher.trim()
        : null,
    createdAt: String(host.createdAt ?? new Date().toISOString()),
    updatedAt: String(host.updatedAt ?? new Date().toISOString()),
  };
}

export function coerceBastion(value: unknown): BastionProfile | null {
  if (!value || typeof value !== 'object') return null;
  const input = value as Partial<BastionProfile>;
  let validated: ReturnType<typeof validateBastionInput>;
  try {
    validated = validateBastionInput({
      name: input.name,
      resourceGroup: input.resourceGroup,
      targetResourceId: input.targetResourceId,
      rdpUsername: input.rdpUsername,
    });
  } catch {
    // 配置被手工改坏时宁可不加载，也不把可疑值拼进 az 命令。
    return null;
  }
  const cipher = typeof input.rdpPasswordCipher === 'string' && input.rdpPasswordCipher.trim()
    ? input.rdpPasswordCipher.trim()
    : null;
  return {
    ...validated,
    rdpPasswordCipher: cipher,
    autoStartTunnel: input.autoStartTunnel === undefined ? true : Boolean(input.autoStartTunnel),
    // 旧配置没有该字段，默认保持单屏，避免升级后行为突变。
    rdpUseAllMonitors: input.rdpUseAllMonitors === true,
    updatedAt: String(input.updatedAt ?? new Date().toISOString()),
  };
}


function coerceMapping(value: unknown): MappingConfig | null {
  if (!value || typeof value !== 'object') return null;
  const mapping = value as Partial<MappingConfig>;
  if (!mapping.id) return null;
  const localPort = Number(mapping.localPort);
  const targetPort = Number(mapping.targetPort);
  if (!isValidPort(localPort) || !isValidPort(targetPort)) return null;
  const bindAddress = String(mapping.bindAddress ?? '127.0.0.1').trim();
  const targetHost = String(mapping.targetHost ?? '127.0.0.1').trim() || '127.0.0.1';
  return {
    id: String(mapping.id),
    name: String(mapping.name ?? `映射 ${localPort}`).trim().slice(0, 80) || `映射 ${localPort}`,
    hostId: String(mapping.hostId ?? ''),
    // 损坏或手工改坏的绑定地址回退到回环，避免把监听暴露到意外网卡。
    bindAddress: isValidBindAddress(bindAddress) ? bindAddress : '127.0.0.1',
    localPort,
    targetHost: isValidHostname(targetHost) ? targetHost : '127.0.0.1',
    targetPort,
    enabled: typeof mapping.enabled === 'boolean' ? mapping.enabled : true,
    autoStart: typeof mapping.autoStart === 'boolean' ? mapping.autoStart : true,
    syncFirewall: typeof mapping.syncFirewall === 'boolean' ? mapping.syncFirewall : true,
    allowLanAccess: mapping.allowLanAccess === true,
    group: normalizeGroupName(mapping.group),
    createdAt: String(mapping.createdAt ?? new Date().toISOString()),
    updatedAt: String(mapping.updatedAt ?? new Date().toISOString()),
  };
}

/**
 * Config store: single writer, atomic persistence, change notifications.
 * Writes are serialized so concurrent API calls cannot interleave.
 */
export class ConfigStore extends EventEmitter {
  private config: AppConfig = defaultConfig();
  /** 修改与落盘一起串行：并发更新不会互相覆盖，也不会在写盘失败时留下半更新状态。 */
  private updateChain: Promise<unknown> = Promise.resolve();
  private loaded = false;

  async load(): Promise<AppConfig> {
    if (this.loaded) return this.config;
    const file = configPath();
    try {
      const text = await fs.promises.readFile(file, 'utf8');
      this.config = coerceConfig(JSON.parse(text));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        const backup = `${file}.corrupt-${Date.now()}`;
        await fs.promises.rename(file, backup).catch(() => undefined);
      }
      this.config = defaultConfig();
      if (code !== 'ENOENT') {
        this.emit('warning', `配置文件读取失败，已重置（备份：${file}.corrupt-*）`);
      }
    }
    this.loaded = true;
    return this.config;
  }

  get(): AppConfig {
    return this.config;
  }

  getHost(id: string | null): HostConfig | null {
    if (!id) return null;
    return this.config.hosts.find((host) => host.id === id) ?? null;
  }

  getActiveHost(): HostConfig | null {
    return this.getHost(this.config.activeHostId);
  }

  async update(mutator: (draft: AppConfig) => void): Promise<AppConfig> {
    const run = async (): Promise<AppConfig> => {
      const draft = structuredClone(this.config);
      mutator(draft);
      await writeFileAtomicAsync(configPath(), JSON.stringify(draft, null, 2));
      this.config = draft;
      this.loaded = true;
      this.emit('change', this.config);
      return this.config;
    };
    const task = this.updateChain.then(run, run);
    this.updateChain = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }
}

const IPV4_PATTERN =
  /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

export function isValidIPv4(value: string): boolean {
  return IPV4_PATTERN.test(value);
}

/** 接受字符串（换行/逗号/空格分隔）或数组，返回去重后的合法 IPv4 列表。 */
export function normalizeWhitelist(input: unknown): string[] {
  const items = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(/[\s,;，；]+/)
      : [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of items) {
    const ip = String(item ?? '').trim();
    if (!isValidIPv4(ip) || seen.has(ip)) continue;
    seen.add(ip);
    result.push(ip);
    if (result.length >= 200) break;
  }
  return result;
}

/** 配置里的布尔值可能来自手改的 JSON；只接受真正的 boolean，其余回退旧值。 */
function asBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

export function sanitizeProxy(input: Partial<ProxySettings>, current: ProxySettings): ProxySettings {
  const allowLan = asBoolean(input.allowLan, current.allowLan);
  const port = clampPort(input.port ?? current.port, current.port);
  return {
    enabled: asBoolean(input.enabled, current.enabled),
    // 绑定地址只由 allowLan 决定：关闭局域网访问时必须真正收回 0.0.0.0，
    // 不能沿用旧配置（否则界面显示「仅本机」而实际仍对局域网开放）。
    bindAddress: allowLan ? '0.0.0.0' : '127.0.0.1',
    port,
    allowLan,
    logLimit: Math.min(1000, Math.max(20, input.logLimit ?? current.logLimit)),
    routingMode:
      input.routingMode === 'all' || input.routingMode === 'whitelist'
        ? input.routingMode
        : current.routingMode,
    whitelist: input.whitelist === undefined ? current.whitelist : normalizeWhitelist(input.whitelist),
  };
}

export function clampPort(value: number, fallback: number): number {
  const port = Math.round(Number(value));
  if (!Number.isFinite(port) || port < 1 || port > 65535) return fallback;
  return port;
}

export function ensureAppDirs(): void {
  ensureDir(appDataDir());
  ensureDir(path.join(appDataDir(), 'keys'));
  ensureDir(path.join(appDataDir(), 'rdp'));
}
