import type { BastionProfile } from '../types.js';
import { runCommand } from '../util/process.js';

export const BASTION_LOCAL_PORT = 50022;
export const BASTION_RESOURCE_PORT = 22;
export const RDP_RESOURCE_PORT = 3389;

type Target = Pick<BastionProfile, 'name' | 'resourceGroup' | 'targetResourceId'>;

/**
 * 只拼参数数组，不拼 shell 字符串。三个配置值在保存时已限制字符集，
 * 因此不会把 option 注入到 az 命令里。
 */
export function buildTunnelArgs(target: Target, localPort: number, resourcePort: number): string[] {
  return [
    'network',
    'bastion',
    'tunnel',
    '--name',
    target.name,
    '--resource-group',
    target.resourceGroup,
    '--target-resource-id',
    target.targetResourceId,
    '--resource-port',
    String(resourcePort),
    '--port',
    String(localPort),
  ];
}

/**
 * Locale-independent `az` lookup. `cmd.exe` reports a missing command in the
 * system language and in the OEM code page, so parsing its text is unreliable
 * on non-English Windows; `where.exe` / `which` only report success or failure.
 */
export async function locateAzureCli(): Promise<boolean> {
  try {
    const result =
      process.platform === 'win32'
        ? await runCommand('where.exe', ['az'], { timeoutMs: 10000 })
        : await runCommand('which', ['az'], { timeoutMs: 10000 });
    return result.code === 0;
  } catch {
    return false;
  }
}
