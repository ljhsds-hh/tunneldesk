import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { App } from '../src/app.js';
import type { BastionProfile, VmPowerPhase } from '../src/types.js';
import { Logger } from '../src/util/logger.js';
import type { CommandResult } from '../src/util/process.js';
import {
  AZ_NOT_FOUND_MESSAGE,
  VmPowerController,
  buildInstanceViewArgs,
  buildPowerArgs,
  createAzRunner,
  describePowerError,
  isVmStoppedOrStopping,
  parsePowerState,
  resolveGuardDecision,
} from '../src/bastion/vm.js';

const ID =
  '/subscriptions/example-subscription/resourceGroups/rg-demo/providers/Microsoft.Compute/virtualMachines/vm-demo';
const PROFILE = { name: 'bastion-demo', resourceGroup: 'rg-demo', targetResourceId: ID };

describe('vm power az arguments', () => {
  it('builds the instance view argument array', () => {
    expect(buildInstanceViewArgs(ID)).toEqual([
      'vm',
      'get-instance-view',
      '--ids',
      ID,
      '--query',
      'instanceView.statuses[].code',
      '--output',
      'json',
    ]);
  });

  it('builds the start argument array', () => {
    expect(buildPowerArgs('start', ID)).toEqual(['vm', 'start', '--ids', ID]);
  });

  it('builds the deallocate argument array', () => {
    expect(buildPowerArgs('deallocate', ID)).toEqual(['vm', 'deallocate', '--ids', ID]);
  });

  it('passes the resource id as a single argument instead of a shell string', () => {
    for (const args of [buildInstanceViewArgs(ID), buildPowerArgs('start', ID)]) {
      expect(args.filter((arg) => arg === ID)).toHaveLength(1);
      expect(args.join(' ')).not.toContain('&&');
    }
  });
});

describe('parsePowerState', () => {
  it('reads the power state out of the instance view status codes', () => {
    expect(parsePowerState('["ProvisioningState/succeeded","PowerState/running"]')).toBe('running');
  });

  it.each([
    ['PowerState/starting', 'starting'],
    ['PowerState/running', 'running'],
    ['PowerState/stopping', 'stopping'],
    ['PowerState/stopped', 'stopped'],
    ['PowerState/deallocated', 'deallocated'],
  ])('maps %s to %s', (code, expected) => {
    expect(parsePowerState(JSON.stringify(['ProvisioningState/succeeded', code]))).toBe(expected);
  });

  it('falls back to scanning raw text when the output is not JSON', () => {
    expect(parsePowerState('PowerState/running\n')).toBe('running');
  });

  it('is case insensitive', () => {
    expect(parsePowerState('["powerstate/RUNNING"]')).toBe('running');
  });

  it('returns unknown for an unrecognised power state', () => {
    expect(parsePowerState('["PowerState/weird"]')).toBe('unknown');
  });

  it('returns unknown when no power state is present', () => {
    expect(parsePowerState('["ProvisioningState/succeeded"]')).toBe('unknown');
  });

  it('returns unknown for invalid or empty output', () => {
    expect(parsePowerState('not json at all')).toBe('unknown');
    expect(parsePowerState('')).toBe('unknown');
    expect(parsePowerState('{}')).toBe('unknown');
  });
});

describe('isVmStoppedOrStopping', () => {
  it.each(['stopped', 'deallocated', 'stopping'] as const)('treats %s as stopped', (phase) => {
    expect(isVmStoppedOrStopping(phase)).toBe(true);
  });

  it.each(['running', 'starting', 'unknown'] as const)('treats %s as not stopped', (phase) => {
    expect(isVmStoppedOrStopping(phase)).toBe(false);
  });
});

describe('resolveGuardDecision', () => {
  const NOW = Date.parse('2026-12-08T12:00:00.000Z');
  const TTL = 5 * 60_000;
  const fresh = (phase: VmPowerPhase) => ({ phase, checkedAt: '2026-12-08T11:58:00.000Z' });
  const stale = (phase: VmPowerPhase) => ({ phase, checkedAt: '2026-12-08T11:50:00.000Z' });

  it('verifies an unknown phase', () => {
    expect(resolveGuardDecision({ phase: 'unknown', checkedAt: null }, NOW, TTL)).toBe('verify');
  });

  it('blocks a fresh stopped phase without spending another read', () => {
    expect(resolveGuardDecision(fresh('deallocated'), NOW, TTL)).toBe('blocked');
    expect(resolveGuardDecision(fresh('stopped'), NOW, TTL)).toBe('blocked');
    expect(resolveGuardDecision(fresh('stopping'), NOW, TTL)).toBe('blocked');
  });

  it('re-verifies a stale stopped phase so an externally started VM is not blocked forever', () => {
    expect(resolveGuardDecision(stale('deallocated'), NOW, TTL)).toBe('verify');
    expect(resolveGuardDecision({ phase: 'deallocated', checkedAt: null }, NOW, TTL)).toBe('verify');
    expect(resolveGuardDecision({ phase: 'stopped', checkedAt: 'not-a-date' }, NOW, TTL)).toBe('verify');
  });

  it('lets running phases through without paying for an az call', () => {
    expect(resolveGuardDecision(fresh('running'), NOW, TTL)).toBe('running');
    expect(resolveGuardDecision(stale('running'), NOW, TTL)).toBe('running');
    expect(resolveGuardDecision(stale('starting'), NOW, TTL)).toBe('running');
  });
});

