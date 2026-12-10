import { useCallback, useEffect, useState } from 'react';
import type { VmPowerCompleted, VmPowerSnapshot } from './types';

export const ID_PLACEHOLDER = '<VM 资源 ID>';
export const ACCOUNT_PLACEHOLDER = '<上一步输出的账号>';
export const ACCOUNT_MAX_LENGTH = 128;
/** 拼进命令行前限制字符集，并禁止以 - 开头（会被 az 当成选项）。 */
const ACCOUNT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9@._-]*$/;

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
  /** 记录绑定的 VM 指纹；不保存完整资源 ID，避免浏览器存储泄露 Azure 标识。 */
  vmId: string;
  start: boolean;
  deallocate: boolean;
  /** 首次使用提醒已确认；绑定同一台 VM，授权失败后需要重新确认。 */
  acked: boolean;
}

/** 64 位 FNV-1a：只用于绑定/失效判断，不保存原始 VM 资源 ID。 */
export function hashVmId(value: string): string {
  let hash = 0xcbf29ce484222325n;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= BigInt(value.charCodeAt(index));
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, '0');
}

/** 序号游标：携带产生结果的服务端进程标识，重启后重新结算。 */
export interface SeqCursor {
  bootId: string;
  seq: number;
}

/** 「已验证」状态对组件暴露的视图。 */
export interface VerificationState {
  start: boolean;
  deallocate: boolean;
  powerVerified: boolean;
  /** 首次使用提醒已确认（绑定当前 VM）。 */
  acked: boolean;
}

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

/** 旧版本存的是纯数字序号；没有 bootId 的游标视为无效，重新结算一次无害。 */
export function parseCursor(raw: string | null): SeqCursor | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<SeqCursor>;
    if (typeof parsed.bootId !== 'string' || !parsed.bootId) return null;
    if (typeof parsed.seq !== 'number' || !Number.isInteger(parsed.seq) || parsed.seq <= 0) return null;
    return { bootId: parsed.bootId, seq: parsed.seq };
  } catch {
    return null;
  }
}

function readCursor(): SeqCursor | null {
  return parseCursor(readItem(SEQ_KEY));
}

function readRecord(): VerificationRecord | null {
  const raw = readItem(VERIFIED_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<VerificationRecord> & { targetResourceId?: unknown };
    let vmId = typeof parsed.vmId === 'string' ? parsed.vmId : '';
    if (!vmId && typeof parsed.targetResourceId === 'string') {
      // 旧版本把完整资源 ID 存在 localStorage；读到后立即改写为哈希，
      // 避免继续保留原始值。
      vmId = hashVmId(parsed.targetResourceId);
      writeItem(
        VERIFIED_KEY,
        JSON.stringify({
          vmId,
          start: parsed.start === true,
          deallocate: parsed.deallocate === true,
          acked: parsed.acked === true,
        }),
      );
    }
    if (!vmId) return null;
    return {
      vmId,
      start: parsed.start === true,
      deallocate: parsed.deallocate === true,
      acked: parsed.acked === true,
    };
  } catch {
    return null;
  }
}

/**
 * 纯函数：给定已处理的游标与当前记录，决定是否需要更新「已验证」记录。
 * 只有真正执行过 az 电源命令且成功的操作才算验证；权限失败会清除对应标记
 * 并让首次提醒重新出现。服务端重启（bootId 变化）后序号从小数字重新计数，
 * 游标里没有这个 bootId 时一律按未处理结算。
 */
export function resolveVerification(
  record: VerificationRecord | null,
  targetResourceId: string,
  completed: VmPowerCompleted | null,
  cursor: SeqCursor | null,
): { record: VerificationRecord; cursor: SeqCursor } | null {
  if (!completed) return null;
  if (cursor && cursor.bootId === completed.bootId && completed.seq <= cursor.seq) return null;

  const vmId = hashVmId(targetResourceId);
  const base: VerificationRecord =
    record && record.vmId === vmId
      ? { ...record, acked: record.acked === true }
      : { vmId, start: false, deallocate: false, acked: false };

  if (completed.authorizationFailed) {
    base[completed.action] = false;
    base.acked = false;
  } else if (completed.executed && completed.ok) {
    base[completed.action] = true;
  }

  return { record: base, cursor: { bootId: completed.bootId, seq: completed.seq } };
}

/**
 * 跟踪「这台电脑是否已验证能开关这台 VM」。必须挂在常驻组件上：
 * 电源操作是后台执行的，用户可能已经切到别的页面。
 */
export function useVmPowerVerification(
  vm: VmPowerSnapshot | null,
  targetResourceId: string | null,
): VerificationState & { ackNotice: () => void } {
  const [record, setRecord] = useState<VerificationRecord | null>(readRecord);
  const vmId = targetResourceId ? hashVmId(targetResourceId) : null;

  useEffect(() => {
    if (!vm || !targetResourceId) return;
    const next = resolveVerification(readRecord(), targetResourceId, vm.lastCompleted, readCursor());
    if (!next) return;
    writeItem(VERIFIED_KEY, JSON.stringify(next.record));
    writeItem(SEQ_KEY, JSON.stringify(next.cursor));
    setRecord(next.record);
  }, [vm?.lastCompleted?.seq, vm?.lastCompleted?.bootId, targetResourceId]);

  const ackNotice = useCallback(() => {
    if (!vmId) return;
    const current = readRecord();
    const base: VerificationRecord =
      current && current.vmId === vmId
        ? { ...current, acked: true }
        : { vmId, start: false, deallocate: false, acked: true };
    writeItem(VERIFIED_KEY, JSON.stringify(base));
    setRecord(base);
  }, [vmId]);

  const bound = record && vmId && record.vmId === vmId ? record : null;
  return {
    start: bound?.start ?? false,
    deallocate: bound?.deallocate ?? false,
    powerVerified: bound ? bound.start && bound.deallocate : false,
    acked: bound?.acked === true,
    ackNotice,
  };
}
