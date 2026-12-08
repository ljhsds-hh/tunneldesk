import { useEffect, useState } from 'react';
import type { VmPowerCompleted, VmPowerSnapshot } from './types';

export const ID_PLACEHOLDER = '<VM 资源 ID>';
export const ACCOUNT_PLACEHOLDER = '<上一步输出的账号>';
export const ACCOUNT_MAX_LENGTH = 128;
/** 拼进命令行前限制字符集，并禁止以 - 开头（会被 az 当成选项）。 */
const ACCOUNT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9@._-]*$/;

const ACK_KEY = 'tunneldesk-vm-power-ack';
const VERIFIED_KEY = 'tunneldesk-vm-power-verified';
const SEQ_KEY = 'tunneldesk-vm-power-seq';

export interface SelfCheckStep {
  title: string;
  /** 界面上显示的命令：敏感值用占位符。 */
  display: string;
  /** 复制到剪贴板的命令：VM 资源 ID 替换为真实值。 */
  copy: string;
  criteria: string;
  /** 需要账号的步骤在账号为空时不可复制，避免复制出无法执行的命令。 */
  needsAccount: boolean;
}

export function validateAccount(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > ACCOUNT_MAX_LENGTH) return `最多 ${ACCOUNT_MAX_LENGTH} 个字符`;
  return ACCOUNT_PATTERN.test(trimmed) ? null : '只能包含字母、数字、@、.、_、-，且不能以 - 开头';
}

export function buildSelfCheck(targetResourceId: string | null, account: string): SelfCheckStep[] {
  const id = targetResourceId ?? ID_PLACEHOLDER;
  const assignee = account || ACCOUNT_PLACEHOLDER;
  return [
    {
      title: '确认当前 az 账号',
      display: 'az account show --query user.name -o tsv',
      copy: 'az account show --query user.name -o tsv',
      criteria: '输出的就是当前 az login 的账号；把它填进上面的输入框，下面的命令就会带上它。',
      needsAccount: false,
    },
    {
      title: '查看该账号在这台 VM 上的角色',
      display: `az role assignment list --assignee ${ACCOUNT_PLACEHOLDER} --scope ${ID_PLACEHOLDER} -o table`,
      copy: `az role assignment list --assignee ${assignee} --scope ${id} -o table`,
      criteria: '出现 Contributor / Owner / Virtual Machine Contributor 即具备；只有 Reader 则不具备。',
      needsAccount: true,
    },
    {
      title: '读取电源状态（零风险）',
      display: `az vm get-instance-view --ids ${ID_PLACEHOLDER} --query "instanceView.statuses[?starts_with(code,'PowerState/')].code" -o tsv`,
      copy: `az vm get-instance-view --ids ${id} --query "instanceView.statuses[?starts_with(code,'PowerState/')].code" -o tsv`,
      criteria: '能输出 PowerState/running 说明读权限正常。',
      needsAccount: false,
    },
  ];
}

export interface VerificationRecord {
  /** 记录绑定的 VM；配置改成另一台 VM 后旧记录自动失效。 */
  targetResourceId: string;
  start: boolean;
  deallocate: boolean;
}

export interface VerificationState {
  start: boolean;
  deallocate: boolean;
  powerVerified: boolean;
}

const EMPTY_STATE: VerificationState = { start: false, deallocate: false, powerVerified: false };

function readItem(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeItem(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    /* 隐私模式下可能不可写 */
  }
}

export function readAck(): boolean {
  return readItem(ACK_KEY) === '1';
}

export function writeAck(): void {
  writeItem(ACK_KEY, '1');
}

function readRecord(): VerificationRecord | null {
  const raw = readItem(VERIFIED_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<VerificationRecord>;
    if (typeof parsed.targetResourceId !== 'string') return null;
    return {
      targetResourceId: parsed.targetResourceId,
      start: parsed.start === true,
      deallocate: parsed.deallocate === true,
    };
  } catch {
    return null;
  }
}

function readSeq(): number {
  const raw = Number(readItem(SEQ_KEY));
  return Number.isInteger(raw) && raw > 0 ? raw : 0;
}

/**
 * 纯函数：给定已处理的序号与当前记录，决定是否需要更新「已验证」记录。
 * 只有真正执行过 az 电源命令且成功的操作才算验证；权限失败会清除对应标记。
 */
export function resolveVerification(
  record: VerificationRecord | null,
  targetResourceId: string,
  completed: VmPowerCompleted | null,
  processedSeq: number,
): { record: VerificationRecord; processedSeq: number } | null {
  if (!completed || completed.seq <= processedSeq) return null;

  const base: VerificationRecord =
    record && record.targetResourceId === targetResourceId
      ? { ...record }
      : { targetResourceId, start: false, deallocate: false };

  if (completed.authorizationFailed) base[completed.action] = false;
  else if (completed.executed && completed.ok) base[completed.action] = true;

  return { record: base, processedSeq: completed.seq };
}

/**
 * 跟踪「这台电脑是否已验证能开关这台 VM」。必须挂在常驻组件上：
 * 电源操作是后台执行的，用户可能已经切到别的页面。
 */
export function useVmPowerVerification(
  vm: VmPowerSnapshot | null,
  targetResourceId: string | null,
): VerificationState {
  const [record, setRecord] = useState<VerificationRecord | null>(readRecord);

  useEffect(() => {
    if (!vm || !targetResourceId) return;
    const next = resolveVerification(readRecord(), targetResourceId, vm.lastCompleted, readSeq());
    if (!next) return;
    writeItem(VERIFIED_KEY, JSON.stringify(next.record));
    writeItem(SEQ_KEY, String(next.processedSeq));
    setRecord(next.record);
  }, [vm?.lastCompleted?.seq, targetResourceId]);

  if (!record || !targetResourceId || record.targetResourceId !== targetResourceId) return EMPTY_STATE;
  return {
    start: record.start,
    deallocate: record.deallocate,
    powerVerified: record.start && record.deallocate,
  };
}