describe('describePowerError', () => {
  it('recognises the stable authorization error code', () => {
    const info = describePowerError(
      "ERROR: (AuthorizationFailed) The client 'demo@contoso.com' does not have authorization to perform action 'Microsoft.Compute/virtualMachines/start/action'.",
      PROFILE,
    );
    expect(info.authorizationFailed).toBe(true);
    expect(info.message).toContain('Microsoft.Compute/virtualMachines');
  });

  it('recognises the authorization code regardless of the surrounding language', () => {
    const info = describePowerError('错误: (AuthorizationFailed) 客户端没有权限执行该操作', PROFILE);
    expect(info.authorizationFailed).toBe(true);
  });

  it('reports a missing Azure CLI', () => {
    for (const text of [
      "'az' is not recognized as an internal or external command",
      "'az' 不是内部或外部命令",
      'az: command not found',
      'spawn az ENOENT',
    ]) {
      const info = describePowerError(text, PROFILE);
      expect(info.authorizationFailed).toBe(false);
      expect(info.message).toContain('Azure CLI');
    }
  });

  it('classifies the structural probe failure explicitly instead of by the fallback', () => {
    const info = describePowerError(AZ_NOT_FOUND_MESSAGE, PROFILE);
    expect(info).toEqual({ message: AZ_NOT_FOUND_MESSAGE, authorizationFailed: false });
  });

  it('masks secrets regardless of letter case', () => {
    const info = describePowerError(
      `ERROR: cannot reach ${ID.toUpperCase()} in RG-DEMO via BASTION-DEMO`,
      PROFILE,
    );
    expect(info.message).not.toContain(ID.toUpperCase());
    expect(info.message).not.toContain('RG-DEMO');
    expect(info.message).not.toContain('BASTION-DEMO');
    expect(info.message).toContain('***');
  });

  it('reports a missing login', () => {
    const info = describePowerError("Please run 'az login' to setup account.", PROFILE);
    expect(info.authorizationFailed).toBe(false);
    expect(info.message).toContain('az login');
  });

  it('keeps unknown errors on one bounded line', () => {
    const info = describePowerError(`first line\nsecond line\n${'x'.repeat(500)}`, PROFILE);
    expect(info.authorizationFailed).toBe(false);
    expect(info.message).not.toContain('\n');
    expect(info.message.length).toBeLessThanOrEqual(300);
  });

  it('masks the bastion secrets before classifying', () => {
    const info = describePowerError(`ERROR: cannot reach ${ID} in rg-demo via bastion-demo`, PROFILE);
    expect(info.message).not.toContain(ID);
    expect(info.message).not.toContain('rg-demo');
    expect(info.message).not.toContain('bastion-demo');
    expect(info.message).toContain('***');
  });

  it('masks secrets even when the failure is an authorization error', () => {
    const info = describePowerError(`(AuthorizationFailed) scope ${ID}`, PROFILE);
    expect(info.authorizationFailed).toBe(true);
    expect(info.message).not.toContain(ID);
  });

  it('falls back to a generic message for empty output', () => {
    expect(describePowerError('', PROFILE).message).toBe('VM 电源操作失败');
    expect(describePowerError('   ', null).message).toBe('VM 电源操作失败');
  });
});

describe('createAzRunner', () => {
  it('refuses to run az when the CLI cannot be located', async () => {
    const runner = createAzRunner(async () => false);
    await expect(runner(['vm', 'start', '--ids', ID], 1000)).rejects.toThrow(AZ_NOT_FOUND_MESSAGE);
  });

  it('surfaces the actionable message instead of the localised shell text', async () => {
    const controller = new VmPowerController({
      logger: new Logger({ mirrorToConsole: false }),
      profile: () => PROFILE as BastionProfile,
      beforeStop: async () => undefined,
      afterRunning: async () => undefined,
      runAz: createAzRunner(async () => false),
    });

    const snapshot = await controller.refresh();
    expect(snapshot.lastError).toBe(AZ_NOT_FOUND_MESSAGE);
    expect(snapshot.phase).toBe('unknown');
    expect(snapshot.authorizationFailed).toBe(false);
  });
});

