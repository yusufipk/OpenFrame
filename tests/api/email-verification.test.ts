// lib/email-verification.ts and the two routes that drive it.
//
// The property the whole module rests on is that the database never holds a
// usable verification link: it stores a SHA-256 digest, and the raw token
// exists only in the mail. Everything below is written so that storing the raw
// token, or dropping the expiry check, or letting a spent token be replayed,
// fails a test rather than a security review.

import { createHash } from 'node:crypto';
import { InvitationScope } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import nodemailer from 'nodemailer';
import { db } from '@/lib/db';
import {
  consumeVerificationToken,
  createVerificationToken,
  isEmailVerificationEnabled,
  sendVerificationEmail,
} from '@/lib/email-verification';
import { GET as verifyEmail, POST as confirmEmail } from '@/app/api/auth/verify-email/route';
import { POST as resendVerification } from '@/app/api/auth/verify-email/resend/route';
import { apiRequest, callRoute, readData, readError } from '../helpers/request';
import { mailTo, sentMail } from '../helpers/mail';
import { addWorkspaceMember, createInvitation, createUser, seedProject } from '../factories';

const TWO_HOURS_MS = 2 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

const PASSWORD = 'correct horse battery staple';

/** The address on success and null otherwise, for the tests that only care which. */
async function consume(token: string, password = PASSWORD): Promise<string | null> {
  const outcome = await consumeVerificationToken(token, password);
  return outcome.status === 'verified' ? outcome.email : null;
}

const RESEND_MESSAGE =
  'If that email has an unverified account, a new verification link has been sent.';

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Backdates the stored token so the expiry branch is reachable without waiting. */
async function expireToken(tokenHash: string): Promise<void> {
  await db.verificationToken.update({
    where: { token: tokenHash },
    data: { expires: new Date(Date.now() - MINUTE_MS) },
  });
}

describe('createVerificationToken', () => {
  it('hands back a raw token and stores only its digest', async () => {
    const token = await createVerificationToken('ada@example.com');

    const record = await db.verificationToken.findFirstOrThrow();
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(record.identifier).toBe('ada@example.com');
    // The load-bearing assertion: a dump of verification_tokens must not be a
    // list of working verification links.
    expect(record.token).not.toBe(token);
    expect(record.token).toBe(sha256(token));
  });

  it('expires the token two hours out', async () => {
    await createVerificationToken('ada@example.com');

    const record = await db.verificationToken.findFirstOrThrow();
    const ttl = record.expires.getTime() - Date.now();
    expect(ttl).toBeGreaterThan(TWO_HOURS_MS - MINUTE_MS);
    expect(ttl).toBeLessThanOrEqual(TWO_HOURS_MS);
  });

  it('replaces the previous token for the address, so the older link stops working', async () => {
    const user = await createUser({
      email: 'ada@example.com',
      emailVerified: null,
      password: PASSWORD,
    });
    const first = await createVerificationToken('ada@example.com');
    const second = await createVerificationToken('ada@example.com');

    expect(second).not.toBe(first);
    expect(await db.verificationToken.count()).toBe(1);
    expect(await consume(first)).toBeNull();
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).emailVerified).toBeNull();
    expect(await consume(second)).toBe('ada@example.com');
  });

  it('leaves tokens for other addresses alone', async () => {
    const ada = await createVerificationToken('ada@example.com');
    await createVerificationToken('grace@example.com');

    expect(await db.verificationToken.count()).toBe(2);
    expect(await db.verificationToken.findUnique({ where: { token: sha256(ada) } })).not.toBeNull();
  });
});

