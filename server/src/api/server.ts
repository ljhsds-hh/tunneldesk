import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { App, AppError } from '../app.js';
import { buildPacScript } from '../proxy/pac.js';
import { summarizeError } from '../util/text.js';

const MAX_BODY = 1024 * 1024;

const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'geolocation=(), microphone=(), camera=()',
  // 前端资源全部本地化；不允许外部脚本/字体，只放宽 React 需要的行内样式。
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
};

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.map': 'application/json; charset=utf-8',
};

export interface ServerOptions {
  port: number;
  host?: string;
}

export function startConsoleServer(app: App, options: ServerOptions): Promise<http.Server> {
  const host = options.host ?? '127.0.0.1';
  const webDist = app.resolveWebDist();

  const server = http.createServer((req, res) => {
    void handle(app, webDist, req, res);
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, host, () => {
      server.removeListener('error', reject);
      resolve(server);
    });
  });
}

async function handle(app: App, webDist: string | null, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
  const pathname = url.pathname;
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);

  try {
    if (pathname === '/proxy.pac') {
      if (!isLoopbackSocket(req)) {
        res.writeHead(403).end('Forbidden');
        return;
      }
      if (!isLocalRequest(req)) {
        res.writeHead(403).end('Forbidden');
        return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { Allow: 'GET, HEAD' }).end('Method Not Allowed');
        return;
      }
      // PAC 可能在局域网的浏览器里执行；用请求到达本机时使用的地址，
      // 而不是固定 127.0.0.1，否则其他设备会把请求代理到它自己。
      const script = buildPacScript(app.getConfig().proxy, hostHeaderName(req));
      res.writeHead(200, {
        'Content-Type': 'application/x-ns-proxy-autoconfig; charset=utf-8',
        'Cache-Control': 'no-store, no-cache, must-revalidate',
        'Content-Length': Buffer.byteLength(script),
      });
      res.end(req.method === 'HEAD' ? undefined : script);
      return;
    }

    if (pathname.startsWith('/api/')) {
      // Host/Origin 头可以伪造；API 与 PAC 额外要求连接本身来自回环地址。
      if (!isLoopbackSocket(req) || !isLocalRequest(req)) {
        sendJson(res, 403, { error: '仅允许本机访问' });
        return;
      }
      await handleApi(app, req, res, url);
      return;
    }
    serveStatic(webDist, pathname, res);
  } catch (error) {
    if (error instanceof AppError) {
      sendJson(res, error.status, { error: error.message });
      return;
    }
    const message = summarizeError(error, 500);
    app.logger.error('api', message);
    sendJson(res, 500, { error: message });
  }
}

