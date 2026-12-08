import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import type {
  BastionProfile,
  VmPowerCompleted,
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
const PHASE_BY_SUFFIX: Record<string, VmPowerPhase> = {
  starting: 'starting',
  running: 'running',
  stopping: 'stopping',
  stopped: 'stopped',
  deallocated: 'deallocated',
};

// `az` localises its messages, so only stable tokens may drive classification.
const AUTHORIZATION_FAILED = /AuthorizationFailed/i;
const AZ_NOT_FOUND = /not recognized|不是内部或外部命令|command not found|ENOENT/i;
const AZ_NOT_LOGGED_IN = /az login|not logged in|未登录/i;

const AUTHORIZATION_HINT =
  '当前 az 账号缺少该 VM 的电源操作权限（需要 Microsoft.Compute/virtualMachines/start/action 与 …/deallocate/action）。' +
  '请让管理员授予「虚拟机参与者」或「参与者」角色，或改用有权限的账号执行 az login。';

export const AZ_NOT_FOUND_MESSAGE = '未找到 Azure CLI（az），请确认已安装且在 PATH 中';

const TIMEOUT_MESSAGE = '电源命令超时，Azure 侧可能仍在执行，请稍后刷新状态确认';
const READ_TIMEOUT_MESSAGE = '读取电源状态超时，请稍后重试';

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
  return PHASE_BY_SUFFIX[suffix.toLowerCase()] ?? 'unknown';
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
  if (masked.includes(AZ_NOT_FOUND_MESSAGE)) {
    return { message: AZ_NOT_FOUND_MESSAGE, authorizationFailed: false };
  }
  if (AZ_NOT_FOUND.test(masked)) {
    return { message: AZ_NOT_FOUND_MESSAGE, authorizationFailed: false };
  }
  if (AZ_NOT_LOGGED_IN.test(masked)) {
    return { message: 'Azure CLI 未登录或不可用，请先在命令行执行 az login', authorizationFailed: false };
  }
  return { message: clampText(masked, 300), authorizationFailed: false };
}

export type GuardDecision = 'running' | 'blocked' | 'verify';

/**
 * Tunnel-guard decision from the published snapshot: `blocked` stops the
 * caller right away, `verify` asks for a fresh read first. A stale phase that
 * says "running" stays `running` so ordinary connects never pay for an `az`
 * call; only a stale *stop* is re-checked before the caller is refused.
 */
export function resolveGuardDecision(
  snapshot: { phase: VmPowerPhase; checkedAt: string | null },
  nowMs: number,
  ttlMs: number,
): GuardDecision {
  const { phase, checkedAt } = snapshot;
  if (phase === 'unknown') return 'verify';
  if (!isVmStoppedOrStopping(phase)) return 'running';
  const parsed = checkedAt ? Date.parse(checkedAt) : Number.NaN;
  const fresh = Number.isFinite(parsed) && nowMs - parsed <= ttlMs;
  return fresh ? 'blocked' : 'verify';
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

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && error.message.includes('命令执行超时');
}

/**
 * Owns the ARM power state of the single VM referenced by the Bastion profile.
 * Operations run in the background; progress and failures are published through
 * `snapshot()` and the 'change' event. Power state is never persisted.
 */
export class VmPowerController extends EventEmitter {
  private phase: VmPowerPhase = 'unknown';
  private operation: VmPowerOperation | null = null;
  private lastCompleted: VmPowerCompleted | null = null;
  private completedSeq = 0;
  private checkedAt: string | null = null;
  private lastError: string | null = null;
  private authorizationFailed = false;
  private lastProfile: BastionProfile | null = null;
  /** 配置变更、取消或新操作开始时递增；过期的异步结果一律丢弃。 */
  private generation = 0;
  /**
   * 操作被 reset/cancel 打断后，其 az 调用可能仍在执行；置位期间不接受
   * 新的电源操作，避免新旧两条电源命令并发。az 调用结束后由 finally 清除。
   */
  private draining = false;
  private readonly bootId = randomUUID();
  private readonly runAz: (args: string[], timeoutMs: number) => Promise<CommandResult>;

  constructor(private readonly options: VmPowerControllerOptions) {
    super();
    this.runAz = options.runAz ?? createAzRunner();
  }

  snapshot(): VmPowerSnapshot {
    return {
      phase: this.phase,
      operation: this.operation,
      draining: this.draining,
      lastCompleted: this.lastCompleted,
      checkedAt: this.checkedAt,
      lastError: this.lastError,
      authorizationFailed: this.authorizationFailed,
    };
  }

  isBusy(): boolean {
    return this.operation !== null || this.draining;
  }

