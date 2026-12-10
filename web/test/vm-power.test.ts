import { describe, expect, it } from 'vitest';
import type { VmPowerCompleted } from '../src/types';
import {
  ACCOUNT_MAX_LENGTH,
  buildSelfCheck,
  hashVmId,
  parseCursor,
  resolveVerification,
  validateAccount,
  type SeqCursor,
  type VerificationRecord,
} from '../src/vmPower';

const ID = '/subscriptions/example/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/vm-a';
const OTHER_ID = '/subscriptions/example/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/vm-b';
const BOOT = 'boot-1';

function completed(overrides: Partial<VmPowerCompleted> = {}): VmPowerCompleted {
  return {
    bootId: BOOT,
    seq: 1,
    action: 'start',
    executed: true,
    ok: true,
    authorizationFailed: false,
    ...overrides,
  };
}

function cursor(seq: number, bootId = BOOT): SeqCursor {
  return { bootId, seq };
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

describe('parseCursor', () => {
  it('reads a stored cursor', () => {
    expect(parseCursor(JSON.stringify({ bootId: BOOT, seq: 3 }))).toEqual({ bootId: BOOT, seq: 3 });
  });

  it('treats legacy plain numbers, invalid payloads and non-positive seqs as no cursor', () => {
    expect(parseCursor('4')).toBeNull();
    expect(parseCursor('not json')).toBeNull();
    expect(parseCursor(JSON.stringify({ seq: 3 }))).toBeNull();
    expect(parseCursor(JSON.stringify({ bootId: '', seq: 3 }))).toBeNull();
    expect(parseCursor(JSON.stringify({ bootId: BOOT, seq: 0 }))).toBeNull();
    expect(parseCursor(JSON.stringify({ bootId: BOOT, seq: 2.5 }))).toBeNull();
    expect(parseCursor(null)).toBeNull();
  });
});

describe('resolveVerification', () => {
  const record: VerificationRecord = {
    vmId: hashVmId(ID),
    start: true,
    deallocate: false,
    acked: true,
  };

  it('hashes the VM identifier instead of persisting the raw resource id', () => {
    expect(hashVmId(ID)).toHaveLength(16);
    expect(hashVmId(ID)).toBe(hashVmId(ID));
    expect(hashVmId(ID)).not.toBe(ID);
    expect(hashVmId(OTHER_ID)).not.toBe(hashVmId(ID));
  });

  it('ignores a completion it has already processed', () => {
    expect(resolveVerification(record, ID, completed({ seq: 4 }), cursor(4))).toBeNull();
    expect(resolveVerification(record, ID, completed({ seq: 3 }), cursor(4))).toBeNull();
    expect(resolveVerification(record, ID, null, cursor(0))).toBeNull();
  });

  it('marks a successful executed operation as verified and keeps the ack', () => {
    const next = resolveVerification(record, ID, completed({ seq: 5, action: 'deallocate' }), cursor(4));
    expect(next?.record).toEqual({ vmId: hashVmId(ID), start: true, deallocate: true, acked: true });
    expect(next?.cursor).toEqual({ bootId: BOOT, seq: 5 });
  });

  it('settles a completion from a restarted server even with a smaller seq', () => {
    const next = resolveVerification(record, ID, completed({ bootId: 'boot-2', seq: 1 }), cursor(9));
    expect(next?.cursor).toEqual({ bootId: 'boot-2', seq: 1 });
    expect(next?.record.start).toBe(true);
  });

  it('does not verify a skipped operation', () => {
    const next = resolveVerification(record, ID, completed({ seq: 5, action: 'deallocate', executed: false }), cursor(4));
    expect(next?.record.deallocate).toBe(false);
  });

  it('does not verify a failed operation', () => {
    const next = resolveVerification(record, ID, completed({ seq: 5, action: 'deallocate', ok: false }), cursor(4));
    expect(next?.record.deallocate).toBe(false);
  });

  it('clears the flag and the ack when the operation failed on authorization', () => {
    const next = resolveVerification(
      record,
      ID,
      completed({ seq: 6, action: 'start', ok: false, authorizationFailed: true }),
      cursor(5),
    );
    expect(next?.record.start).toBe(false);
    expect(next?.record.deallocate).toBe(false);
    expect(next?.record.acked).toBe(false);
  });

  it('drops the record and the ack when the configured VM changed', () => {
    const next = resolveVerification(record, OTHER_ID, completed({ seq: 5, action: 'start' }), cursor(4));
    expect(next?.record).toEqual({ vmId: hashVmId(OTHER_ID), start: true, deallocate: false, acked: false });
  });

  it('starts from a clean record when nothing was stored', () => {
    const next = resolveVerification(null, ID, completed({ seq: 1, action: 'start' }), null);
    expect(next?.record).toEqual({ vmId: hashVmId(ID), start: true, deallocate: false, acked: false });
    expect(next?.cursor).toEqual({ bootId: BOOT, seq: 1 });
  });
});
