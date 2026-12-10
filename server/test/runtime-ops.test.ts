import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FirewallManager,
  buildRuleRemovalScript,
  buildRuleScript,
  ruleNameFor,
} from '../src/firewall/manager.js';
import {
  describeMappingChanges,
  describeProxyChanges,
  mappingBelongsToActiveHost,
  mappingsForActiveHost,
} from '../src/app.js';
import { Logger } from '../src/util/logger.js';
import { APP_VERSION } from '../src/version.js';
import type { SshLink } from '../src/ssh/link.js';
import type { HostConfig, MappingConfig, ProxySettings } from '../src/types.js';

/** Decodes the -EncodedCommand payload so the fake link can branch on content. */
function decode(command: string): string {
  const encoded = command.split(' ').pop() ?? '';
  return Buffer.from(encoded, 'base64').toString('utf16le');
}

function ruleLine(
  name: string,
  direction: 'Inbound' | 'Outbound',
  port: number,
  enabled = true,
  remote = '127.0.0.1,::1',
): string {
  return `${name}|${direction}|${enabled ? 'True' : 'False'}|TCP|${port}|${remote}`;
}

/** Real PowerShell text when the TunnelDesk group exists but has no members. */
const NO_RULES_STDERR =
  "Get-NetFirewallRule : No MSFT_NetFirewallRule objects found with property 'Group' equal to 'TunnelDesk'.";

/** Same failure as it appears in a real remote stderr, including the stable error id. */
const NO_RULES_STDERR_WITH_ID =
  `${NO_RULES_STDERR}\n    + FullyQualifiedErrorId : CmdletizationQuery_NotFound_RuleGroup,Get-NetFirewallRule`;

/**
 * Fake B side: answers Get-NetFirewallRule with the given rules, and answers a
 * creation script with one marker per rule it asked for, minus `failNames`.
 * An empty group makes real PowerShell exit non-zero with ObjectNotFound; only
 * the list script that guards that error may receive an empty result.
 */
function makeLink(
  rules: string[] = [],
  failNames: string[] = [],
  applyStdout?: (names: string[]) => string,
) {
  const scripts: string[] = [];
  const link = {
    isOnline: () => true,
    exec: async (command: string) => {
      const script = decode(command);
      scripts.push(script);
      if (script.includes('Get-NetFirewallRule')) {
        if (rules.length === 0 && !script.includes('CmdletizationQuery_NotFound')) {
          return { code: 1, stdout: '', stderr: NO_RULES_STDERR };
        }
        return { code: 0, stdout: rules.join('\r\n'), stderr: '' };
      }
      if (script.includes('New-NetFirewallRule')) {
        const names = [...script.matchAll(/Write-Output 'OK\|([^']+)'/g)].map((match) => match[1] ?? '');
        if (applyStdout) return { code: 0, stdout: applyStdout(names), stderr: '' };
        const stdout = names
          .map((name) => (failNames.includes(name) ? `ERR|${name}|Access is denied` : `OK|${name}`))
          .join('\r\n');
        return { code: 0, stdout, stderr: '' };
      }
      return { code: 0, stdout: 'CLEANED', stderr: '' };
    },
  } as unknown as SshLink;
  return { link, scripts };
}

function makeMapping(overrides: Partial<MappingConfig> = {}): MappingConfig {
  return {
    id: 'map_test',
    name: 'test',
    hostId: 'host_1',
    bindAddress: '127.0.0.1',
    localPort: 13389,
    targetHost: '127.0.0.1',
    targetPort: 3389,
    enabled: true,
    autoStart: true,
    syncFirewall: true,
    allowLanAccess: false,
    group: '',
    createdAt: '2026-11-11T00:00:00.000Z',
    updatedAt: '2026-11-11T00:00:00.000Z',
    ...overrides,
  };
}

