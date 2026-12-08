import { EventEmitter } from 'node:events';
import type {
  BastionProfile,
  VmPowerOperation,
  VmPowerPhase,
  VmPowerSnapshot,
} from '../types.js';
import type { Logger } from '../util/logger.js';
import { runCommand, type CommandResult } from '../util/process.js';
import { clampText, summarizeError, toSingleLine } from '../util/text.js';
import { locateAzureCli } from './command.js';
import { maskSecrets, type BastionSecrets } from './mask.js';

const READ_TIMEOUT_MS = 30_000;
const POWER_TIMEOUT_MS = 600_000;

const POWER_STATE_PATTERN = /PowerState\/([A-Za-z]+)/i;
const KNOWN_PHASES = new Set<string>(['starting', 'running', 'stopping', 'stopped', 'deallocated']);

// `az` localises its messages, so only stable tokens may drive classification.
const AUTHORIZATION_FAILED = /AuthorizationFailed/i;
const AZ_NOT_FOUND = /not recognized|不是内部或外部命令|command not found|ENOENT/i;
const AZ_NOT_LOGGED_IN = /az login|not logged in|未登录/i;

const AUTHORIZATION_HINT =
  '当前 az 账号缺少该 VM 的电源操作权限（需要 Microsoft.Compute/virtualMachines/start/action 与 …/deallocate/action）。' +
  '请让管理员授予「虚拟机参与者」或「参与者」角色，或改用有权限的账号执行 az login。';

export const AZ_NOT_FOUND_MESSAGE = '未找到 Azure CLI（az），请确认已安装且在 PATH 中';

export interface PowerErrorInfo {
  message: string;
  authorizationFailed: boolean;
}

export function buildInstanceViewArgs(targetResourceId: string): string[] {
  return [
    'vm',
    'get-instance-view',
    '--ids',
    targetResourceId,
    '--query',
    'instanceView.statuses[].code',
    '--output',
    'json',
  ];
}

export function buildPowerArgs(action: VmPowerOperation, targetResourceId: string): string[] {
  return ['vm', action, '--ids', targetResourceId];
}

function normalizePhase(suffix: string): VmPowerPhase {
  const value = suffix.toLowerCase();
  return KNOWN_PHASES.has(value) ? (value as VmPowerPhase) : 'unknown';
}

export function parsePowerState(stdout: string): VmPowerPhase {
  const text = String(stdout ?? '').trim();
  if (!text) return 'unknown';

  try {
    const parsed: unknown = JSON.parse(text);
    const codes = Array.isArray(parsed) ? parsed : [];
    for (const code of codes) {
      if (typeof code !== 'string') continue;
      const match = POWER_STATE_PATTERN.exec(code);
      if (match?.[1]) return normalizePhase(match[1]);
    }
    return 'unknown';
  } catch {
    const match = POWER_STATE_PATTERN.exec(text);
    return match?.[1] ? normalizePhase(match[1]) : 'unknown';
  }
}

/** 停机或正在停机：此时拉起隧道必然失败。 */
export function isVmStoppedOrStopping(phase: VmPowerPhase): boolean {
  return phase === 'stopped' || phase === 'deallocated' || phase === 'stopping';
}

/** Classifies az output into an actionable, masked, single-line message. */
export function describePowerError(text: string, profile: BastionSecrets | null): PowerErrorInfo {
  const masked = toSingleLine(maskSecrets(String(text ?? ''), profile));
  if (!masked) return { message: 'VM 电源操作失败', authorizationFailed: false };
  if (AUTHORIZATION_FAILED.test(masked)) return { message: AUTHORIZATION_HINT, authorizationFailed: true };
  if (AZ_NOT_FOUND.test(masked)) {
    return { message: AZ_NOT_FOUND_MESSAGE, authorizationFailed: false };
  }
  if (AZ_NOT_LOGGED_IN.test(masked)) {
    return { message: 'Azure CLI 未登录或不可用，请先在命令行执行 az login', authorizationFailed: false };
  }
  return { message: clampText(masked, 300), authorizationFailed: false };
}

