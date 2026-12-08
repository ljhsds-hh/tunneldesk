import type { BastionProfile } from '../types.js';
import { clampText, toSingleLine } from '../util/text.js';
import { maskSecrets } from './mask.js';

export type VmPowerPhase = 'unknown' | 'starting' | 'running' | 'stopping' | 'stopped' | 'deallocated';
export type VmPowerOperation = 'start' | 'deallocate';

type ProfileSecrets = Pick<BastionProfile, 'name' | 'resourceGroup' | 'targetResourceId'> | null;

const POWER_STATE_PATTERN = /PowerState\/([A-Za-z]+)/i;
const KNOWN_PHASES = new Set<string>(['starting', 'running', 'stopping', 'stopped', 'deallocated']);

// `az` localises its messages, so only stable tokens may drive classification.
const AUTHORIZATION_FAILED = /AuthorizationFailed/i;
const AZ_NOT_FOUND = /not recognized|不是内部或外部命令|command not found|ENOENT/i;
const AZ_NOT_LOGGED_IN = /az login|not logged in|未登录/i;

const AUTHORIZATION_HINT =
  '当前 az 账号缺少该 VM 的电源操作权限（需要 Microsoft.Compute/virtualMachines/start/action 与 …/deallocate/action）。' +
  '请让管理员授予「虚拟机参与者」或「参与者」角色，或改用有权限的账号执行 az login。';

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

export function isVmStopped(phase: VmPowerPhase): boolean {
  return phase === 'stopped' || phase === 'deallocated' || phase === 'stopping';
}

/** Classifies az output into an actionable, masked, single-line message. */
export function describePowerError(text: string, profile: ProfileSecrets): PowerErrorInfo {
  const masked = toSingleLine(maskSecrets(String(text ?? ''), profile));
  if (!masked) return { message: 'VM 电源操作失败', authorizationFailed: false };
  if (AUTHORIZATION_FAILED.test(masked)) return { message: AUTHORIZATION_HINT, authorizationFailed: true };
  if (AZ_NOT_FOUND.test(masked)) {
    return { message: '未找到 Azure CLI（az），请确认已安装且在 PATH 中', authorizationFailed: false };
  }
  if (AZ_NOT_LOGGED_IN.test(masked)) {
    return { message: 'Azure CLI 未登录或不可用，请先在命令行执行 az login', authorizationFailed: false };
  }
  return { message: clampText(masked, 300), authorizationFailed: false };
}
