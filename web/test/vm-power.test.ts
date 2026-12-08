import { describe, expect, it } from 'vitest';
import type { VmPowerCompleted } from '../src/types';
import {
  ACCOUNT_MAX_LENGTH,
  buildSelfCheck,
  resolveVerification,
  validateAccount,
  type VerificationRecord,
} from '../src/vmPower';

const ID = '/subscriptions/example/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/vm-a';
const OTHER_ID = '/subscriptions/example/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/vm-b';

function completed(overrides: Partial<VmPowerCompleted> = {}): VmPowerCompleted {
  return { seq: 1, action: 'start', executed: true, ok: true, authorizationFailed: false, ...overrides };
}

describe('validateAccount', () => {
  it('accepts user principal names and object ids', () => {
    expect(validateAccount('demo@contoso.com')).toBeNull();
    expect(validateAccount('  demo@contoso.com  ')).toBeNull();
    expect(validateAccount('1f2e3d4c-5b6a-7988-9a0b-1c2d3e4f5a6b')).toBeNull();
  });

  it('accepts an empty value', () => {
    expect(validateAccount('')).toBeNull();
    expect(validateAccount('   ')).toBeNull();
  });

  it('rejects values that could break or hijack the command line', () => {
    for (const value of ['-bad', 'a b', 'a;b', 'a"b', "a'b", 'a&b', 'a|b', 'a>b', 'a\nb']) {
      expect(validateAccount(value)).not.toBeNull();
    }
  });

  it('rejects an overlong value', () => {
    expect(validateAccount('a'.repeat(ACCOUNT_MAX_LENGTH + 1))).toContain(String(ACCOUNT_MAX_LENGTH));
  });
});

describe('buildSelfCheck', () => {
  it('shows placeholders but copies the real resource id', () => {
    const steps = buildSelfCheck(ID, '');
    expect(steps[1].display).toContain('<VM 资源 ID>');
    expect(steps[1].display).toContain('<上一步输出的账号>');
    expect(steps[1].copy).toContain(ID);
    expect(steps[1].copy).toContain('<上一步输出的账号>');
  });

  it('uses the typed account in the copied command only', () => {
    const steps = buildSelfCheck(ID, 'demo@contoso.com');
    expect(steps[1].display).not.toContain('demo@contoso.com');
    expect(steps[1].copy).toContain('--assignee demo@contoso.com');
  });

  it('marks only the role lookup as needing an account', () => {
    const steps = buildSelfCheck(ID, '');
    expect(steps.map((step) => step.needsAccount)).toEqual([false, true, false]);
  });

  it('falls back to the placeholder when no profile is configured', () => {
    expect(buildSelfCheck(null, '')[2].copy).toContain('<VM 资源 ID>');
  });
});

describe('resolveVerification', () => {
  const record: VerificationRecord = { targetResourceId: ID, start: true, deallocate: false };

  it('ignores a completion it has already processed', () => {
    expect(resolveVerification(record, ID, completed({ seq: 4 }), 4)).toBeNull();
    expect(resolveVerification(record, ID, completed({ seq: 3 }), 4)).toBeNull();
    expect(resolveVerification(record, ID, null, 0)).toBeNull();
  });

  it('marks a successful executed operation as verified', () => {
    const next = resolveVerification(record, ID, completed({ seq: 5, action: 'deallocate' }), 4);
    expect(next?.record).toEqual({ targetResourceId: ID, start: true, deallocate: true });
    expect(next?.processedSeq).toBe(5);
  });

  it('does not verify a skipped operation', () => {
    const next = resolveVerification(record, ID, completed({ seq: 5, action: 'deallocate', executed: false }), 4);
    expect(next?.record.deallocate).toBe(false);
  });

  it('does not verify a failed operation', () => {
    const next = resolveVerification(record, ID, completed({ seq: 5, action: 'deallocate', ok: false }), 4);
    expect(next?.record.deallocate).toBe(false);
  });

  it('clears the flag when the operation failed on authorization', () => {
    const next = resolveVerification(
      record,
      ID,
      completed({ seq: 6, action: 'start', ok: false, authorizationFailed: true }),
      5,
    );
    expect(next?.record.start).toBe(false);
    expect(next?.record.deallocate).toBe(false);
  });

  it('drops the record when the configured VM changed', () => {
    const next = resolveVerification(record, OTHER_ID, completed({ seq: 5, action: 'start' }), 4);
    expect(next?.record).toEqual({ targetResourceId: OTHER_ID, start: true, deallocate: false });
  });

  it('starts from a clean record when nothing was stored', () => {
    const next = resolveVerification(null, ID, completed({ seq: 1, action: 'start' }), 0);
    expect(next?.record).toEqual({ targetResourceId: ID, start: true, deallocate: false });
  });
});
