import bcrypt from 'bcryptjs';
import { describe, expect, it, vi } from 'vitest';
import { POST } from '@/app/api/settings/password/route';
import { db } from '@/lib/db';
import { createExpiredUser, createUser } from '../factories';
import { apiRequest, callRoute, readData } from '../helpers/request';
import { signedInAs, signedOut } from '../helpers/session';

const currentPassword = 'original password';
const newPassword = 'a different password';

function change(
  body: unknown = { currentPassword, newPassword },
  origin = 'http://localhost:3000'
) {
  return callRoute(POST, apiRequest('/api/settings/password', { body, headers: { origin } }));
}

function credentials(id: string) {
  return db.user.findUniqueOrThrow({
    where: { id },
    select: { password: true, sessionVersion: true },
  });
}

describe('POST /api/settings/password', () => {
  it('requires a session, a trusted origin and the current password', async () => {
    const user = await createUser({ password: currentPassword });
    signedOut();
    expect((await change()).status).toBe(401);
    signedInAs(user);
    expect((await change(undefined, 'https://other.example')).status).toBe(403);
    expect((await change({ currentPassword: 'wrong', newPassword })).status).toBe(403);
    expect(await credentials(user.id)).toEqual({ password: user.password, sessionVersion: 0 });
  });

  it('cannot add a password to a provider-only account', async () => {
    const user = await createUser();
    signedInAs(user);
    expect((await change()).status).toBe(403);
    expect(await credentials(user.id)).toEqual({ password: null, sessionVersion: 0 });
  });

  it('refuses malformed, short, blank, unchanged and bcrypt-truncated passwords', async () => {
    const user = await createUser({ password: currentPassword });
    signedInAs(user);
    for (const value of [42, '', 'x'.repeat(129)]) {
      expect((await change({ currentPassword: value, newPassword })).status).toBe(400);
    }
    for (const value of [42, '1234567', '        ', currentPassword, 'ü'.repeat(37)]) {
      expect((await change({ currentPassword, newPassword: value })).status).toBe(400);
    }
    expect(await credentials(user.id)).toEqual({ password: user.password, sessionVersion: 0 });
  });

  it('rejects the effective bcrypt prefix of a long legacy password', async () => {
    const original = 'x'.repeat(100);
    const user = await createUser({ password: original });
    signedInAs(user);
    const response = await change({ currentPassword: original, newPassword: 'x'.repeat(72) });
    expect(response.status).toBe(400);
    expect(await credentials(user.id)).toEqual({ password: user.password, sessionVersion: 0 });
  });

  it('allows an expired account to replace a long password with eight characters', async () => {
    const original = 'x'.repeat(100);
    const newPassword = 'new-pass';
    const user = await createExpiredUser({ password: original });
    const other = await createUser({ password: original });
    signedInAs(user);
    const response = await change({ userId: other.id, currentPassword: original, newPassword });
    expect(response.status).toBe(200);
    expect(await readData(response)).toEqual({ changed: true });
    const saved = await credentials(user.id);
    expect(saved.sessionVersion).toBe(1);
    expect(await bcrypt.compare(newPassword, saved.password!)).toBe(true);
    expect(await bcrypt.compare(original, saved.password!)).toBe(false);
    expect(await credentials(other.id)).toEqual({ password: other.password, sessionVersion: 0 });
  });

  // A password change is how an account is taken back from somebody who got
  // in, and a token they minted would otherwise keep working without it.
  it('removes the account API tokens along with its sessions, and nobody else tokens', async () => {
    const user = await createUser({ password: currentPassword });
    const other = await createUser({ password: currentPassword });
    const token = (userId: string, n: number) => ({
      userId,
      name: `token ${n}`,
      tokenHash: `hash-${userId}-${n}`,
      prefix: 'of_pat_abcd',
      scopes: ['read'],
    });
    await db.apiToken.createMany({
      data: [token(user.id, 1), token(user.id, 2), token(other.id, 1)],
    });
    signedInAs(user);

    expect((await change()).status).toBe(200);

    expect(await db.apiToken.count({ where: { userId: user.id } })).toBe(0);
    expect(await db.apiToken.count({ where: { userId: other.id } })).toBe(1);
  });

  it('keeps the tokens when the change is refused', async () => {
    const user = await createUser({ password: currentPassword });
    await db.apiToken.create({
      data: {
        userId: user.id,
        name: 'ci',
        tokenHash: 'hash-ci',
        prefix: 'of_pat_abcd',
        scopes: [],
      },
    });
    signedInAs(user);

    expect((await change({ currentPassword: 'wrong', newPassword })).status).toBe(403);

    expect(await db.apiToken.count()).toBe(1);
  });

  it('accepts only one of two changes using the same password', async () => {
    const user = await createUser({ password: currentPassword });
    signedInAs(user);
    const candidates = ['replacement one', 'replacement two'];
    const responses = await Promise.all(
      candidates.map((value) => change({ currentPassword, newPassword: value }))
    );
    const statuses = responses.map((response) => response.status);
    expect(statuses.filter((status) => status === 200)).toHaveLength(1);
    expect([403, 409]).toContain(statuses.find((status) => status !== 200));
    const saved = await credentials(user.id);
    expect(saved.sessionVersion).toBe(1);
    expect(await bcrypt.compare(candidates[statuses.indexOf(200)], saved.password!)).toBe(true);
  });

  it('limits guesses per account before accepting even a correct password', async () => {
    vi.stubEnv('DISABLE_RATE_LIMIT', 'false');
    const user = await createUser({ password: currentPassword });
    signedInAs(user);
    for (let i = 0; i < 5; i++) {
      expect((await change({ currentPassword: 'wrong', newPassword })).status).toBe(403);
    }
    expect((await change()).status).toBe(429);
    expect(await credentials(user.id)).toEqual({ password: user.password, sessionVersion: 0 });
    signedInAs(await createUser({ password: currentPassword }));
    expect((await change()).status).toBe(200);
  });
});