export interface VmPowerControllerOptions {
  logger: Logger;
  profile: () => BastionProfile | null;
  /** 关机前：断开 SSH、停止 50022 与全部 RDP 隧道。 */
  beforeStop: () => Promise<void>;
  /** VM 已运行时：恢复 50022 隧道。 */
  afterRunning: () => Promise<void>;
  /** 注入以便单测；默认用 createAzRunner()。 */
  runAz?: (args: string[], timeoutMs: number) => Promise<CommandResult>;
}

/**
 * Probes for `az` before every call. A missing command is reported by the
 * shell in the system language and code page, so its text cannot be classified
 * reliably; the probe itself only reports success or failure.
 */
export function createAzRunner(
  locate: () => Promise<boolean> = locateAzureCli,
): (args: string[], timeoutMs: number) => Promise<CommandResult> {
  return async (args, timeoutMs) => {
    if (!(await locate())) throw new Error(AZ_NOT_FOUND_MESSAGE);
    return runCommand('az', args, { shell: process.platform === 'win32', timeoutMs });
  };
}

/**
 * Owns the ARM power state of the single VM referenced by the Bastion profile.
 * Operations run in the background; progress and failures are published through
 * `snapshot()` and the 'change' event. Power state is never persisted.
 */
export class VmPowerController extends EventEmitter {
  private phase: VmPowerPhase = 'unknown';
  private operation: VmPowerOperation | null = null;
  private lastExecuted: VmPowerOperation | null = null;
  private checkedAt: string | null = null;
  private lastError: string | null = null;
  private authorizationFailed = false;
  private lastProfile: BastionProfile | null = null;
  private readonly runAz: (args: string[], timeoutMs: number) => Promise<CommandResult>;

  constructor(private readonly options: VmPowerControllerOptions) {
    super();
    this.runAz = options.runAz ?? createAzRunner();
  }

  snapshot(): VmPowerSnapshot {
    return {
      phase: this.phase,
      operation: this.operation,
      lastExecuted: this.lastExecuted,
      checkedAt: this.checkedAt,
      lastError: this.lastError,
      authorizationFailed: this.authorizationFailed,
    };
  }

  isBusy(): boolean {
    return this.operation !== null;
  }

  /**
   * Reads the power state once. Returns `null` when the state could not be
   * determined, so callers never mistake a stale phase for a fresh one.
   * Skipped while an operation is running.
   */
  async readPhase(): Promise<VmPowerPhase | null> {
    const resourceId = this.requireProfile().targetResourceId;
    if (this.operation) return this.phase;
    try {
      const phase = await this.readState(resourceId);
      this.clearError();
      return phase;
    } catch (error) {
      this.recordFailure(error, false);
      return null;
    }
  }

  /** Reads the power state once and returns the published snapshot. */
  async refresh(): Promise<VmPowerSnapshot> {
    const phase = await this.readPhase();
    if (phase === null && this.lastError) this.options.logger.error('vm', this.lastError);
    return this.snapshot();
  }

  /** Triggers a start and returns immediately; the result arrives via snapshot(). */
  async start(): Promise<void> {
    const resourceId = this.beginOperation('start');
    void this.runStart(resourceId);
  }

  /** Triggers a deallocate and returns immediately; the result arrives via snapshot(). */
  async deallocate(): Promise<void> {
    const resourceId = this.beginOperation('deallocate');
    void this.runDeallocate(resourceId);
  }

  private requireProfile(): BastionProfile {
    const profile = this.options.profile();
    if (!profile) throw new Error('尚未配置 Azure Bastion');
    this.lastProfile = profile;
    return profile;
  }

  /** 脱敏用：配置在操作进行中被重置时，仍用最后一次已知的三个敏感值。 */
  private secrets(): BastionSecrets | null {
    return this.options.profile() ?? this.lastProfile;
  }

