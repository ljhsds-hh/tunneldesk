import net from 'node:net';

/** Returns true when the TCP port can be bound on the given address. */
export function isPortFree(port: number, address = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    let settled = false;
    const done = (free: boolean) => {
      if (settled) return;
      settled = true;
      server.close(() => resolve(free));
    };
    server.once('error', () => done(false));
    server.listen({ port, host: address, exclusive: true }, () => done(true));
  });
}

/** Resolves true when a TCP connection to host:port succeeds within the timeout. */
export function probeTcp(port: number, host = '127.0.0.1', timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ port, host });
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

/** Finds the first free port at or above the preferred port (max 200 attempts). */
export async function findFreePort(preferred: number, address = '127.0.0.1'): Promise<number | null> {
  for (let offset = 0; offset < 200; offset += 1) {
    const candidate = preferred + offset;
    if (candidate > 65535) break;
    if (await isPortFree(candidate, address)) return candidate;
  }
  return null;
}

export function isValidPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535;
}

/** 控制台只允许绑定回环地址；`--host` 也不能把无认证的 API 暴露到局域网。 */
export function isLoopbackHost(value: string): boolean {
  const text = String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  return text === '127.0.0.1' || text === 'localhost' || text === '::1';
}

/** 端口映射的绑定地址必须是 localhost 或合法 IP，避免把主机名交给 DNS 解析。 */
export function isValidBindAddress(value: string): boolean {
  const text = String(value ?? '').trim().toLowerCase();
  if (!text) return false;
  if (text === 'localhost') return true;
  return net.isIP(text) !== 0;
}

export function isValidHostname(value: string): boolean {
  if (!value || value.length > 253) return false;
  if (value === 'localhost' || value === '::1') return true;
  const ipv4 = /^(\d{1,3}\.){3}\d{1,3}$/;
  if (ipv4.test(value)) {
    return value.split('.').every((part) => Number(part) >= 0 && Number(part) <= 255);
  }
  const hostname = /^(?=.{1,253}$)([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;
  return hostname.test(value);
}

const B_LOCAL_TARGETS = new Set(['localhost', '127.0.0.1', '::1']);

/**
 * True only when a mapping target literally points at the SSH host B itself.
 * Any other value - including B's own LAN IP - is a third-party address that B
 * can reach, for which opening a port on B's firewall is pointless.
 */
export function isBLocalTarget(targetHost: string): boolean {
  return B_LOCAL_TARGETS.has(String(targetHost ?? '').trim().toLowerCase());
}