describe('consumeVerificationToken', () => {
  it('verifies the account and clears the token', async () => {
    const user = await createUser({
      email: 'ada@example.com',
      emailVerified: null,
      password: PASSWORD,
    });
    const token = await createVerificationToken('ada@example.com');

    expect(await consume(token)).toBe('ada@example.com');

    expect(
      (await db.user.findUniqueOrThrow({ where: { id: user.id } })).emailVerified
    ).toBeInstanceOf(Date);
    expect(await db.verificationToken.count()).toBe(0);
  });

  // Verification is where the free trial begins, which is what makes a proven
  // address the price of admission rather than a formality.
  it('starts the seven day trial on the account it verifies', async () => {
    const user = await createUser({
      email: 'ada@example.com',
      emailVerified: null,
      password: PASSWORD,
      trialEndsAt: null,
      billingTrialConsumedAt: null,
    });
    const token = await createVerificationToken('ada@example.com');

    await consume(token);

    const verified = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(verified.billingTrialConsumedAt).toBeInstanceOf(Date);
    const days =
      (verified.trialEndsAt!.getTime() - verified.billingTrialConsumedAt!.getTime()) /
      (24 * 60 * 60 * 1000);
    expect(days).toBe(7);
  });

  // An invited collaborator works inside the inviter's workspace on the inviter's
  // billing, so a trial handed over here would be spent before they had seen the
  // product on an account of their own, and `billingTrialConsumedAt` is never
  // cleared. It waits until they create a workspace of their own.
  it('holds the trial back for somebody who verified as an invited member', async () => {
    const host = await seedProject();
    const user = await createUser({
      email: 'ada@example.com',
      emailVerified: null,
      password: PASSWORD,
      trialEndsAt: null,
      billingTrialConsumedAt: null,
    });
    await addWorkspaceMember({ workspaceId: host.workspace.id, userId: user.id });
    const token = await createVerificationToken('ada@example.com');

    await consume(token);

    const verified = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(verified.emailVerified).toBeInstanceOf(Date);
    expect(verified.trialEndsAt).toBeNull();
    expect(verified.billingTrialConsumedAt).toBeNull();
  });

  // The OAuth half of the same case: the account exists before the invitation is
  // accepted, so the still-open invitation is the only signal there is.
  it('holds the trial back while an invitation to that address is still open', async () => {
    const host = await seedProject();
    const user = await createUser({
      email: 'ada@example.com',
      emailVerified: null,
      password: PASSWORD,
      trialEndsAt: null,
      billingTrialConsumedAt: null,
    });
    await createInvitation({
      email: 'ada@example.com',
      scope: InvitationScope.WORKSPACE,
      workspaceId: host.workspace.id,
      invitedById: host.owner.id,
    });
    const token = await createVerificationToken('ada@example.com');

    await consume(token);

    const verified = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(verified.trialEndsAt).toBeNull();
    expect(verified.billingTrialConsumedAt).toBeNull();
  });

  it('does not hand a second trial to an account that already had one', async () => {
    const consumedAt = new Date('2026-01-01T00:00:00.000Z');
    const trialEndsAt = new Date('2026-01-08T00:00:00.000Z');
    const user = await createUser({
      email: 'ada@example.com',
      emailVerified: null,
      password: PASSWORD,
      trialEndsAt,
      billingTrialConsumedAt: consumedAt,
    });
    const token = await createVerificationToken('ada@example.com');

    await consume(token);

    const verified = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(verified.trialEndsAt).toEqual(trialEndsAt);
    expect(verified.billingTrialConsumedAt).toEqual(consumedAt);
  });

  it('refuses a replayed token and keeps the original verification timestamp', async () => {
    const user = await createUser({
      email: 'ada@example.com',
      emailVerified: null,
      password: PASSWORD,
    });
    const token = await createVerificationToken('ada@example.com');
    await consume(token);
    const verifiedAt = (await db.user.findUniqueOrThrow({ where: { id: user.id } })).emailVerified;

    expect(await consume(token)).toBeNull();

    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).emailVerified).toEqual(
      verifiedAt
    );
  });

  it('refuses an expired token, verifies nobody, and deletes the row', async () => {
    const user = await createUser({
      email: 'ada@example.com',
      emailVerified: null,
      password: PASSWORD,
    });
    const token = await createVerificationToken('ada@example.com');
    await expireToken(sha256(token));

    expect(await consume(token)).toBeNull();

    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).emailVerified).toBeNull();
    expect(await db.verificationToken.count()).toBe(0);
  });

  // Whoever reads the database sees the digest. Presenting it back must not
  // verify anything, and must not burn the live token either.
  it('refuses the stored digest offered as if it were the token', async () => {
    await createUser({ email: 'ada@example.com', emailVerified: null, password: PASSWORD });
    const token = await createVerificationToken('ada@example.com');
    const stored = (await db.verificationToken.findFirstOrThrow()).token;

    expect(await consume(stored)).toBeNull();

    expect(await consume(token)).toBe('ada@example.com');
  });

  // The link reaches whoever owns the mailbox, and a scanner before them. Only
  // the person who chose the password can turn it into an account.
  it('refuses the wrong password and leaves the token usable', async () => {
    const user = await createUser({
      email: 'ada@example.com',
      emailVerified: null,
      password: PASSWORD,
    });
    const token = await createVerificationToken('ada@example.com');

    expect(await consumeVerificationToken(token, 'not the password')).toEqual({
      status: 'wrong_password',
    });

    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).emailVerified).toBeNull();
    expect(await db.verificationToken.count()).toBe(1);
    expect(await consume(token)).toBe('ada@example.com');
  });

  it('refuses an account that has no password to check', async () => {
    const user = await createUser({ email: 'ada@example.com', emailVerified: null });
    const token = await createVerificationToken('ada@example.com');

    expect(await consume(token)).toBeNull();

    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).emailVerified).toBeNull();
  });

  it('refuses a token nobody was ever issued', async () => {
    expect(await consume('f'.repeat(64))).toBeNull();
  });

  it('refuses a token for an account that is already verified, and clears it', async () => {
    const verifiedAt = new Date(Date.now() - 60 * MINUTE_MS);
    const user = await createUser({
      email: 'ada@example.com',
      emailVerified: verifiedAt,
      password: PASSWORD,
    });
    const token = await createVerificationToken('ada@example.com');

    expect(await consume(token)).toBeNull();

    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).emailVerified).toEqual(
      verifiedAt
    );
    expect(await db.verificationToken.count()).toBe(0);
  });

  it('refuses a token whose account no longer exists', async () => {
    const token = await createVerificationToken('deleted@example.com');

    expect(await consume(token)).toBeNull();
  });
});