  private beginOperation(operation: VmPowerOperation): string {
    const profile = this.requireProfile();
    if (this.operation) throw new Error('已有电源操作正在进行');
    this.operation = operation;
    this.lastExecuted = null;
    this.clearError();
    this.emit('change');
    return profile.targetResourceId;
  }

  private clearError(): void {
    this.lastError = null;
    this.authorizationFailed = false;
  }

  private async readState(resourceId: string): Promise<VmPowerPhase> {
    const result = await this.runAzChecked(buildInstanceViewArgs(resourceId), READ_TIMEOUT_MS);
    this.phase = parsePowerState(result.stdout);
    this.checkedAt = new Date().toISOString();
    this.emit('change');
    return this.phase;
  }

  private async runPower(action: VmPowerOperation, resourceId: string): Promise<void> {
    await this.runAzChecked(buildPowerArgs(action, resourceId), POWER_TIMEOUT_MS);
  }

  private async runAzChecked(args: string[], timeoutMs: number): Promise<CommandResult> {
    const result = await this.runAz(args, timeoutMs);
    if (result.code !== 0) throw new Error(`${result.stderr}\n${result.stdout}`);
    return result;
  }

  private recordFailure(error: unknown, log = true): void {
    const text = error instanceof Error ? error.message : String(error ?? '');
    const info = describePowerError(text, this.secrets());
    this.lastError = info.message;
    this.authorizationFailed = info.authorizationFailed;
    if (log) this.options.logger.error('vm', info.message);
    this.emit('change');
  }

  private async restoreTunnel(): Promise<void> {
    try {
      await this.options.afterRunning();
    } catch (error) {
      // The VM itself is up; a tunnel failure is reported by the Bastion snapshot.
      this.options.logger.warn('vm', `VM 已运行，但恢复 50022 隧道失败：${summarizeError(error, 200)}`);
    }
  }

  private async runStart(resourceId: string): Promise<void> {
    let lastRead: VmPowerPhase = this.phase;
    let optimistic = false;
    try {
      lastRead = await this.readState(resourceId);
      if (lastRead === 'running') {
        this.options.logger.info('vm', 'VM 已在运行，跳过启动');
      } else {
        this.phase = 'starting';
        optimistic = true;
        this.emit('change');
        this.options.logger.info('vm', '正在启动 VM');
        await this.runPower('start', resourceId);
        this.lastExecuted = 'start';
        lastRead = await this.readState(resourceId);
        optimistic = false;
        if (lastRead !== 'running') {
          throw new Error(`启动后 VM 状态为 ${lastRead}，请稍后刷新状态确认`);
        }
        this.options.logger.info('vm', 'VM 已启动');
      }
      await this.restoreTunnel();
    } catch (error) {
      // A failed operation must not leave the UI claiming the VM is transitioning.
      if (optimistic) this.phase = lastRead;
      this.recordFailure(error);
    } finally {
      this.operation = null;
      this.emit('change');
    }
  }

  private async runDeallocate(resourceId: string): Promise<void> {
    let lastRead: VmPowerPhase = this.phase;
    let optimistic = false;
    try {
      await this.options.beforeStop();
      lastRead = await this.readState(resourceId);
      if (lastRead === 'deallocated') {
        this.options.logger.info('vm', 'VM 已处于已释放状态，跳过释放');
        return;
      }
      this.phase = 'stopping';
      optimistic = true;
      this.emit('change');
      this.options.logger.info('vm', '正在关闭并释放 VM');
      await this.runPower('deallocate', resourceId);
      this.lastExecuted = 'deallocate';
      lastRead = await this.readState(resourceId);
      optimistic = false;
      if (lastRead !== 'deallocated' && lastRead !== 'stopped') {
        throw new Error(`释放后 VM 状态为 ${lastRead}，请稍后刷新状态确认`);
      }
      this.options.logger.info('vm', 'VM 已关闭并释放');
    } catch (error) {
      if (optimistic) this.phase = lastRead;
      this.recordFailure(error);
    } finally {
      this.operation = null;
      this.emit('change');
    }
  }
}