async function handleApi(app: App, req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
  const method = (req.method ?? 'GET').toUpperCase();
  const pathname = url.pathname;

  if ((method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE') && !isTrustedOrigin(req)) {
    throw new AppError('请求来源不被信任', 403);
  }

  if (method === 'GET' && pathname === '/api/state') {
    sendJson(res, 200, app.snapshot());
    return;
  }

  if (method === 'GET' && pathname === '/api/events') {
    openEventStream(app, req, res);
    return;
  }

  if (method === 'GET' && pathname === '/api/logs') {
    sendJson(res, 200, { logs: app.logger.list(), proxyLogs: app.proxy.logs });
    return;
  }

  if (method === 'GET' && pathname === '/api/diagnostics') {
    const artifact = app.diagnosticsArtifact();
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="${artifact.filename}"`,
      'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(artifact.body),
    });
    res.end(artifact.body);
    return;
  }

  if (method === 'GET' && pathname === '/api/ports/available') {
    const preferred = Number(url.searchParams.get('port') ?? '10000');
    const port = await app.findFreePort(preferred);
    sendJson(res, 200, { port });
    return;
  }

  if (method === 'POST' && pathname === '/api/hosts') {
    const body = await readJson(req);
    const host = await app.setupHost({
      name: asString(body.name),
      connectionType:
        body.connectionType === 'azure-bastion'
          ? 'azure-bastion'
          : body.connectionType === 'ssh'
            ? 'ssh'
            : undefined,
      host: asString(body.host),
      port: Number(body.port ?? 22),
      username: asString(body.username),
      password: asString(body.password),
      authMode: body.authMode === 'key' ? 'key' : 'password',
      privateKey: body.privateKey === undefined ? undefined : asString(body.privateKey),
      passphrase: body.passphrase === undefined ? undefined : asString(body.passphrase),
    });
    sendJson(res, 201, { host });
    return;
  }

  const hostConnectionMatch = pathname.match(/^\/api\/hosts\/([^/]+)\/connection$/);
  if (hostConnectionMatch && method === 'PUT') {
    const id = decodeURIComponent(hostConnectionMatch[1] ?? '');
    const body = await readJson(req);
    if (body.connectionType !== 'ssh' && body.connectionType !== 'azure-bastion') {
      throw new AppError('连接方式不合法');
    }
    await app.updateHostConnection(id, {
      connectionType: body.connectionType,
      host: body.host === undefined ? undefined : asString(body.host),
      port: body.port === undefined ? undefined : Number(body.port),
    });
    sendJson(res, 200, { ok: true });
    return;
  }

  const trustFingerprintMatch = pathname.match(/^\/api\/hosts\/([^/]+)\/trust-fingerprint$/);
  if (trustFingerprintMatch && method === 'POST') {
    const id = decodeURIComponent(trustFingerprintMatch[1] ?? '');
    sendJson(res, 200, { ok: true, ...(await app.trustHostFingerprint(id)) });
    return;
  }

  const reimportKeyMatch = pathname.match(/^\/api\/hosts\/([^/]+)\/reimport-key$/);
  if (reimportKeyMatch && method === 'POST') {
    const id = decodeURIComponent(reimportKeyMatch[1] ?? '');
    const body = await readJson(req);
    sendJson(
      res,
      200,
      await app.reimportHostKey(id, {
        privateKey: asString(body.privateKey),
        passphrase: body.passphrase === undefined ? undefined : asString(body.passphrase),
      }),
    );
    return;
  }

  const hostMatch = pathname.match(/^\/api\/hosts\/([^/]+)(?:\/(activate|connect|disconnect|test))?$/);
  if (hostMatch) {
    const id = decodeURIComponent(hostMatch[1] ?? '');
    const action = hostMatch[2];
    if (method === 'PATCH' && !action) {
      const body = await readJson(req);
      await app.renameHost(id, asString(body.name));
      sendJson(res, 200, { ok: true });
      return;
    }
    if (method === 'DELETE' && !action) {
      const result = await app.removeHost(id);
      sendJson(res, 200, { ok: true, ...result });
      return;
    }
    if (method === 'POST' && action === 'activate') {
      await app.activateHost(id);
      sendJson(res, 200, { ok: true });
      return;
    }
    if (method === 'POST' && action === 'connect') {
      await app.connect();
      sendJson(res, 200, { ok: true });
      return;
    }
    if (method === 'POST' && action === 'disconnect') {
      await app.disconnect();
      sendJson(res, 200, { ok: true });
      return;
    }
    if (method === 'POST' && action === 'test') {
      sendJson(res, 200, await app.testHost(id));
      return;
    }
  }

  if (method === 'POST' && pathname === '/api/mappings') {
    const body = await readJson(req);
    const mapping = await app.createMapping({
      name: asString(body.name),
      hostId: asString(body.hostId),
      bindAddress: asString(body.bindAddress) || '127.0.0.1',
      localPort: Number(body.localPort),
      targetHost: asString(body.targetHost) || '127.0.0.1',
      targetPort: Number(body.targetPort),
      enabled: body.enabled === undefined ? true : Boolean(body.enabled),
      syncFirewall: body.syncFirewall === undefined ? true : Boolean(body.syncFirewall),
      autoStart: body.autoStart === undefined ? true : Boolean(body.autoStart),
      allowLanAccess: body.allowLanAccess === undefined ? false : Boolean(body.allowLanAccess),
      group: asString(body.group),
    });
    sendJson(res, 201, { mapping });
    return;
  }

  const mappingStartMatch = pathname.match(/^\/api\/mappings\/([^/]+)\/start$/);
  if (mappingStartMatch && method === 'POST') {
    const id = decodeURIComponent(mappingStartMatch[1] ?? '');
    sendJson(res, 200, { runtime: await app.startMapping(id) });
    return;
  }

  const mappingTestMatch = pathname.match(/^\/api\/mappings\/([^/]+)\/test$/);
  if (mappingTestMatch && method === 'POST') {
    const id = decodeURIComponent(mappingTestMatch[1] ?? '');
    sendJson(res, 200, await app.testMapping(id));
    return;
  }

  const mappingMatch = pathname.match(/^\/api\/mappings\/([^/]+)$/);
  if (mappingMatch) {
    const id = decodeURIComponent(mappingMatch[1] ?? '');
    if (method === 'PATCH') {
      const body = await readJson(req);
      const mapping = await app.updateMapping(id, {
        name: body.name === undefined ? undefined : asString(body.name),
        bindAddress: body.bindAddress === undefined ? undefined : asString(body.bindAddress),
        localPort: body.localPort === undefined ? undefined : Number(body.localPort),
        targetHost: body.targetHost === undefined ? undefined : asString(body.targetHost),
        targetPort: body.targetPort === undefined ? undefined : Number(body.targetPort),
        enabled: body.enabled === undefined ? undefined : Boolean(body.enabled),
        syncFirewall: body.syncFirewall === undefined ? undefined : Boolean(body.syncFirewall),
        autoStart: body.autoStart === undefined ? undefined : Boolean(body.autoStart),
        allowLanAccess: body.allowLanAccess === undefined ? undefined : Boolean(body.allowLanAccess),
        group: body.group === undefined ? undefined : asString(body.group),
      });
      sendJson(res, 200, { mapping });
      return;
    }
    if (method === 'DELETE') {
      await app.deleteMapping(id);
      sendJson(res, 200, { ok: true });
      return;
    }
  }

  if (method === 'PUT' && pathname === '/api/mapping-groups') {
    const body = await readJson(req);
    sendJson(res, 200, await app.setMappingGroupOrder(body.order));
    return;
  }

  const groupMatch = pathname.match(/^\/api\/mapping-groups\/([^/]+)$/);
  if (groupMatch) {
    const name = decodeURIComponent(groupMatch[1] ?? '');
    if (method === 'PATCH') {
      const body = await readJson(req);
      sendJson(res, 200, await app.renameMappingGroup(name, asString(body.name)));
      return;
    }
    if (method === 'DELETE') {
      sendJson(res, 200, await app.deleteMappingGroup(name));
      return;
    }
  }

  if (method === 'PUT' && pathname === '/api/proxy') {
    const body = await readJson(req);
    const proxy = await app.updateProxy({
      enabled: body.enabled === undefined ? undefined : Boolean(body.enabled),
      port: body.port === undefined ? undefined : Number(body.port),
      allowLan: body.allowLan === undefined ? undefined : Boolean(body.allowLan),
      logLimit: body.logLimit === undefined ? undefined : Number(body.logLimit),
      routingMode:
        body.routingMode === 'all' || body.routingMode === 'whitelist' ? body.routingMode : undefined,
      whitelist: body.whitelist === undefined ? undefined : (body.whitelist as string[]),
    });
    sendJson(res, 200, { proxy });
    return;
  }

  if (method === 'POST' && pathname === '/api/proxy/test') {
    const body = await readJson(req);
    const result = await app.testProxy(asString(body.url));
    sendJson(res, 200, result);
    return;
  }

  if (method === 'POST' && pathname === '/api/firewall/sync') {
    sendJson(res, 200, await app.syncFirewall());
    return;
  }

  if (method === 'PUT' && pathname === '/api/settings') {
    const body = await readJson(req);
    const settings = await app.updateSettings({
      theme: body.theme === 'light' ? 'light' : body.theme === 'dark' ? 'dark' : undefined,
      reconnect: body.reconnect === undefined ? undefined : Boolean(body.reconnect),
      startProxyOnBoot:
        body.startProxyOnBoot === undefined ? undefined : Boolean(body.startProxyOnBoot),
      startMappingsOnBoot:
        body.startMappingsOnBoot === undefined ? undefined : Boolean(body.startMappingsOnBoot),
    });
    sendJson(res, 200, { settings });
    return;
  }

  if (method === 'PUT' && pathname === '/api/bastion') {
    const body = await readJson(req);
    const profile = await app.saveBastion({
      name: body.name === undefined ? undefined : asString(body.name),
      resourceGroup: body.resourceGroup === undefined ? undefined : asString(body.resourceGroup),
      targetResourceId:
        body.targetResourceId === undefined ? undefined : asString(body.targetResourceId),
      rdpUsername: body.rdpUsername === undefined ? undefined : asString(body.rdpUsername),
      rdpPassword: body.rdpPassword === undefined ? undefined : asString(body.rdpPassword),
      clearRdpPassword: body.clearRdpPassword === undefined ? undefined : Boolean(body.clearRdpPassword),
      autoStartTunnel: body.autoStartTunnel === undefined ? undefined : Boolean(body.autoStartTunnel),
      rdpUseAllMonitors:
        body.rdpUseAllMonitors === undefined ? undefined : Boolean(body.rdpUseAllMonitors),
    });
    sendJson(res, 200, { profile });
    return;
  }

  if (method === 'DELETE' && pathname === '/api/bastion') {
    await app.resetBastion();
    sendJson(res, 200, { ok: true });
    return;
  }

  if (method === 'POST' && pathname === '/api/bastion/tunnel/start') {
    await app.startBastionTunnel();
    sendJson(res, 200, { ok: true });
    return;
  }

  if (method === 'POST' && pathname === '/api/bastion/tunnel/stop') {
    await app.stopBastionTunnel();
    sendJson(res, 200, { ok: true });
    return;
  }

  if (method === 'POST' && pathname === '/api/bastion/tunnel/kill-owner') {
    await app.killBastionPortOwner();
    sendJson(res, 200, { ok: true });
    return;
  }

  if (method === 'POST' && pathname === '/api/bastion/rdp') {
    sendJson(res, 200, await app.openRdp());
    return;
  }

  if (method === 'POST' && pathname === '/api/bastion/vm/refresh') {
    assertLoopbackSocket(req);
    sendJson(res, 200, { vm: await app.refreshVmPower() });
    return;
  }

  if (method === 'POST' && pathname === '/api/bastion/vm/start') {
    assertLoopbackSocket(req);
    await app.startVm();
    sendJson(res, 202, { ok: true });
    return;
  }

  if (method === 'POST' && pathname === '/api/bastion/vm/deallocate') {
    assertLoopbackSocket(req);
    await app.deallocateVm();
    sendJson(res, 202, { ok: true });
    return;
  }

  throw new AppError('接口不存在', 404);
}

function openEventStream(app: App, req: http.IncomingMessage, res: http.ServerResponse): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(': connected\n\n');

  let backlog = false;
  const send = () => {
    if (res.writableEnded || res.destroyed || backlog) return;
    try {
      // 客户端读得慢时丢弃中间帧，避免每个 tick 都往 socket 缓冲里堆数据。
      backlog = !res.write(`data: ${app.snapshotFrame()}\n\n`);
    } catch {
      app.off('tick', send);
      try {
        res.destroy();
      } catch {
        /* already closed */
      }
    }
  };
  const onClose = () => {
    app.off('tick', send);
  };
  res.on('drain', () => {
    backlog = false;
  });
  res.on('error', onClose);
  send();
  app.on('tick', send);
  req.on('close', onClose);
  res.on('close', onClose);
}

function serveStatic(webDist: string | null, pathname: string, res: http.ServerResponse): void {
  if (!webDist) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(
      '<!doctype html><meta charset="utf-8"><title>TunnelDesk</title><body style="font-family:Segoe UI;background:#0b0f14;color:#e8eef6;display:grid;place-items:center;height:100vh;margin:0"><div><h1>TunnelDesk 控制台未构建</h1><p>请先运行 <code>npm run build:web</code>。</p></div></body>',
    );
    return;
  }

  let relative: string;
  try {
    relative = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  } catch {
    res.writeHead(400).end('Bad Request');
    return;
  }
  if (relative.includes('\0')) {
    res.writeHead(400).end('Bad Request');
    return;
  }

  const root = path.resolve(webDist);
  const candidate = path.resolve(root, relative);
  // 必须比较「根目录 + 分隔符」，只做 startsWith(root) 会让 dist-evil 之类
  // 的同级目录也被当成静态资源。
  if (candidate !== root && !candidate.startsWith(root + path.sep)) {
    res.writeHead(403).end('Forbidden');
    return;
  }

  const pipeFile = (file: string): void => {
    const stream = fs.createReadStream(file);
    stream.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      }
      res.end('Failed to read static asset');
    });
    stream.pipe(res);
  };

  if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
    const ext = path.extname(candidate).toLowerCase();
    // theme-boot.js 是固定路径、非哈希资源；不能按 immutable 缓存一年。
    const noCache = ext === '.html' || relative === 'theme-boot.js';
    const headers: http.OutgoingHttpHeaders = {
      'Content-Type': MIME[ext] ?? 'application/octet-stream',
      'Cache-Control': noCache ? 'no-cache' : 'public, max-age=31536000, immutable',
    };
    res.writeHead(200, headers);
    pipeFile(candidate);
    return;
  }

  const index = path.join(root, 'index.html');
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
  pipeFile(index);
}

/** 取 Host 头里的主机部分；PAC 生成与本地来源校验共用。 */
function hostHeaderName(req: http.IncomingMessage): string {
  const hostHeader = (req.headers.host ?? '').toLowerCase();
  if (hostHeader.startsWith('[')) {
    const end = hostHeader.indexOf(']');
    return end >= 0 ? hostHeader.slice(0, end + 1) : hostHeader;
  }
  // 裸 IPv6（不规范但可能来自脚本）保留完整值，交给上层校验。
  if (hostHeader.split(':').length > 2) return hostHeader;
  return hostHeader.split(':')[0] ?? '';
}

function isLocalRequest(req: http.IncomingMessage): boolean {
  const hostname = hostHeaderName(req);
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]';
}

/** 连接本身是否来自回环地址；Host 头不能代表这一点。 */
function isLoopbackSocket(req: http.IncomingMessage): boolean {
  const address = (req.socket.remoteAddress ?? '').toLowerCase();
  return (
    address === '127.0.0.1' ||
    address.startsWith('127.') ||
    address === '::1' ||
    address === '::ffff:127.0.0.1' ||
    address.startsWith('::ffff:127.')
  );
}

function isTrustedOrigin(req: http.IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true; // non-browser clients (curl, scripts)
  try {
    const parsed = new URL(origin);
    return ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * `Host` / `Origin` 头可以被伪造：控制台被显式绑定到 `0.0.0.0` 时，局域网请求
 * 能带着 `Host: 127.0.0.1` 通过上面的校验。所有 API/PAC 与电源路由都额外要求
 * 连接本身来自回环地址。
 */
function assertLoopbackSocket(req: http.IncomingMessage): void {
  if (!isLoopbackSocket(req)) throw new AppError('仅允许本机访问', 403);
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new AppError('请求体过大', 413));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text) as Record<string, unknown>);
      } catch {
        reject(new AppError('请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value);
}