function ok(stdout = ''): CommandResult {
  return { code: 0, stdout, stderr: '' };
}

function failed(stderr: string): CommandResult {
  return { code: 1, stdout: '', stderr };
}

function instanceView(phase: string): CommandResult {
  return ok(JSON.stringify(['ProvisioningState/succeeded', `PowerState/${phase}`]));
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

function harness(respond: (args: string[]) => CommandResult | Promise<CommandResult>, configured = true) {
  const calls: string[][] = [];
  const order: string[] = [];
  const controller = new VmPowerController({
    logger: new Logger({ mirrorToConsole: false }),
    profile: () => (configured ? (PROFILE as BastionProfile) : null),
    beforeStop: async () => {
      order.push('beforeStop');
    },
    afterRunning: async () => {
      order.push('afterRunning');
    },
    runAz: async (args) => {
      calls.push(args);
      order.push(args[1] ?? '');
      return respond(args);
    },
  });
  return { controller, calls, order };
}

function settle(controller: VmPowerController): Promise<void> {
  if (!controller.isBusy()) return Promise.resolve();
  return new Promise((resolve) => {
    const onChange = () => {
      if (controller.isBusy()) return;
      controller.off('change', onChange);
      resolve();
    };
    controller.on('change', onChange);
  });
}

describe('VmPowerController', () => {
  it('starts from an empty snapshot', () => {
    const { controller } = harness(() => ok());
    expect(controller.snapshot()).toEqual({
      phase: 'unknown',
      operation: null,
      draining: false,
      lastCompleted: null,
      checkedAt: null,
      lastError: null,
      authorizationFailed: false,
    });
  });

  it('requires a bastion profile', async () => {
    const { controller, calls } = harness(() => ok(), false);
    await expect(controller.start()).rejects.toThrow('尚未配置 Azure Bastion');
    await expect(controller.deallocate()).rejects.toThrow('尚未配置 Azure Bastion');
    await expect(controller.refresh()).rejects.toThrow('尚未配置 Azure Bastion');
    expect(calls).toHaveLength(0);
  });

  it('starts a deallocated VM and restores the tunnel', async () => {
    let phase = 'deallocated';
    const { controller, calls, order } = harness((args) => {
      if (args[1] === 'get-instance-view') return instanceView(phase);
      if (args[1] === 'start') {
        phase = 'running';
        return ok();
      }
      return ok();
    });

    const pending = controller.start();
    await settle(controller);
    await pending;

    expect(calls).toContainEqual(['vm', 'start', '--ids', ID]);
    expect(order).toContain('afterRunning');
    const snapshot = controller.snapshot();
    expect(snapshot.phase).toBe('running');
    expect(snapshot.operation).toBeNull();
    expect(snapshot.lastCompleted).toEqual({
      bootId: expect.any(String),
      seq: 1,
      action: 'start',
      executed: true,
      ok: true,
      authorizationFailed: false,
    });
    expect(snapshot.lastError).toBeNull();
    expect(snapshot.checkedAt).not.toBeNull();
  });

  it('does not claim an executed command when the VM was already running', async () => {
    const { controller, calls } = harness((args) =>
      args[1] === 'get-instance-view' ? instanceView('running') : ok(),
    );

    const pending = controller.start();
    await settle(controller);
    await pending;

    expect(calls.some((args) => args[1] === 'start')).toBe(false);
    expect(controller.snapshot().lastCompleted).toMatchObject({ action: 'start', executed: false, ok: true });
  });

  it('skips az vm start when the VM is already running', async () => {
    const { controller, calls, order } = harness((args) =>
      args[1] === 'get-instance-view' ? instanceView('running') : ok(),
    );

    const pending = controller.start();
    await settle(controller);
    await pending;

    expect(calls.some((args) => args[1] === 'start')).toBe(false);
    expect(order).toContain('afterRunning');
    expect(controller.snapshot().phase).toBe('running');
  });

  it('reports a start that does not end up running', async () => {
    const { controller, order } = harness((args) =>
      args[1] === 'get-instance-view' ? instanceView('starting') : ok(),
    );

    const pending = controller.start();
    await settle(controller);
    await pending;

    const snapshot = controller.snapshot();
    expect(snapshot.lastError).toContain('启动后 VM 状态为');
    expect(snapshot.operation).toBeNull();
    expect(snapshot.phase).toBe('starting');
    expect(order).not.toContain('afterRunning');
  });

  it('keeps the previous phase and flags an authorization failure', async () => {
    const { controller } = harness((args) => {
      if (args[1] === 'get-instance-view') return instanceView('deallocated');
      return failed("ERROR: (AuthorizationFailed) The client does not have authorization to perform action 'Microsoft.Compute/virtualMachines/start/action'.");
    });

    const pending = controller.start();
    await settle(controller);
    await pending;

    const snapshot = controller.snapshot();
    expect(snapshot.authorizationFailed).toBe(true);
    expect(snapshot.lastError).toContain('Microsoft.Compute/virtualMachines');
    expect(snapshot.phase).toBe('deallocated');
    expect(snapshot.operation).toBeNull();
  });

  it('stops the tunnels before deallocating the VM', async () => {
    let phase = 'running';
    const { controller, calls, order } = harness((args) => {
      if (args[1] === 'get-instance-view') return instanceView(phase);
      if (args[1] === 'deallocate') {
        phase = 'deallocated';
        return ok();
      }
      return ok();
    });

    const pending = controller.deallocate();
    await settle(controller);
    await pending;

    // 先只读状态，确认确实要关机后才打断现有连接。
    expect(order.indexOf('get-instance-view')).toBeLessThan(order.indexOf('beforeStop'));
    expect(order.indexOf('beforeStop')).toBeLessThan(order.indexOf('deallocate'));
    expect(calls).toContainEqual(['vm', 'deallocate', '--ids', ID]);
    expect(controller.snapshot().phase).toBe('deallocated');
    expect(controller.snapshot().operation).toBeNull();
    expect(controller.snapshot().lastCompleted).toMatchObject({
      action: 'deallocate',
      executed: true,
      ok: true,
    });
  });

  it('leaves the tunnels alone when the VM is already deallocated', async () => {
    const { controller, calls, order } = harness((args) =>
      args[1] === 'get-instance-view' ? instanceView('deallocated') : ok(),
    );

    const pending = controller.deallocate();
    await settle(controller);
    await pending;

    expect(order).not.toContain('beforeStop');
    expect(calls.some((args) => args[1] === 'deallocate')).toBe(false);
    expect(controller.snapshot().phase).toBe('deallocated');
    expect(controller.snapshot().lastCompleted).toMatchObject({ executed: false, ok: true });
  });

  it('increments the completion sequence for every operation', async () => {
    let phase = 'deallocated';
    const { controller } = harness((args) => {
      if (args[1] === 'get-instance-view') return instanceView(phase);
      if (args[1] === 'start') {
        phase = 'running';
        return ok();
      }
      return ok();
    });

    const started = controller.start();
    await settle(controller);
    await started;
    expect(controller.snapshot().lastCompleted?.seq).toBe(1);
    const bootId = controller.snapshot().lastCompleted?.bootId ?? '';
    expect(bootId).not.toBe('');

    const deallocated = controller.deallocate();
    await settle(controller);
    await deallocated;
    expect(controller.snapshot().lastCompleted).toMatchObject({ bootId, seq: 2, action: 'deallocate' });
  });

  it('restores the tunnels when deallocating fails while the VM is still running', async () => {
    const { controller, order } = harness((args) => {
      if (args[1] === 'get-instance-view') return instanceView('running');
      return failed('ERROR: (AuthorizationFailed) 客户端没有权限');
    });

    const pending = controller.deallocate();
    await settle(controller);
    await pending;

    expect(order).toContain('beforeStop');
    expect(order).toContain('afterRunning');
    expect(controller.snapshot().phase).toBe('running');
    expect(controller.snapshot().authorizationFailed).toBe(true);
    expect(controller.snapshot().lastCompleted).toMatchObject({
      action: 'deallocate',
      executed: false,
      ok: false,
      authorizationFailed: true,
    });
  });

  it('does not restore the tunnels when the VM was already stopped', async () => {
    const { controller, order } = harness((args) => {
      if (args[1] === 'get-instance-view') return instanceView('stopped');
      return failed('ERROR: (AuthorizationFailed) 客户端没有权限');
    });

    const pending = controller.deallocate();
    await settle(controller);
    await pending;

    expect(order).toContain('beforeStop');
    expect(order).not.toContain('afterRunning');
  });

  it('marks the state unknown when the power command times out', async () => {
    const { controller } = harness((args) => {
      if (args[1] === 'get-instance-view') return instanceView('deallocated');
      return Promise.reject(new Error('命令执行超时（600000ms）'));
    });

    const pending = controller.start();
    await settle(controller);
    await pending;

    const snapshot = controller.snapshot();
    // 本地超时不代表 ARM 侧停止执行：不能回滚成「已释放」误导使用者。
    expect(snapshot.phase).toBe('unknown');
    expect(snapshot.lastError).toContain('超时');
    expect(snapshot.lastCompleted).toMatchObject({ ok: false, executed: false });
  });

  it('returns null instead of an optimistic phase while an operation runs', async () => {
    const gate = deferred<CommandResult>();
    const { controller, calls } = harness((args) => {
      if (args[1] === 'get-instance-view') return instanceView('deallocated');
      if (args[1] === 'start') return gate.promise;
      return ok();
    });

    const pending = controller.start();
    const before = calls.length;
    expect(await controller.readPhase()).toBeNull();
    expect(calls).toHaveLength(before);

    gate.resolve(ok());
    await settle(controller);
    await pending;
  });

  it('discards a read that lands after an operation started', async () => {
    const gate = deferred<CommandResult>();
    let first = true;
    const { controller } = harness((args) => {
      if (args[1] === 'get-instance-view') {
        if (first) {
          first = false;
          return gate.promise;
        }
        return instanceView('deallocated');
      }
      return ok();
    });

    const reading = controller.readPhase();
    const started = controller.start();
    gate.resolve(instanceView('running'));
    expect(await reading).toBeNull();

    await settle(controller);
    await started;
    expect(controller.snapshot().phase).toBe('deallocated');
  });

  it('drops every power state and in-flight result on reset', async () => {
    const gate = deferred<CommandResult>();
    let first = true;
    const { controller } = harness((args) => {
      if (args[1] === 'get-instance-view' && first) {
        first = false;
        return gate.promise;
      }
      return instanceView('running');
    });

    const reading = controller.readPhase();
    controller.reset();
    gate.resolve(instanceView('running'));

    expect(await reading).toBeNull();
    expect(controller.snapshot()).toEqual({
      phase: 'unknown',
      operation: null,
      draining: false,
      lastCompleted: null,
      checkedAt: null,
      lastError: null,
      authorizationFailed: false,
    });
  });

  it('cancels an in-flight operation without recording a completion', async () => {
    const gate = deferred<CommandResult>();
    const { controller } = harness((args) => {
      if (args[1] === 'get-instance-view') return instanceView('deallocated');
      if (args[1] === 'start') return gate.promise;
      return ok();
    });

    const pending = controller.start();
    controller.cancel();

    expect(controller.snapshot().operation).toBeNull();
    expect(controller.snapshot().phase).toBe('unknown');

    gate.resolve(ok());
    await pending;
    expect(controller.snapshot().lastCompleted).toBeNull();
  });

  it('does not run the power command when the config changes while stopping the tunnels', async () => {
    const beforeStopGate = deferred<void>();
    const calls: string[][] = [];
    const controller = new VmPowerController({
      logger: new Logger({ mirrorToConsole: false }),
      profile: () => PROFILE as BastionProfile,
      beforeStop: () => beforeStopGate.promise,
      afterRunning: async () => undefined,
      runAz: async (args) => {
        calls.push(args);
        return args[1] === 'get-instance-view' ? instanceView('running') : ok();
      },
    });

    void controller.deallocate();
    await vi.waitFor(() => expect(calls.some((args) => args[1] === 'get-instance-view')).toBe(true));
    controller.reset();
    beforeStopGate.resolve();
    await settle(controller);

    // beforeStop 等待期间配置被重置：旧 VM 的电源命令绝不能再下发。
    expect(calls.some((args) => args[1] === 'deallocate')).toBe(false);
    expect(controller.snapshot().phase).toBe('unknown');
    expect(controller.snapshot().lastCompleted).toBeNull();
    expect(controller.isBusy()).toBe(false);
  });

  it('blocks a new operation until the abandoned az call finishes', async () => {
    const powerGate = deferred<CommandResult>();
    const { controller, calls } = harness((args) => {
      if (args[1] === 'get-instance-view') return instanceView('running');
      if (args[1] === 'deallocate') return powerGate.promise;
      return ok();
    });

    void controller.deallocate();
    await vi.waitFor(() => expect(calls.some((args) => args[1] === 'deallocate')).toBe(true));
    controller.reset();

    expect(controller.snapshot().operation).toBeNull();
    expect(controller.isBusy()).toBe(true);
    expect(await controller.readPhase()).toBeNull();
    await expect(controller.start()).rejects.toThrow('收尾');

    powerGate.resolve(ok());
    await settle(controller);
    expect(controller.isBusy()).toBe(false);
    expect(controller.snapshot().lastCompleted).toBeNull();
  });

  it('distinguishes a read timeout from a power command timeout', async () => {
    const { controller } = harness((args) => {
      if (args[1] === 'get-instance-view') return Promise.reject(new Error('命令执行超时（30000ms）'));
      return ok();
    });

    void controller.deallocate();
    await settle(controller);

    expect(controller.snapshot().lastError).toBe('读取电源状态超时，请稍后重试');
    expect(controller.snapshot().phase).toBe('unknown');
    expect(controller.snapshot().lastCompleted).toMatchObject({ ok: false, executed: false });
  });

  it('rejects a second power operation while one is running', async () => {
    const gate = deferred<CommandResult>();
    let phase = 'deallocated';
    const { controller, calls } = harness((args) => {
      if (args[1] === 'get-instance-view') return instanceView(phase);
      if (args[1] === 'start') return gate.promise;
      return ok();
    });

    const pending = controller.start();
    await expect(controller.start()).rejects.toThrow('已有电源操作正在进行');
    await expect(controller.deallocate()).rejects.toThrow('已有电源操作正在进行');

    const before = calls.length;
    const snapshot = await controller.refresh();
    expect(calls).toHaveLength(before);
    expect(snapshot.operation).toBe('start');

    phase = 'running';
    gate.resolve(ok());
    await settle(controller);
    await pending;
    expect(controller.snapshot().operation).toBeNull();
  });

  it('records a failed refresh without losing the last known phase', async () => {
    let broken = false;
    const { controller } = harness((args) => {
      if (broken) return failed("Please run 'az login' to setup account.");
      return args[1] === 'get-instance-view' ? instanceView('running') : ok();
    });

    await controller.refresh();
    expect(controller.snapshot().phase).toBe('running');

    broken = true;
    const snapshot = await controller.refresh();
    expect(snapshot.phase).toBe('running');
    expect(snapshot.lastError).toContain('az login');
    expect(snapshot.authorizationFailed).toBe(false);
  });

  it('keeps the power state when restoring the tunnel fails', async () => {
    let phase = 'deallocated';
    const calls: string[][] = [];
    const controller = new VmPowerController({
      logger: new Logger({ mirrorToConsole: false }),
      profile: () => PROFILE as BastionProfile,
      beforeStop: async () => undefined,
      afterRunning: async () => {
        throw new Error('等待本地端口 50022 就绪超时');
      },
      runAz: async (args) => {
        calls.push(args);
        if (args[1] === 'get-instance-view') return instanceView(phase);
        phase = 'running';
        return ok();
      },
    });

    const pending = controller.start();
    await settle(controller);
    await pending;

    const snapshot = controller.snapshot();
    expect(snapshot.phase).toBe('running');
    expect(snapshot.operation).toBeNull();
    expect(snapshot.lastError).toBeNull();
  });

  it('reports an unreadable state instead of a stale phase', async () => {
    let broken = false;
    const { controller } = harness((args) => {
      if (broken) return failed("Please run 'az login' to setup account.");
      return args[1] === 'get-instance-view' ? instanceView('deallocated') : ok();
    });

    expect(await controller.readPhase()).toBe('deallocated');
    broken = true;
    expect(await controller.readPhase()).toBeNull();
    expect(controller.snapshot().phase).toBe('deallocated');
    expect(controller.snapshot().lastError).toContain('az login');
  });

  it('keeps masking with the last known profile after the config is reset', async () => {
    let profile: BastionProfile | null = PROFILE as BastionProfile;
    const controller = new VmPowerController({
      logger: new Logger({ mirrorToConsole: false }),
      profile: () => profile,
      beforeStop: async () => undefined,
      afterRunning: async () => undefined,
      runAz: async (args) => {
        if (args[1] === 'get-instance-view') return instanceView('running');
        return failed(`ERROR: cannot reach ${ID}`);
      },
    });

    const pending = controller.deallocate();
    profile = null;
    await settle(controller);
    await pending;

    const snapshot = controller.snapshot();
    expect(snapshot.lastError).not.toContain(ID);
    expect(snapshot.lastError).toContain('***');
  });
});

const FULL_PROFILE: BastionProfile = {
  name: PROFILE.name,
  resourceGroup: PROFILE.resourceGroup,
  targetResourceId: ID,
  rdpUsername: '',
  rdpPasswordCipher: null,
  autoStartTunnel: true,
  rdpUseAllMonitors: false,
  updatedAt: '2026-12-08T00:00:00.000Z',
};

describe('App VM power wiring', () => {
  const dataDirs: string[] = [];

  afterEach(() => {
    delete process.env.TUNNELDESK_DATA_DIR;
    for (const dir of dataDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  async function createApp(withProfile = false): Promise<App> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunneldesk-vm-'));
    dataDirs.push(dir);
    process.env.TUNNELDESK_DATA_DIR = dir;
    const { App: AppCtor } = await import('../src/app.js');
    const app = new AppCtor();
    if (withProfile) {
      await app.store.update((draft) => {
        draft.bastion = FULL_PROFILE;
      });
    }
    return app;
  }

  function stubAz(app: App, respond: () => CommandResult | Promise<CommandResult>) {
    return vi
      .spyOn(
        app.vmPower as unknown as { runAz: (args: string[], timeoutMs: number) => Promise<CommandResult> },
        'runAz',
      )
      .mockImplementation(async () => respond());
  }

  it('rejects power requests without a bastion profile', async () => {
    const app = await createApp();
    await expect(app.refreshVmPower()).rejects.toMatchObject({ status: 409 });
    await expect(app.startVm()).rejects.toMatchObject({ status: 409 });
    await expect(app.deallocateVm()).rejects.toMatchObject({ status: 409 });
    await app.shutdown();
  });

  it('exposes an empty vm power state in the snapshot', async () => {
    const app = await createApp();
    expect(app.snapshot().bastion.vm).toEqual({
      phase: 'unknown',
      operation: null,
      draining: false,
      lastCompleted: null,
      checkedAt: null,
      lastError: null,
      authorizationFailed: false,
    });
    await app.shutdown();
  });

  it('reports a busy power operation as a conflict', async () => {
    const app = await createApp(true);
    vi.spyOn(app.vmPower, 'start').mockRejectedValue(new Error('已有电源操作正在进行'));
    await expect(app.startVm()).rejects.toMatchObject({
      status: 409,
      message: '已有电源操作正在进行',
    });
    await app.shutdown();
  });

  it('skips the automatic tunnel while the VM is stopped', async () => {
    const app = await createApp(true);
    const ensure = vi.spyOn(app.bastion, 'ensure').mockResolvedValue(undefined);
    stubAz(app, () => instanceView('deallocated'));

    await (app as unknown as { autoStartBastionTunnel: () => Promise<void> }).autoStartBastionTunnel();

    expect(ensure).not.toHaveBeenCalled();
    await app.shutdown();
  });

  it('keeps starting the tunnel when the power state cannot be read', async () => {
    const app = await createApp(true);
    const ensure = vi.spyOn(app.bastion, 'ensure').mockResolvedValue(undefined);
    stubAz(app, () => Promise.reject(new Error('spawn az ENOENT')));

    await (app as unknown as { autoStartBastionTunnel: () => Promise<void> }).autoStartBastionTunnel();

    expect(ensure).toHaveBeenCalledTimes(1);
    await app.shutdown();
  });

  it('blocks tunnel-dependent actions while the VM is stopped', async () => {
    const app = await createApp(true);
    stubAz(app, () => instanceView('deallocated'));

    await expect(app.openRdp()).rejects.toThrow('VM 当前已关机');
    await expect(app.startBastionTunnel()).rejects.toThrow('VM 当前已关机');
    await expect(app.killBastionPortOwner()).rejects.toThrow('VM 当前已关机');
    await expect(
      app.setupHost({ name: 'B', connectionType: 'azure-bastion', host: '', port: 22, username: 'u', password: 'p' }),
    ).rejects.toThrow('VM 当前已关机');
    await app.shutdown();
  });

  it('drops the power state when the bastion target changes', async () => {
    const app = await createApp(true);
    stubAz(app, () => instanceView('running'));
    await app.refreshVmPower();
    expect(app.snapshot().bastion.vm.phase).toBe('running');

    await app.saveBastion({
      targetResourceId:
        '/subscriptions/example-subscription/resourceGroups/rg-demo/providers/Microsoft.Compute/virtualMachines/vm-other',
    });

    expect(app.snapshot().bastion.vm).toEqual({
      phase: 'unknown',
      operation: null,
      draining: false,
      lastCompleted: null,
      checkedAt: null,
      lastError: null,
      authorizationFailed: false,
    });
    await app.shutdown();
  });

  it('drops the power state when the bastion config is reset', async () => {
    const app = await createApp(true);
    stubAz(app, () => instanceView('running'));
    await app.refreshVmPower();
    expect(app.snapshot().bastion.vm.phase).toBe('running');

    await app.resetBastion();

    expect(app.snapshot().bastion.vm.phase).toBe('unknown');
    expect(app.snapshot().bastion.vm.lastCompleted).toBeNull();
    await app.shutdown();
  });

  it('cancels an in-flight power operation on shutdown', async () => {
    const app = await createApp(true);
    stubAz(app, () => new Promise<CommandResult>(() => undefined));

    await app.startVm();
    expect(app.snapshot().bastion.vm.operation).toBe('start');

    await app.shutdown();
    expect(app.snapshot().bastion.vm.operation).toBeNull();
    expect(app.snapshot().bastion.vm.phase).toBe('unknown');
  });

  it('scrubs the vm power error in the diagnostics export', async () => {
    const app = await createApp(true);
    // 模拟未来某条路径绕过分类直接写入 lastError：诊断包仍必须打码。
    (app.vmPower as unknown as { lastError: string | null }).lastError = `raw failure for ${ID}`;

    const artifact = app.diagnosticsArtifact();

    expect(artifact.body).not.toContain(ID);
    expect(artifact.body).toContain('***');
    await app.shutdown();
  });

  it('starts the tunnel again once the power state becomes unreadable', async () => {
    const app = await createApp(true);
    const ensure = vi.spyOn(app.bastion, 'ensure').mockResolvedValue(undefined);
    let broken = false;
    stubAz(app, () => {
      if (broken) return Promise.reject(new Error('spawn az ENOENT'));
      return instanceView('deallocated');
    });
    const autoStart = (
      app as unknown as { autoStartBastionTunnel: () => Promise<void> }
    ).autoStartBastionTunnel.bind(app);

    await autoStart();
    expect(ensure).not.toHaveBeenCalled();

    broken = true;
    await autoStart();
    expect(ensure).toHaveBeenCalledTimes(1);
    await app.shutdown();
  });

  it('re-verifies a stale stopped phase instead of blocking forever', async () => {
    const app = await createApp(true);
    const ensure = vi.spyOn(app.bastion, 'ensure').mockResolvedValue(undefined);
    let running = false;
    stubAz(app, () => instanceView(running ? 'running' : 'deallocated'));

    await expect(app.startBastionTunnel()).rejects.toThrow('VM 当前已关机');
    expect(ensure).not.toHaveBeenCalled();

    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6 * 60_000);
    running = true;
    try {
      await app.startBastionTunnel();
    } finally {
      nowSpy.mockRestore();
    }
    expect(ensure).toHaveBeenCalledTimes(1);
    await app.shutdown();
  });

  it('blocks a fresh stopped phase without spending another az read', async () => {
    const app = await createApp(true);
    let calls = 0;
    vi.spyOn(
      app.vmPower as unknown as { runAz: (args: string[], timeoutMs: number) => Promise<CommandResult> },
      'runAz',
    ).mockImplementation(async () => {
      calls += 1;
      return instanceView('deallocated');
    });

    await expect(app.startBastionTunnel()).rejects.toThrow('VM 当前已关机');
    const afterFirst = calls;
    expect(afterFirst).toBeGreaterThan(0);

    await expect(app.startBastionTunnel()).rejects.toThrow('VM 当前已关机');
    expect(calls).toBe(afterFirst);
    await app.shutdown();
  });

  it('scrubs rdp session errors in the diagnostics export regardless of letter case', async () => {
    const app = await createApp(true);
    const base = app.snapshot();
    vi.spyOn(app, 'snapshot').mockReturnValue({
      ...base,
      bastion: {
        ...base.bastion,
        rdpSessions: [
          {
            id: 'session-1',
            localPort: 3390,
            pid: null,
            state: 'failed',
            startedAt: '2026-12-08T00:00:00.000Z',
            lastError: `tunnel lost for ${ID.toUpperCase()} via RG-DEMO and BASTION-DEMO`,
          },
        ],
      },
    });

    const artifact = app.diagnosticsArtifact();

    expect(artifact.body).not.toContain(ID.toUpperCase());
    expect(artifact.body).not.toContain('RG-DEMO');
    expect(artifact.body).not.toContain('BASTION-DEMO');
    expect(artifact.body).toContain('***');
    await app.shutdown();
  });
});

describe('BastionManager restart guard', () => {
  it('skips automatic reconnect while the VM is stopped', async () => {
    const { BastionManager } = await import('../src/bastion/manager.js');
    const manager = new BastionManager({
      logger: new Logger({ mirrorToConsole: false }),
      profile: () => FULL_PROFILE,
      dataDir: () => os.tmpdir(),
      readPowerPhase: async () => 'deallocated',
    });

    await (manager as unknown as { restartLoop: () => Promise<void> }).restartLoop();

    const tunnel = manager.snapshot().tunnel;
    expect(tunnel.phase).toBe('failed');
    expect(tunnel.lastError).toContain('已停机');
    expect(tunnel.lastError).toContain('已跳过自动重连');
    expect(tunnel.restartAttempt).toBe(0);
  });
});