describe('isEmailVerificationEnabled', () => {
  it('is on with the SMTP trio configured, as .env.test has it', () => {
    expect(isEmailVerificationEnabled()).toBe(true);
  });

  // A self-hosted deployment without a mail server has to keep working, so any
  // one of the three going missing turns verification off entirely.
  it.each(['SMTP_HOST', 'SMTP_USER', 'SMTP_PASSWORD'])('is off without %s', (variable) => {
    vi.stubEnv(variable, '');

    expect(isEmailVerificationEnabled()).toBe(false);
  });
});

describe('sendVerificationEmail', () => {
  it('mails a link carrying the raw token', async () => {
    vi.stubEnv('NEXTAUTH_URL', 'https://app.example.test');
    const token = 'a'.repeat(64);

    await sendVerificationEmail('ada@example.com', token);

    const mails = mailTo('ada@example.com');
    expect(mails).toHaveLength(1);
    expect(mails[0].subject).toBe('Verify your OpenFrame email address');
    expect(mails[0].html).toContain(`https://app.example.test/verify-email/confirm?token=${token}`);
  });

  it('escapes a token that carries query syntax', async () => {
    vi.stubEnv('NEXTAUTH_URL', 'https://app.example.test');

    await sendVerificationEmail('ada@example.com', 'a b&c');

    expect(mailTo('ada@example.com')[0].html).toContain(
      'https://app.example.test/verify-email/confirm?token=a%20b%26c'
    );
  });

  // Without an origin the link would be relative and the account unreachable.
  // Sending a broken link is worse than sending nothing.
  it('sends nothing when NEXTAUTH_URL is missing', async () => {
    vi.stubEnv('NEXTAUTH_URL', '');

    await sendVerificationEmail('ada@example.com', 'a'.repeat(64));

    expect(sentMail()).toEqual([]);
  });

  it('sends nothing when SMTP is not configured', async () => {
    vi.stubEnv('SMTP_HOST', '');
    vi.stubEnv('SMTP_USER', '');
    vi.stubEnv('SMTP_PASSWORD', '');

    await sendVerificationEmail('ada@example.com', 'a'.repeat(64));

    expect(sentMail()).toEqual([]);
  });

  // A mail server that is refusing connections must not turn a successful
  // registration into a 500, so the rejection is swallowed here.
  it('swallows a rejecting transport', async () => {
    vi.mocked(nodemailer.createTransport).mockReturnValueOnce({
      sendMail: vi.fn(async () => {
        throw new Error('smtp is down');
      }),
    } as unknown as ReturnType<typeof nodemailer.createTransport>);

    await expect(sendVerificationEmail('ada@example.com', 'a'.repeat(64))).resolves.toBeUndefined();
    expect(sentMail()).toEqual([]);
  });
});

