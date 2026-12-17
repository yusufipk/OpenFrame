// The decision behind the signIn callback for Google and GitHub.
//
// Auth.js attaches a provider account it has not seen before to whoever the
// session cookie names, and reads that cookie without checking it is still
// good. These tests pin the two consequences that mattered: a cookie from
// before a password change must not be able to add a sign-in method, and an
// address somebody typed into the signup form must not lock its owner out.

import bcrypt from 'bcryptjs';
import { describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { decideOAuthSignIn } from '@/lib/oauth-sign-in';
import { createUser } from '../factories';

const GOOGLE = {
  provider: 'google',
  providerAccountId: 'google-ada',
  type: 'oidc',
  access_token: 'access',
  id_token: 'id',
  expires_at: 1_900_000_000,
  token_type: 'bearer',
  scope: 'openid email',
};
const VERIFIED = { email: 'ada@example.com', email_verified: true };

function decide(overrides: Partial<Parameters<typeof decideOAuthSignIn>[0]> = {}) {
  return decideOAuthSignIn({ account: GOOGLE, profile: VERIFIED, session: 'none', ...overrides });
}

describe('decideOAuthSignIn', () => {
  it('lets a new person in from a signed-out browser', async () => {
    vi.stubEnv('OPENFRAME_REQUIRE_INVITE_CODE', 'false');

    expect(await decide()).toBe(true);
  });

  it('turns away a provider that has not verified the address', async () => {
    expect(await decide({ profile: { email: 'ada@example.com', email_verified: false } })).toBe(
      '/login?error=OAuthEmailNotVerified'
    );
  });

  it('keeps the invite-only gate for people it has not seen', async () => {
    vi.stubEnv('OPENFRAME_REQUIRE_INVITE_CODE', 'true');

    expect(await decide()).toBe('/login?error=RegistrationClosed');
  });

  it('always lets an account it already knows sign in', async () => {
    vi.stubEnv('OPENFRAME_REQUIRE_INVITE_CODE', 'true');
    const user = await createUser({ email: 'ada@example.com' });
    await db.account.create({
      data: { userId: user.id, type: 'oidc', provider: 'google', providerAccountId: 'google-ada' },
    });

    expect(await decide()).toBe(true);
    expect(await decide({ session: 'live' })).toBe(true);
  });

  // Auth.js decodes a cookie that no longer passes the jwt callback and takes
  // it for the signed-in user, then refuses a provider account that belongs to
  // somebody else. Sending the browser back first is what gets the cookie
  // cleared, so the next attempt goes through.
  it('sends a browser with a stale cookie back before signing a known account in', async () => {
    const user = await createUser({ email: 'ada@example.com' });
    await db.account.create({
      data: { userId: user.id, type: 'oidc', provider: 'google', providerAccountId: 'google-ada' },
    });

    expect(await decide({ session: 'stale' })).toBe('/login?error=SessionExpired');
  });

  // The stale cookie is the one a password change leaves on an intruder's
  // browser. It still decodes, so Auth.js would link the new account to it.
  it.each([
    ['stale', '/login?error=SessionExpired'],
    ['live', '/login?error=AlreadySignedIn'],
  ] as const)(
    'refuses a provider account it has not seen while a %s session cookie is present',
    async (session, destination) => {
      vi.stubEnv('OPENFRAME_REQUIRE_INVITE_CODE', 'false');
      const victim = await createUser({ email: 'victim@example.com', password: 'a password' });

      expect(await decide({ session })).toBe(destination);

      expect(await db.account.count({ where: { userId: victim.id } })).toBe(0);
    }
  );
});

describe('a password signup that never verified its address', () => {
  it('gives way to the provider that has verified it', async () => {
    vi.stubEnv('OPENFRAME_REQUIRE_INVITE_CODE', 'false');
    const pending = await createUser({
      email: 'ada@example.com',
      password: 'chosen by whoever filled in the form',
      emailVerified: null,
      trialEndsAt: null,
    });
    await db.verificationToken.create({
      data: {
        identifier: 'ada@example.com',
        token: 'e'.repeat(64),
        expires: new Date(Date.now() + 60_000),
      },
    });

    expect(await decide({ profile: { email: 'Ada@Example.com', email_verified: true } })).toBe(
      true
    );

    const user = await db.user.findUniqueOrThrow({
      where: { id: pending.id },
      include: { accounts: true },
    });
    // Same row, so anything it was invited to stays; the unverified password is gone.
    expect(user.password).toBeNull();
    expect(user.emailVerified).toBeInstanceOf(Date);
    expect(user.sessionVersion).toBe(pending.sessionVersion + 1);
    expect(user.accounts).toHaveLength(1);
    expect(user.accounts[0]).toMatchObject({
      provider: 'google',
      providerAccountId: 'google-ada',
      type: 'oidc',
      access_token: 'access',
    });
    expect(await db.verificationToken.count()).toBe(0);
    expect(user.trialEndsAt).toBeInstanceOf(Date);
  });

  it('is left alone when the provider does not vouch for the address', async () => {
    vi.stubEnv('OPENFRAME_REQUIRE_INVITE_CODE', 'false');
    const pending = await createUser({
      email: 'ada@example.com',
      password: 'a password',
      emailVerified: null,
    });

    // GitHub sends no email_verified claim at all.
    await decide({
      account: { ...GOOGLE, provider: 'github', providerAccountId: 'gh-1' },
      profile: { email: 'ada@example.com' },
    });

    const user = await db.user.findUniqueOrThrow({ where: { id: pending.id } });
    expect(user.password).toBe(pending.password);
    expect(await db.account.count()).toBe(0);
  });

  it('does not touch an account that has verified its address', async () => {
    vi.stubEnv('OPENFRAME_REQUIRE_INVITE_CODE', 'false');
    const verified = await createUser({ email: 'ada@example.com', password: 'a password' });

    await decide();

    const user = await db.user.findUniqueOrThrow({ where: { id: verified.id } });
    expect(await bcrypt.compare('a password', user.password!)).toBe(true);
    expect(await db.account.count()).toBe(0);
  });

  // The pending row is read first and written afterwards. If its owner verifies
  // it in between, the write must not go through: it would take the password
  // away from a verified account and attach a provider to it.
  it('leaves an account alone that was verified between the read and the write', async () => {
    vi.stubEnv('OPENFRAME_REQUIRE_INVITE_CODE', 'false');
    const owner = await createUser({
      email: 'ada@example.com',
      password: 'the owner\u2019s password',
      emailVerified: new Date(),
    });
    const findFirst = vi
      .spyOn(db.user, 'findFirst')
      .mockResolvedValueOnce({ id: owner.id } as never);

    expect(await decide()).toBe(true);

    findFirst.mockRestore();
    const stored = await db.user.findUniqueOrThrow({ where: { id: owner.id } });
    expect(stored.password).toBe(owner.password);
    expect(stored.sessionVersion).toBe(owner.sessionVersion);
    expect(await db.account.count()).toBe(0);
  });
});
