import { describe, expect, it, vi } from 'vitest';
import { isCurrentSession } from '@/lib/auth';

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