// Opening the link is not a credential check. Mail scanners follow links, so
// the GET forwards to the confirmation page and changes nothing.
describe('GET /api/auth/verify-email', () => {
  function verifyRequest(token: string, next?: string) {
    return apiRequest('/api/auth/verify-email', { searchParams: { token, next } });
  }

  it('forwards to the confirmation page without verifying or spending the token', async () => {
    const user = await createUser({
      email: 'ada@example.com',
      emailVerified: null,
      password: PASSWORD,
    });
    const token = await createVerificationToken('ada@example.com');

    const response = await callRoute(verifyEmail, verifyRequest(token));

    expect(response.headers.get('location')).toBe(
      `http://localhost:3000/verify-email/confirm?token=${token}`
    );
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).emailVerified).toBeNull();
    expect(await db.verificationToken.count()).toBe(1);
  });

  it('carries a safe destination along and drops an outside one', async () => {
    const token = 'a'.repeat(64);

    const kept = await callRoute(verifyEmail, verifyRequest(token, '/invitations/accept?token=x'));
    const dropped = await callRoute(verifyEmail, verifyRequest(token, 'https://evil.example/'));

    expect(kept.headers.get('location')).toBe(
      `http://localhost:3000/verify-email/confirm?token=${token}&next=${encodeURIComponent('/invitations/accept?token=x')}`
    );
    expect(dropped.headers.get('location')).toBe(
      `http://localhost:3000/verify-email/confirm?token=${token}`
    );
  });

  // A raw token is 64 hex characters. Anything else is rejected before it can
  // reach the page.
  it.each([['short'], ['g'.repeat(64)], ['A'.repeat(64)], ['']])(
    'rejects the malformed token %j',
    async (token) => {
      const response = await callRoute(verifyEmail, verifyRequest(token));

      expect(response.headers.get('location')).toBe(
        'http://localhost:3000/login?error=InvalidVerificationToken'
      );
    }
  );
});

describe('POST /api/auth/verify-email', () => {
  function confirm(body: unknown, origin = 'http://localhost:3000') {
    return callRoute(
      confirmEmail,
      apiRequest('/api/auth/verify-email', { body, headers: { origin } })
    );
  }

  it('verifies the account for the token and its password', async () => {
    const user = await createUser({
      email: 'ada@example.com',
      emailVerified: null,
      password: PASSWORD,
    });
    const token = await createVerificationToken('ada@example.com');

    const response = await confirm({ token, password: PASSWORD });

    expect(response.status).toBe(200);
    expect(await readData(response)).toEqual({ verified: true, email: 'ada@example.com' });
    expect(
      (await db.user.findUniqueOrThrow({ where: { id: user.id } })).emailVerified
    ).toBeInstanceOf(Date);
    expect(await db.verificationToken.count()).toBe(0);
  });

  it('refuses the wrong password with 403 and verifies nobody', async () => {
    const user = await createUser({
      email: 'ada@example.com',
      emailVerified: null,
      password: PASSWORD,
    });
    const token = await createVerificationToken('ada@example.com');

    const response = await confirm({ token, password: 'somebody else chose this' });

    expect(response.status).toBe(403);
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).emailVerified).toBeNull();
    expect(await db.verificationToken.count()).toBe(1);
  });

  it('refuses a request from another origin', async () => {
    await createUser({ email: 'ada@example.com', emailVerified: null, password: PASSWORD });
    const token = await createVerificationToken('ada@example.com');

    const response = await confirm({ token, password: PASSWORD }, 'https://evil.example');

    expect(response.status).toBe(403);
    expect(await db.verificationToken.count()).toBe(1);
  });

  it.each([
    [{}],
    [{ token: 'short', password: PASSWORD }],
    [{ token: 'a'.repeat(64) }],
    [{ token: 'a'.repeat(64), password: 'x'.repeat(129) }],
  ])('rejects %j with 400', async (body) => {
    expect((await confirm(body)).status).toBe(400);
  });

  it('rejects an expired token and a replayed one', async () => {
    const user = await createUser({
      email: 'ada@example.com',
      emailVerified: null,
      password: PASSWORD,
    });
    const expired = await createVerificationToken('ada@example.com');
    await expireToken(sha256(expired));

    expect((await confirm({ token: expired, password: PASSWORD })).status).toBe(400);
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).emailVerified).toBeNull();

    const token = await createVerificationToken('ada@example.com');
    expect((await confirm({ token, password: PASSWORD })).status).toBe(200);
    expect((await confirm({ token, password: PASSWORD })).status).toBe(400);
  });

  // The per-address limit does nothing against guesses spread over many
  // addresses, so one link takes a fixed number of guesses whoever sends them.
  it('stops taking password guesses for one link after ten, and leaves other links alone', async () => {
    vi.stubEnv('DISABLE_RATE_LIMIT', 'false');
    const user = await createUser({
      email: 'ada@example.com',
      emailVerified: null,
      password: PASSWORD,
    });
    await createUser({ email: 'grace@example.com', emailVerified: null, password: PASSWORD });
    const token = await createVerificationToken('ada@example.com');
    const otherToken = await createVerificationToken('grace@example.com');

    const guesses: number[] = [];
    for (let n = 0; n < 10; n++) {
      guesses.push((await confirm({ token, password: `guess number ${n}` })).status);
    }
    const afterTheCeiling = await confirm({ token, password: PASSWORD });

    expect(guesses).toEqual(Array(10).fill(403));
    expect(afterTheCeiling.status).toBe(429);
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).emailVerified).toBeNull();
    expect((await confirm({ token: otherToken, password: PASSWORD })).status).toBe(200);
  });
});

