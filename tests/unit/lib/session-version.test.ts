import bcrypt from 'bcryptjs';
import { describe, expect, it, vi } from 'vitest';
import { DUMMY_PASSWORD_HASH, isCurrentSession } from '@/lib/auth';

vi.mock('@/lib/db', () => ({ db: {} }));

describe('session versions', () => {
  it('keeps pre-deployment sessions only until the first password change', () => {
    expect(isCurrentSession({ sessionVersion: 0 }, undefined)).toBe(true);
    expect(isCurrentSession({ sessionVersion: 1 }, undefined)).toBe(false);
  });

  it('requires a matching version and an existing account', () => {
    expect(isCurrentSession({ sessionVersion: 2 }, 2)).toBe(true);
    expect(isCurrentSession({ sessionVersion: 2 }, 1)).toBe(false);
    expect(isCurrentSession(null, 0)).toBe(false);
    expect(isCurrentSession(null, undefined)).toBe(false);
  });
});

// A sign-in for an address with no account compares against this hash so it
// costs the same as a real one. bcryptjs skips the work entirely for a string
// that is not a full 60-character hash, which is what the old placeholder was.
describe('the placeholder password hash', () => {
  it('is a complete bcrypt hash at the cost real passwords are stored with', () => {
    expect(DUMMY_PASSWORD_HASH).toHaveLength(60);
    expect(bcrypt.getRounds(DUMMY_PASSWORD_HASH)).toBe(12);
  });

  it('makes bcrypt do the work and matches nothing a caller can send', async () => {
    const started = performance.now();
    const matched = await bcrypt.compare('any password at all', DUMMY_PASSWORD_HASH);
    const elapsed = performance.now() - started;

    expect(matched).toBe(false);
    // A malformed hash returns in well under a millisecond.
    expect(elapsed).toBeGreaterThan(20);
  });
});