  /**
   * Reads the power state once. Returns `null` when the state could not be
   * determined — while an operation is running or draining, when the read
   * fails, or when the configuration changed mid-read — so callers never
   * mistake a stale or optimistic phase for a fresh one.
   */
  async readPhase(): Promise<VmPowerPhase | null> {
    const resourceId = this.requireProfile().targetResourceId;
    if (this.operation || this.draining) return null;
    const generation = this.generation;
    try {
      const phase = await this.readState(resourceId, generation);
      if (phase !== null) this.clearError();
      return phase;
    } catch (error) {
      if (generation === this.generation) this.recordFailure(error, false);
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
    void this.runOperation('start', this.beginOperation('start'));
  }

  /** Triggers a deallocate and returns immediately; the result arrives via snapshot(). */
  async deallocate(): Promise<void> {
    void this.runOperation('deallocate', this.beginOperation('deallocate'));
  }

  /** 配置被修改或重置：丢弃在途操作的结果并清空全部电源状态。 */
  reset(): void {
    this.generation += 1;
    if (this.operation) {
      this.operation = null;
      this.draining = true;
    }
    this.phase = 'unknown';
    this.lastCompleted = null;
    this.checkedAt = null;
    this.clearError();
    this.emit('change');
  }

  /** 程序退出前调用：不再接受在途操作的结果，也不再发起新的 az 调用。 */
  cancel(): void {
    this.generation += 1;
    if (this.operation) {
      this.operation = null;
      this.draining = true;
      this.phase = 'unknown';
      this.lastError = '程序即将退出，电源操作已中止；Azure 侧可能仍在执行，请稍后刷新状态确认';
      this.authorizationFailed = false;
    }
    this.emit('change');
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
    if (this.draining) throw new Error('上一个电源操作仍在收尾，请稍候再试');
    if (this.operation) throw new Error('已有电源操作正在进行');
    this.generation += 1;
    this.operation = operation;
    this.clearError();
    this.emit('change');
    return profile.targetResourceId;
  }

  private clearError(): void {
    this.lastError = null;
    this.authorizationFailed = false;
  }

  /** 读取相位；期间配置变更或新操作开始时返回 null，不写回过期结果。 */
  private async readState(resourceId: string, generation: number): Promise<VmPowerPhase | null> {
    const result = await this.runAzChecked(buildInstanceViewArgs(resourceId), READ_TIMEOUT_MS);
    if (generation !== this.generation) return null;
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
      const text = maskSecrets(`恢复 50022 隧道失败：${summarizeError(error, 200)}`, this.secrets());
      this.options.logger.warn('vm', text);
    }
  }

  private async runOperation(action: VmPowerOperation, resourceId: string): Promise<void> {
    const generation = this.generation;
    const isStart = action === 'start';
    let lastRead: VmPowerPhase = this.phase;
    let optimistic = false;
    let powerStarted = false;
    let executed = false;
    let stoppedTunnels = false;
    let failed = false;

    try {
      // 先读状态（只读、无副作用）：VM 已处于目标状态时不必打断现有连接。
      const before = await this.readState(resourceId, generation);
      if (before === null) return;
      lastRead = before;
      if (isStart ? before === 'running' : before === 'deallocated') {
        this.options.logger.info('vm', isStart ? 'VM 已在运行，跳过启动' : 'VM 已处于已释放状态，跳过释放');
        if (isStart) await this.restoreTunnel();
        return;
      }

      if (!isStart) {
        await this.options.beforeStop();
        stoppedTunnels = true;
        // beforeStop 可能等待数秒；期间配置被改/被重置的话，不再对旧 VM 下发电源命令。
        if (generation !== this.generation) return;
      }

      powerStarted = true;
      this.phase = isStart ? 'starting' : 'stopping';
      optimistic = true;
      this.emit('change');
      this.options.logger.info('vm', isStart ? '正在启动 VM' : '正在关闭并释放 VM');
      await this.runPower(action, resourceId);
      executed = true;

      const after = await this.readState(resourceId, generation);
      if (after === null) return;
      lastRead = after;
      optimistic = false;
      const expected = isStart ? after === 'running' : after === 'deallocated' || after === 'stopped';
      if (!expected) {
        throw new Error(`${isStart ? '启动' : '释放'}后 VM 状态为 ${after}，请稍后刷新状态确认`);
      }
      this.options.logger.info('vm', isStart ? 'VM 已启动' : 'VM 已关闭并释放');
      if (isStart) await this.restoreTunnel();
    } catch (error) {
      if (generation !== this.generation) return;
      failed = true;
      if (isTimeoutError(error)) {
        // 本地超时不代表 ARM 侧停止执行，回滚成旧相位会让界面给出错误结论。
        this.phase = 'unknown';
        this.recordFailure(new Error(powerStarted ? TIMEOUT_MESSAGE : READ_TIMEOUT_MESSAGE));
      } else {
        // 失败的操作不能让界面长期停在「启动中 / 停止中」。
        if (optimistic) this.phase = lastRead;
        this.recordFailure(error);
      }
      // 关机失败且 VM 仍在运行：把刚才断开的隧道与 SSH 恢复回来。
      if (stoppedTunnels && lastRead === 'running' && !isTimeoutError(error)) {
        await this.restoreTunnel();
      }
    } finally {
      if (this.draining) {
        this.draining = false;
        this.emit('change');
      }
      if (generation === this.generation) {
        this.operation = null;
        this.completedSeq += 1;
        this.lastCompleted = {
          bootId: this.bootId,
          seq: this.completedSeq,
          action,
          executed,
          ok: !failed,
          authorizationFailed: this.authorizationFailed,
        };
        this.emit('change');
      }
    }
  }
}
