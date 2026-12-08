import { describe, expect, it } from 'vitest';
import {
  buildInstanceViewArgs,
  buildPowerArgs,
  describePowerError,
  isVmStopped,
  parsePowerState,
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

describe('isVmStopped', () => {
  it.each(['stopped', 'deallocated', 'stopping'] as const)('treats %s as stopped', (phase) => {
    expect(isVmStopped(phase)).toBe(true);
  });

  it.each(['running', 'starting', 'unknown'] as const)('treats %s as not stopped', (phase) => {
    expect(isVmStopped(phase)).toBe(false);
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
