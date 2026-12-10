import os from 'node:os';
import type { AppSnapshot, BastionProfile } from '../types.js';
import { bastionSecrets, redactSecrets } from '../bastion/mask.js';

export interface DiagnosticsInput {
  snapshot: AppSnapshot;
  dataDir: string;
  bastion: BastionProfile | null;
}

/**
 * Builds a shareable troubleshooting report.
 *
 * The snapshot already carries the redacted logs and the public Bastion profile,
 * but paths and the Bastion identifiers are still sensitive, so they are masked
 * here as well. Private keys and the RDP cipher never enter the snapshot.
 */
export function buildDiagnosticsReport(input: DiagnosticsInput): { filename: string; body: string } {
  const payload = JSON.parse(JSON.stringify(input.snapshot)) as AppSnapshot;
  const hostList = payload.hosts ?? [];
  const secrets = [
    input.dataDir,
    input.snapshot.host?.keyPath ?? '',
    ...hostList.map((item) => item.keyPath),
    ...bastionSecrets(input.bastion),
  ]
    .filter((value): value is string => Boolean(value))
    .sort((a, b) => b.length - a.length);

  const scrub = (value: string): string => redactSecrets(value, secrets);

  payload.dataDir = '***';
  if (payload.host) payload.host.keyPath = '***';
  // 多主机列表同样带 keyPath，诊断包是给他人看的，必须一并打码。
  for (const item of hostList) item.keyPath = '***';
  if (payload.bastion.profile) {
    payload.bastion.profile.name = '***';
    payload.bastion.profile.resourceGroup = '***';
    payload.bastion.profile.targetResourceId = '***';
    payload.bastion.profile.rdpUsername = payload.bastion.profile.rdpUsername ? '***' : '';
  }

  payload.logs = payload.logs.map((entry) => ({ ...entry, message: scrub(entry.message) }));
  payload.proxyLogs = payload.proxyLogs.map((entry) => ({
    ...entry,
    target: scrub(entry.target),
    error: entry.error ? scrub(entry.error) : entry.error,
  }));
  payload.link.lastError = payload.link.lastError ? scrub(payload.link.lastError) : null;
  payload.firewall.lastError = payload.firewall.lastError ? scrub(payload.firewall.lastError) : null;
  for (const mapping of payload.mappings) {
    mapping.runtime.lastError = mapping.runtime.lastError ? scrub(mapping.runtime.lastError) : null;
  }
  payload.bastion.tunnel.lastError = payload.bastion.tunnel.lastError
    ? scrub(payload.bastion.tunnel.lastError)
    : null;
  payload.bastion.tunnel.diagnostics = payload.bastion.tunnel.diagnostics.map(scrub);
  payload.bastion.vm.lastError = payload.bastion.vm.lastError ? scrub(payload.bastion.vm.lastError) : null;
  payload.bastion.rdpSessions = payload.bastion.rdpSessions.map((session) => ({
    ...session,
    lastError: session.lastError ? scrub(session.lastError) : null,
  }));

  const generatedAt = new Date().toISOString();
  const report = {
    generatedAt,
    note: 'Bastion 配置、密钥路径与密码类字段已打码；不包含私钥与密码明文。',
    runtime: {
      version: payload.version,
      platform: `${os.type()} ${os.release()}`,
      arch: process.arch,
      node: process.version,
      uptimeMs: payload.uptimeMs,
    },
    snapshot: payload,
  };

  return {
    filename: `tunneldesk-diagnostics-${generatedAt.replace(/[:.]/g, '-')}.json`,
    body: JSON.stringify(report, null, 2),
  };
}