describe('POST /api/auth/verify-email/resend', () => {
  function resendRequest(body: unknown) {
    return apiRequest('/api/auth/verify-email/resend', { body });
  }

  it('issues a fresh token to an unverified account and kills the previous link', async () => {
    await createUser({ email: 'ada@example.com', emailVerified: null, password: PASSWORD });
    const firstToken = await createVerificationToken('ada@example.com');

    const response = await callRoute(
      resendVerification,
      resendRequest({ email: 'ada@example.com' })
    );

    expect(response.status).toBe(200);
    expect(await db.verificationToken.count()).toBe(1);
    const mails = mailTo('ada@example.com');
    expect(mails).toHaveLength(1);
    const mailedToken = mails[0].html?.match(/token=([0-9a-f]{64})/)?.[1];
    expect(mailedToken).toBeTruthy();
    expect(mailedToken).not.toBe(firstToken);
    // The mailed token is the raw one and the row still holds only a digest.
    expect((await db.verificationToken.findFirstOrThrow()).token).toBe(sha256(mailedToken!));
    expect(await consume(firstToken)).toBeNull();
  });

  it('normalizes the address before looking the account up', async () => {
    await createUser({ email: 'ada@example.com', emailVerified: null, password: PASSWORD });

    const response = await callRoute(
      resendVerification,
      resendRequest({ email: '  Ada@Example.COM  ' })
    );

    expect(response.status).toBe(200);
    expect(mailTo('ada@example.com')).toHaveLength(1);
  });

  // The endpoint is unauthenticated, so a different answer for a known address
  // would turn it into an account-existence oracle.
  it('answers an unknown address exactly as it answers a real one, and mails nothing', async () => {
    await createUser({ email: 'ada@example.com', emailVerified: null, password: PASSWORD });

    const known = await callRoute(resendVerification, resendRequest({ email: 'ada@example.com' }));
    const unknown = await callRoute(
      resendVerification,
      resendRequest({ email: 'nobody@example.com' })
    );

    const knownBody = await readData<{ message: string }>(known);
    const unknownBody = await readData<{ message: string }>(unknown);
    expect(unknown.status).toBe(known.status);
    expect(unknownBody).toEqual(knownBody);
    expect(unknownBody.message).toBe(RESEND_MESSAGE);
    expect(mailTo('nobody@example.com')).toEqual([]);
  });

  it('mails nothing to an account that is already verified', async () => {
    await createUser({ email: 'ada@example.com', emailVerified: new Date() });

    const response = await callRoute(
      resendVerification,
      resendRequest({ email: 'ada@example.com' })
    );

    expect(response.status).toBe(200);
    expect(sentMail()).toEqual([]);
    expect(await db.verificationToken.count()).toBe(0);
  });

  it.each([[{}], [{ email: 42 }], [{ email: 'no-at-sign' }], [{ email: 'sp ace@example.com' }]])(
    'rejects %j with 400',
    async (body) => {
      const response = await callRoute(resendVerification, resendRequest(body));

      expect(response.status).toBe(400);
      expect(await db.verificationToken.count()).toBe(0);
      expect(sentMail()).toEqual([]);
    }
  );

  it('refuses to run at all when SMTP is not configured', async () => {
    vi.stubEnv('SMTP_HOST', '');
    vi.stubEnv('SMTP_USER', '');
    vi.stubEnv('SMTP_PASSWORD', '');
    await createUser({ email: 'ada@example.com', emailVerified: null, password: PASSWORD });

    const response = await callRoute(
      resendVerification,
      resendRequest({ email: 'ada@example.com' })
    );

    expect(response.status).toBe(400);
    expect(await readError(response)).toBe('Email verification is not enabled');
    expect(await db.verificationToken.count()).toBe(0);
  });
});
