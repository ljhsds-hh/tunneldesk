import type { BastionProfile } from '../types.js';
import { stripAnsi } from '../util/text.js';

/** 三个敏感值（Bastion 名 / 资源组 / VM 资源 ID）所在的部分配置。 */
export type BastionSecrets = Pick<BastionProfile, 'name' | 'resourceGroup' | 'targetResourceId'>;

/** 三个敏感值（Bastion 名 / 资源组 / VM 资源 ID）。 */
export function bastionSecrets(profile: BastionSecrets | null): string[] {
  if (!profile) return [];
  return [profile.targetResourceId, profile.name, profile.resourceGroup]
    .map((value) => String(value ?? '').trim())
    .filter((value) => value.length > 0)
    .sort((a, b) => b.length - a.length);
}

/** 在任何出口（日志、错误、诊断面板）替换掉三个敏感值。 */
export function maskSecrets(text: string, profile: BastionSecrets | null): string {
  return redactSecrets(String(text ?? ''), bastionSecrets(profile));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 按长度降序替换一组敏感值。大小写不敏感：az 可能对资源 ID 中的段做大小写
 * 规范化（如 resourcegroups），精确替换会漏脱敏。
 */
export function redactSecrets(text: string, secrets: string[]): string {
  let result = stripAnsi(String(text ?? ''));
  for (const secret of secrets) {
    if (!secret) continue;
    result = result.replace(new RegExp(escapeRegExp(secret), 'gi'), '***');
  }
  return result;
}

/** 配置卡片里的打码展示。 */
export function maskValue(value: string): string {
  const text = String(value ?? '');
  if (!text) return '未填写';
  if (text.length <= 8) return '••••••';
  return `${text.slice(0, 4)}…${text.slice(-4)}`;
}