describe('buildRuleScript', () => {
  it('emits one program for many rules with per-rule outcome markers', () => {
    const script = buildRuleScript([
      { mappingId: 'map_a', port: 3389 },
      { mappingId: 'map_b', port: 5432 },
    ]);
    expect(script.match(/New-NetFirewallRule/g)).toHaveLength(4);
    expect(script).toContain("Write-Output 'OK|TunnelDesk-map_a'");
    expect(script).toContain("Write-Output ('ERR|TunnelDesk-map_b|'");
    expect(script).toContain('-LocalPort 5432');
    expect(script).toContain("-RemoteAddress '127.0.0.1','::1'");
    expect(script).toContain("$ErrorActionPreference = 'Continue'");
  });

  it('uses Any only when LAN access is explicitly opted in', () => {
    expect(buildRuleScript([{ mappingId: 'map_lan', port: 3389, allowLan: true }])).toContain(
      '-RemoteAddress Any',
    );
    expect(buildRuleScript([{ mappingId: 'map_local', port: 3389 }])).toContain(
      "-RemoteAddress '127.0.0.1','::1'",
    );
  });

  it('isolates each rule in its own try/catch so one failure cannot hide the rest', () => {
    const script = buildRuleScript([
      { mappingId: 'map_a', port: 3389 },
      { mappingId: 'map_b', port: 5432 },
    ]);
    expect(script.match(/try \{/g)).toHaveLength(2);
    expect(script.match(/catch \{/g)).toHaveLength(2);
  });

  it('escapes a single quote in the rule name instead of breaking the whole batch', () => {
    const script = buildRuleScript([{ mappingId: "map'_x", port: 1 }]);
    expect(script).toContain("'TunnelDesk-map''_x'");
    expect(script).not.toContain("'TunnelDesk-map'_x'");
  });
});

describe('buildRuleRemovalScript', () => {
  it('only ever targets TunnelDesk-prefixed display names', () => {
    expect(buildRuleRemovalScript(['map_a'])).toBe(
      `Remove-NetFirewallRule -DisplayName '${ruleNameFor('map_a')}' -ErrorAction SilentlyContinue`,
    );
    const two = buildRuleRemovalScript(['map_a', 'map_b']);
    expect(two).toContain(ruleNameFor('map_a'));
    expect(two).toContain(ruleNameFor('map_b'));
    expect(two).not.toContain('Allow-RDP');
  });
});

describe('FirewallManager.sync batching', () => {
  it('pushes the group filter into Get-NetFirewallRule', async () => {
    const { link, scripts } = makeLink();
    const manager = new FirewallManager(link, new Logger({ mirrorToConsole: false }));
    await manager.sync([]);
    const list = scripts.find((script) => script.includes('Get-NetFirewallRule')) ?? '';
    expect(list).toContain("-Group 'TunnelDesk'");
    expect(list).not.toContain('Where-Object');
  });

  it('creates N missing rules with a single PowerShell program', async () => {
    const { link, scripts } = makeLink();
    const manager = new FirewallManager(link, new Logger({ mirrorToConsole: false }));
    const result = await manager.sync([
      { mappingId: 'map_a', port: 3389, targetHost: '127.0.0.1', sync: true },
      { mappingId: 'map_b', port: 5432, targetHost: '127.0.0.1', sync: true },
      { mappingId: 'map_c', port: 1433, targetHost: '127.0.0.1', sync: true },
    ]);
    expect(result.added).toBe(3);
    expect(scripts.filter((script) => script.includes('New-NetFirewallRule'))).toHaveLength(1);
    expect(manager.lastError).toBeNull();
  });

  it('counts only the rules that actually succeeded and records the failure', async () => {
    const { link } = makeLink([], [ruleNameFor('map_b')]);
    const manager = new FirewallManager(link, new Logger({ mirrorToConsole: false }));
    const result = await manager.sync([
      { mappingId: 'map_a', port: 3389, targetHost: '127.0.0.1', sync: true },
      { mappingId: 'map_b', port: 5432, targetHost: '127.0.0.1', sync: true },
    ]);
    expect(result.added).toBe(1);
    expect(manager.lastError).toContain('map_b');
    expect(manager.lastError).toContain('denied');
    expect(manager.privilege).not.toBe('elevated');
  });

  it('keeps one bounded line when many PowerShell errors come back', async () => {
    const longError = `Access is denied ${'x'.repeat(400)}`;
    const { link } = makeLink([], [], (names) =>
      names.map((name) => `ERR|${name}|${longError}`).join('\r\n'),
    );
    const manager = new FirewallManager(link, new Logger({ mirrorToConsole: false }));
    await manager.sync([
      { mappingId: 'map_a', port: 3389, targetHost: '127.0.0.1', sync: true },
      { mappingId: 'map_b', port: 5432, targetHost: '127.0.0.1', sync: true },
    ]);

    expect(manager.lastError).toContain('Access is denied');
    expect(manager.lastError).toContain('另有 1 条失败');
    expect(manager.lastError).not.toContain('\n');
    expect(manager.lastError?.length ?? 0).toBeLessThanOrEqual(300);
  });

  it('detects a denied rule even when it is not the first failure', async () => {
    const { link } = makeLink([], [], (names) =>
      names
        .map((name, index) => `ERR|${name}|${index === 0 ? 'The service cannot be started' : 'Access is denied'}`)
        .join('\r\n'),
    );
    const manager = new FirewallManager(link, new Logger({ mirrorToConsole: false }));
    await manager.sync([
      { mappingId: 'map_a', port: 3389, targetHost: '127.0.0.1', sync: true },
      { mappingId: 'map_b', port: 5432, targetHost: '127.0.0.1', sync: true },
    ]);

    expect(manager.privilege).toBe('denied');
    // The displayed error stays the first one, bounded to one line.
    expect(manager.lastError).toContain('The service cannot be started');
    expect(manager.lastError).toContain('另有 1 条失败');
  });

  it('does not recreate rules that are already current', async () => {
    const { link, scripts } = makeLink([
      ruleLine(ruleNameFor('map_a'), 'Inbound', 3389),
      ruleLine(ruleNameFor('map_a'), 'Outbound', 3389),
    ]);
    const manager = new FirewallManager(link, new Logger({ mirrorToConsole: false }));
    const result = await manager.sync([
      { mappingId: 'map_a', port: 3389, targetHost: '127.0.0.1', sync: true },
    ]);
    expect(result).toEqual({ added: 0, removed: 0 });
    expect(scripts.some((script) => script.includes('New-NetFirewallRule'))).toBe(false);
  });

  it('logs one aggregate success line instead of one per rule', async () => {
    const { link } = makeLink();
    const logger = new Logger({ mirrorToConsole: false });
    const manager = new FirewallManager(link, logger);
    await manager.sync([
      { mappingId: 'map_a', port: 3389, targetHost: '127.0.0.1', sync: true },
      { mappingId: 'map_b', port: 5432, targetHost: '127.0.0.1', sync: true },
    ]);
    const firewallLines = logger.list().filter((entry) => entry.scope === 'firewall');
    expect(firewallLines).toHaveLength(1);
    expect(firewallLines[0]?.message).toContain('已放行 2 条');
  });

  it('treats a silent batch response as a failure instead of "nothing to do"', async () => {
    const { link } = makeLink([], [], () => '');
    const manager = new FirewallManager(link, new Logger({ mirrorToConsole: false }));
    const result = await manager.sync([
      { mappingId: 'map_a', port: 3389, targetHost: '127.0.0.1', sync: true },
    ]);
    expect(result.added).toBe(0);
    expect(manager.lastError).toContain('未返回规则执行结果');
  });
});

describe('FirewallManager empty rule group', () => {
  it('treats a missing TunnelDesk group as empty instead of a reconciliation error', async () => {
    const { link, scripts } = makeLink([]);
    const logger = new Logger({ mirrorToConsole: false });
    const manager = new FirewallManager(link, logger);

    // Remote-only mappings produce an empty desired set - exactly what the
    // "立即对账" button sends when no B-side rule was ever created.
    const result = await manager.sync([]);

    expect(result).toEqual({ added: 0, removed: 0 });
    expect(manager.lastError).toBeNull();
    expect(manager.rules).toEqual([]);
    expect(logger.list().filter((entry) => entry.scope === 'firewall')).toHaveLength(0);
    const listScript = scripts.find((script) => script.includes('Get-NetFirewallRule')) ?? '';
    expect(listScript).toContain('CmdletizationQuery_NotFound');
  });

  it('surfaces a genuine list failure once in the log, not once per list call', async () => {
    const link = {
      isOnline: () => true,
      exec: async () => ({ code: 1, stdout: '', stderr: 'Get-NetFirewallRule : The RPC server is unavailable.' }),
    } as unknown as SshLink;
    const logger = new Logger({ mirrorToConsole: false });
    const manager = new FirewallManager(link, logger);
    await manager.sync([]);

    expect(manager.lastError).toContain('RPC server is unavailable');
    const warnings = logger.list().filter((entry) => entry.scope === 'firewall' && entry.level === 'warn');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toContain('RPC server is unavailable');
  });

  it('falls back to an empty list when PowerShell still reports the empty group as ObjectNotFound', async () => {
    const link = {
      isOnline: () => true,
      exec: async () => ({ code: 1, stdout: '', stderr: NO_RULES_STDERR_WITH_ID }),
    } as unknown as SshLink;
    const manager = new FirewallManager(link, new Logger({ mirrorToConsole: false }));

    expect(await manager.list()).toEqual([]);
    expect(manager.lastError).toBeNull();
  });
});

describe('Logger file sink', () => {
  const created: string[] = [];
  afterEach(() => {
    for (const dir of created.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  function tempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunneldesk-log-'));
    created.push(dir);
    return dir;
  }

  async function settle(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 80));
  }

  it('stays memory-only when no directory is configured', () => {
    const logger = new Logger({ mirrorToConsole: false });
    logger.info('test', 'hello');
    expect(logger.directory()).toBeNull();
    expect(logger.list()).toHaveLength(1);
  });

  it('appends redacted lines to a daily file', async () => {
    const dir = tempDir();
    const logger = new Logger({ fileDir: dir, mirrorToConsole: false });
    logger.info('test', 'connecting with password=super-secret');
    logger.error('test', 'boom');
    logger.close();
    await settle();

    expect(logger.directory()).toBe(dir);
    const files = fs.readdirSync(dir);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^tunneldesk-\d{4}-\d{2}-\d{2}\.log$/);
    const content = fs.readFileSync(path.join(dir, files[0] as string), 'utf8');
    expect(content).toContain('INFO');
    expect(content).toContain('ERROR');
    expect(content).toContain('[redacted]');
    expect(content).not.toContain('super-secret');
  });

  it('prunes daily files beyond the retention window', async () => {
    const dir = tempDir();
    for (const day of ['2020-01-01', '2020-01-02', '2020-01-03']) {
      fs.writeFileSync(path.join(dir, `tunneldesk-${day}.log`), 'old\n');
    }
    const logger = new Logger({ fileDir: dir, fileRetentionDays: 2, mirrorToConsole: false });
    logger.info('test', 'rotate');
    logger.close();
    await settle();

    const names = fs.readdirSync(dir);
    expect(names).not.toContain('tunneldesk-2020-01-01.log');
    expect(names).toContain('tunneldesk-2020-01-02.log');
    expect(names).toContain('tunneldesk-2020-01-03.log');
  });
});

describe('version source of truth', () => {
  it('matches the repository root package.json', () => {
    const pkg = JSON.parse(
      fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    ) as { version: string };
    expect(APP_VERSION).toBe(pkg.version);
  });
});

describe('audit helpers', () => {
  it('describes mapping changes in the order a user made them', () => {
    const before = makeMapping();
    const after = makeMapping({ name: 'RDP', enabled: false, group: '远程桌面', localPort: 23389 });
    expect(describeMappingChanges(before, after)).toEqual([
      '名称「test」→「RDP」',
      '已停用监听',
      '本地监听 127.0.0.1:13389 → 127.0.0.1:23389',
      '分组「未分组」→「远程桌面」',
    ]);
  });

  it('reports no changes for an identical mapping', () => {
    expect(describeMappingChanges(makeMapping(), makeMapping())).toEqual([]);
  });

  it('describes proxy changes', () => {
    const base: ProxySettings = {
      enabled: false,
      bindAddress: '127.0.0.1',
      port: 8888,
      allowLan: false,
      logLimit: 200,
      routingMode: 'all',
      whitelist: [],
    };
    expect(describeProxyChanges(base, { ...base, enabled: true, port: 8899 })).toEqual([
      '已启用',
      '端口 8888 → 8899',
    ]);
  });
});

describe('active-host mapping isolation', () => {
  it('keeps legacy mappings but filters mappings owned by other hosts', () => {
    const mappings = [
      makeMapping({ id: 'map_a', hostId: 'host_a' }),
      makeMapping({ id: 'map_b', hostId: 'host_b' }),
      makeMapping({ id: 'map_legacy', hostId: '' }),
    ];
    expect(mappingsForActiveHost({ activeHostId: 'host_a', mappings }).map((item) => item.id)).toEqual([
      'map_a',
      'map_legacy',
    ]);
    expect(mappingBelongsToActiveHost({ hostId: 'host_b' }, 'host_a')).toBe(false);
  });

  it('hides other-host mappings from the snapshot and rejects probing them', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunneldesk-data-'));
    process.env.TUNNELDESK_DATA_DIR = dataDir;
    const { App } = await import('../src/app.js');
    const app = new App();
    await app.store.update((draft) => {
      draft.hosts = [
        { id: 'host_a', name: 'A', host: '10.0.0.1', port: 22, username: 'u' } as HostConfig,
        { id: 'host_b', name: 'B', host: '10.0.0.2', port: 22, username: 'u' } as HostConfig,
      ];
      draft.activeHostId = 'host_a';
      draft.mappings = [
        makeMapping({ id: 'map_a', hostId: 'host_a' }),
        makeMapping({ id: 'map_b', hostId: 'host_b' }),
      ];
    });

    expect(app.snapshot().mappings.map((mapping) => mapping.id)).toEqual(['map_a']);
    await expect(app.testMapping('map_b')).rejects.toMatchObject({ status: 409 });

    await app.shutdown();
    delete process.env.TUNNELDESK_DATA_DIR;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('only reconciles firewall rules for the active host', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunneldesk-data-'));
    process.env.TUNNELDESK_DATA_DIR = dataDir;
    const { App } = await import('../src/app.js');
    const app = new App();
    await app.store.update((draft) => {
      draft.hosts = [
        { id: 'host_a', name: 'A', host: '10.0.0.1', port: 22, username: 'u' } as HostConfig,
        { id: 'host_b', name: 'B', host: '10.0.0.2', port: 22, username: 'u' } as HostConfig,
      ];
      draft.activeHostId = 'host_a';
      draft.mappings = [
        makeMapping({ id: 'map_a', hostId: 'host_a' }),
        makeMapping({ id: 'map_b', hostId: 'host_b' }),
      ];
    });
    vi.spyOn(app.link, 'isOnline').mockReturnValue(true);
    const sync = vi.spyOn(app.firewall, 'sync').mockResolvedValue({ added: 0, removed: 0 });

    await app.syncFirewall();
    expect(sync).toHaveBeenCalledTimes(1);
    const desired = sync.mock.calls[0]?.[0] as Array<{ mappingId: string }>;
    expect(desired.map((item) => item.mappingId)).toEqual(['map_a']);

    await app.shutdown();
    delete process.env.TUNNELDESK_DATA_DIR;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
});

describe('App.updateProxy failure handling', () => {
  it('rolls back the saved settings when the new port cannot bind', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunneldesk-data-'));
    process.env.TUNNELDESK_DATA_DIR = dataDir;
    const blocker = net.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', () => resolve()));
    const address = blocker.address();
    const occupiedPort = typeof address === 'object' && address ? address.port : 0;
    const { App } = await import('../src/app.js');
    const app = new App();

    try {
      await expect(
        app.updateProxy({ enabled: true, port: occupiedPort }),
      ).rejects.toMatchObject({ status: 502, message: expect.stringContaining('代理设置应用失败') });
      expect(app.store.get().proxy.port).toBe(8888);
      expect(app.store.get().proxy.enabled).toBe(false);
    } finally {
      await app.shutdown();
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
      delete process.env.TUNNELDESK_DATA_DIR;
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('App.removeHost firewall cleanup', () => {
  it('cleans the rules of a non-active host instead of leaking them', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunneldesk-data-'));
    process.env.TUNNELDESK_DATA_DIR = dataDir;
    const { App } = await import('../src/app.js');
    const app = new App();

    const hostA = { id: 'host_a', name: 'A', host: '10.0.0.1', port: 22, username: 'u' } as HostConfig;
    const hostB = { id: 'host_b', name: 'B', host: '10.0.0.2', port: 22, username: 'u' } as HostConfig;
    await app.store.update((draft) => {
      draft.hosts = [hostA, hostB];
      draft.activeHostId = 'host_a';
      draft.mappings = [
        makeMapping({ id: 'map_b1', hostId: 'host_b', enabled: false, localPort: 45001 }),
        makeMapping({ id: 'map_b2', hostId: 'host_b', enabled: false, localPort: 45002 }),
      ];
    });

    const purge = vi
      .spyOn(app as unknown as { purgeRules: (...args: unknown[]) => Promise<number> }, 'purgeRules')
      .mockResolvedValue(2);

    const result = await app.removeHost('host_b');
    expect(purge).toHaveBeenCalledWith(expect.objectContaining({ id: 'host_b' }), ['map_b1', 'map_b2'], false);
    expect(result).toEqual({ mappingsRemoved: 2, rulesCleaned: 2, cleanupNote: null });
    expect(app.store.get().hosts.map((host) => host.id)).toEqual(['host_a']);
    expect(app.store.get().mappings).toHaveLength(0);

    await app.shutdown();
    delete process.env.TUNNELDESK_DATA_DIR;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('keeps the host removal even when rule cleanup fails, and reports it', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunneldesk-data-'));
    process.env.TUNNELDESK_DATA_DIR = dataDir;
    const { App } = await import('../src/app.js');
    const app = new App();

    await app.store.update((draft) => {
      draft.hosts = [{ id: 'host_a', name: 'A', host: '10.0.0.1', port: 22, username: 'u' } as HostConfig];
      draft.activeHostId = 'host_a';
      draft.mappings = [makeMapping({ id: 'map_a1', hostId: 'host_a', enabled: false, localPort: 45003 })];
    });

    vi.spyOn(
      app as unknown as { purgeRules: (...args: unknown[]) => Promise<number> },
      'purgeRules',
    ).mockRejectedValue(new Error('SSH 连接超时'));

    const result = await app.removeHost('host_a');
    expect(result.mappingsRemoved).toBe(1);
    expect(result.rulesCleaned).toBe(0);
    expect(result.cleanupNote).toContain('SSH 连接超时');
    expect(app.store.get().hosts).toHaveLength(0);

    await app.shutdown();
    delete process.env.TUNNELDESK_DATA_DIR;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
});

describe('App startup policy', () => {
  async function freePort(): Promise<number> {
    const probe = net.createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', () => resolve()));
    const address = probe.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    return port;
  }

  it('suppresses generated listeners when the boot policy is off and starts them on demand', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunneldesk-data-'));
    process.env.TUNNELDESK_DATA_DIR = dataDir;
    const { App } = await import('../src/app.js');
    const app = new App();
    const localPort = await freePort();

    try {
      await app.store.update((draft) => {
        draft.hosts = [
          { id: 'host_a', name: 'A', host: '10.0.0.1', port: 22, username: 'u' } as HostConfig,
        ];
        draft.activeHostId = 'host_a';
        draft.settings.startMappingsOnBoot = false;
        draft.mappings = [makeMapping({ id: 'map_boot', hostId: 'host_a', localPort })];
      });

      const policy = app as unknown as {
        applyBootPolicy: (config: unknown) => void;
        syncForward: () => Promise<void>;
      };
      policy.applyBootPolicy(app.store.get());
      await policy.syncForward();

      const suppressed = app.snapshot().mappings[0];
      expect(suppressed?.runtime.listening).toBe(false);
      expect(suppressed?.runtime.suppressed).toBe(true);
      // 配置里的启用状态不变，界面仍按「已启用」展示。
      expect(suppressed?.enabled).toBe(true);

      const runtime = await app.startMapping('map_boot');
      expect(runtime.listening).toBe(true);
      expect(app.snapshot().mappings[0]?.runtime.suppressed).toBe(false);
    } finally {
      await app.shutdown();
      delete process.env.TUNNELDESK_DATA_DIR;
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('keeps a mapping without autoStart out of the boot round', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunneldesk-data-'));
    process.env.TUNNELDESK_DATA_DIR = dataDir;
    const { App } = await import('../src/app.js');
    const app = new App();
    const localPort = await freePort();

    try {
      await app.store.update((draft) => {
        draft.hosts = [
          { id: 'host_a', name: 'A', host: '10.0.0.1', port: 22, username: 'u' } as HostConfig,
        ];
        draft.activeHostId = 'host_a';
        draft.settings.startMappingsOnBoot = true;
        draft.mappings = [
          makeMapping({ id: 'map_pinned', hostId: 'host_a', localPort, autoStart: false }),
        ];
      });

      const policy = app as unknown as {
        applyBootPolicy: (config: unknown) => void;
        syncForward: () => Promise<void>;
      };
      policy.applyBootPolicy(app.store.get());
      await policy.syncForward();

      expect(app.snapshot().mappings[0]?.runtime.suppressed).toBe(true);

      // 仅仅保存一次编辑（enabled 没变）不能把被抑制的映射悄悄拉起来。
      await app.updateMapping('map_pinned', { name: '改个名字' });
      expect(app.snapshot().mappings[0]?.runtime.suppressed).toBe(true);
      expect(app.snapshot().mappings[0]?.runtime.listening).toBe(false);

      // 「停用 → 启用」等于手动启动，抑制标记随之清除。
      await app.updateMapping('map_pinned', { enabled: false });
      await app.updateMapping('map_pinned', { enabled: true });
      expect(app.snapshot().mappings[0]?.runtime.suppressed).toBe(false);
      expect(app.snapshot().mappings[0]?.runtime.listening).toBe(true);

      // 单条映射的开机开关可以随时改回来，并写入配置。
      await app.updateMapping('map_pinned', { autoStart: true });
      expect(app.store.get().mappings[0]?.autoStart).toBe(true);
    } finally {
      await app.shutdown();
      delete process.env.TUNNELDESK_DATA_DIR;
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('App.updateMapping audit trail', () => {
  it('logs a field-level diff captured before the store update', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunneldesk-data-'));
    process.env.TUNNELDESK_DATA_DIR = dataDir;
    const { App } = await import('../src/app.js');
    const app = new App();

    await app.store.update((draft) => {
      draft.hosts = [
        { id: 'host_a', name: 'A', host: '10.0.0.1', port: 22, username: 'u' } as HostConfig,
      ];
      draft.activeHostId = 'host_a';
      draft.mappings = [makeMapping({ id: 'map_x', hostId: 'host_a', enabled: false, localPort: 45010 })];
    });

    await app.updateMapping('map_x', { name: '数据库', group: '数据', targetPort: 1433 });
    const line = app.logger
      .list()
      .map((entry) => entry.message)
      .find((message) => message.includes('已更新映射'));
    expect(line).toBeDefined();
    expect(line).toContain('名称「test」→「数据库」');
    expect(line).toContain('B 侧目标 127.0.0.1:3389 → 127.0.0.1:1433');
    expect(line).toContain('分组「未分组」→「数据」');

    // A no-op save must not spam the log.
    const before = app.logger.list().length;
    await app.updateMapping('map_x', { name: '数据库' });
    expect(app.logger.list().length).toBe(before);

    await app.shutdown();
    delete process.env.TUNNELDESK_DATA_DIR;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
});

describe('App.saveBastion multi-monitor flag', () => {
  it('persists the RDP all-monitors flag and keeps it when other fields change', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunneldesk-data-'));
    process.env.TUNNELDESK_DATA_DIR = dataDir;
    const { App } = await import('../src/app.js');
    const app = new App();

    const created = await app.saveBastion({
      name: 'bastion-demo',
      resourceGroup: 'rg-demo',
      targetResourceId:
        '/subscriptions/example/resourceGroups/rg-demo/providers/Microsoft.Compute/virtualMachines/vm-demo',
      rdpUseAllMonitors: true,
    });
    expect(created.rdpUseAllMonitors).toBe(true);
    expect(app.store.get().bastion?.rdpUseAllMonitors).toBe(true);

    // A partial save (e.g. toggling auto-start) must not reset the flag.
    const updated = await app.saveBastion({ autoStartTunnel: false });
    expect(updated.rdpUseAllMonitors).toBe(true);
    expect(updated.autoStartTunnel).toBe(false);

    const disabled = await app.saveBastion({ rdpUseAllMonitors: false });
    expect(disabled.rdpUseAllMonitors).toBe(false);
    expect(app.store.get().bastion?.rdpUseAllMonitors).toBe(false);

    await app.shutdown();
    delete process.env.TUNNELDESK_DATA_DIR;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
});

describe('App trust and probe helpers', () => {
  const host: HostConfig = {
    id: 'host_a',
    name: 'A',
    connectionType: 'ssh',
    host: '10.0.0.1',
    port: 22,
    username: 'demo',
    keyPath: 'C:\\Users\\demo\\.ssh\\id_tunneldesk',
    keyComment: 'tunneldesk@host_a',
    hostKeyFingerprint: 'SHA256:old',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };

  it('trusts only the fingerprint observed by the live link', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunneldesk-data-'));
    process.env.TUNNELDESK_DATA_DIR = dataDir;
    const { App } = await import('../src/app.js');
    const app = new App();
    await app.store.update((draft) => {
      draft.hosts = [{ ...host }];
      draft.activeHostId = host.id;
    });

    vi.spyOn(app.link, 'info').mockReturnValue({
      state: 'error',
      hostId: host.id,
      endpoint: `${host.host}:${host.port}`,
      since: null,
      lastError: '指纹变更',
      reconnectAttempt: 0,
      fingerprint: 'SHA256:old',
      hostKeyMismatch: { expected: 'SHA256:old', actual: 'SHA256:new' },
    });
    const connect = vi.spyOn(app.link, 'connect').mockResolvedValue(undefined);

    const result = await app.trustHostFingerprint(host.id);
    expect(result.fingerprint).toBe('SHA256:new');
    expect(app.store.getHost(host.id)?.hostKeyFingerprint).toBe('SHA256:new');
    expect(connect).toHaveBeenCalled();

    await app.shutdown();
    delete process.env.TUNNELDESK_DATA_DIR;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('reports a probe success and closes the temporary channel', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunneldesk-data-'));
    process.env.TUNNELDESK_DATA_DIR = dataDir;
    const { App } = await import('../src/app.js');
    const app = new App();
    await app.store.update((draft) => {
      draft.hosts = [{ ...host }];
      draft.activeHostId = host.id;
      draft.mappings = [
        makeMapping({ id: 'map_probe', hostId: host.id, targetHost: '10.0.0.9', targetPort: 1433 }),
      ];
    });

    vi.spyOn(app.link, 'isOnline').mockReturnValue(true);
    const destroy = vi.fn();
    vi.spyOn(app.link, 'openStream').mockResolvedValue({ destroy } as never);

    const result = await app.testMapping('map_probe');
    expect(result.ok).toBe(true);
    expect(result.message).toContain('10.0.0.9:1433');
    expect(destroy).toHaveBeenCalled();

    await app.shutdown();
    delete process.env.TUNNELDESK_DATA_DIR;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('returns a readable probe failure instead of throwing', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunneldesk-data-'));
    process.env.TUNNELDESK_DATA_DIR = dataDir;
    const { App } = await import('../src/app.js');
    const app = new App();
    await app.store.update((draft) => {
      draft.hosts = [{ ...host }];
      draft.activeHostId = host.id;
      draft.mappings = [
        makeMapping({ id: 'map_probe', hostId: host.id, targetHost: '10.0.0.9', targetPort: 1433 }),
      ];
    });

    vi.spyOn(app.link, 'isOnline').mockReturnValue(true);
    vi.spyOn(app.link, 'openStream').mockRejectedValue(
      new Error('无法连接 10.0.0.9:1433（Connection refused）'),
    );

    const result = await app.testMapping('map_probe');
    expect(result.ok).toBe(false);
    expect(result.message).toContain('Connection refused');

    await app.shutdown();
    delete process.env.TUNNELDESK_DATA_DIR;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('never exposes the stored key passphrase cipher in the snapshot', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunneldesk-data-'));
    process.env.TUNNELDESK_DATA_DIR = dataDir;
    const { App } = await import('../src/app.js');
    const app = new App();
    await app.store.update((draft) => {
      draft.hosts = [{ ...host, keyPassphraseCipher: 'cipher-value' }];
      draft.activeHostId = host.id;
    });

    const snapshot = app.snapshot();
    expect(snapshot.host).not.toBeNull();
    expect(snapshot.host && 'keyPassphraseCipher' in snapshot.host).toBe(false);

    await app.shutdown();
    delete process.env.TUNNELDESK_DATA_DIR;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('masks paths and bastion identifiers in the diagnostics export', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunneldesk-data-'));
    process.env.TUNNELDESK_DATA_DIR = dataDir;
    const { App } = await import('../src/app.js');
    const app = new App();
    await app.store.update((draft) => {
      draft.hosts = [{ ...host }];
      draft.activeHostId = host.id;
      draft.bastion = {
        name: 'secret-bastion',
        resourceGroup: 'secret-rg',
        targetResourceId: '/subscriptions/secret/resourceGroups/secret/virtualMachines/vm',
        rdpUsername: 'secret-user',
        rdpPasswordCipher: null,
        autoStartTunnel: true,
        rdpUseAllMonitors: false,
        updatedAt: '2026-01-01T00:00:00.000Z',
      };
    });
    app.logger.info('test', `配置目录 ${app.dataDir()}，Bastion secret-bastion`);

    const artifact = app.diagnosticsArtifact();
    expect(artifact.filename).toMatch(/^tunneldesk-diagnostics-.*\.json$/);
    const parsed = JSON.parse(artifact.body) as {
      snapshot: {
        dataDir: string;
        host: { keyPath: string };
        hosts: Array<{ keyPath: string }>;
        bastion: { profile: { name: string } };
        logs: Array<{ message: string }>;
      };
    };
    expect(parsed.snapshot.dataDir).toBe('***');
    expect(parsed.snapshot.host.keyPath).toBe('***');
    // 多主机列表里的密钥路径同样不能在诊断包里出现。
    expect(parsed.snapshot.hosts).toHaveLength(1);
    expect(parsed.snapshot.hosts[0]?.keyPath).toBe('***');
    expect(artifact.body).not.toContain(host.keyPath);
    expect(parsed.snapshot.bastion.profile.name).toBe('***');

    const messages = parsed.snapshot.logs.map((entry) => entry.message).join('\n');
    expect(messages).not.toContain(app.dataDir());
    expect(messages).not.toContain('secret-bastion');
    expect(messages).toContain('***');

    await app.shutdown();
    delete process.env.TUNNELDESK_DATA_DIR;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
});

describe('App.snapshotFrame', () => {
  it('reuses the serialized body for clients arriving in the same window', async () => {
    const { App } = await import('../src/app.js');
    const app = new App();
    const first = app.snapshotFrame();
    const second = app.snapshotFrame();
    expect(second).toBe(first);
    expect(JSON.parse(first).version).toBe(APP_VERSION);
  });
});
