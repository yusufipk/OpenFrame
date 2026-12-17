import { db } from '@/lib/db';
import { startCardlessTrialOnSignup } from '@/lib/billing';
import { normalizeEmail } from '@/lib/email-validation';
import { isInviteCodeRequired } from '@/lib/feature-flags';
import { logError } from '@/lib/logger';

/**
 * What the browser's session cookie amounts to at the moment of an OAuth callback.
 * `stale` is a cookie that still decodes but no longer passes the jwt callback,
 * which is what a password change leaves behind on every other device.
 */
export type SessionCookieState = 'none' | 'live' | 'stale';

export interface OAuthAccountInput {
  provider?: string;
  providerAccountId?: string;
  type?: string;
  refresh_token?: string | null;
  access_token?: string | null;
  expires_at?: number | null;
  token_type?: string | null;
  scope?: string | null;
  id_token?: string | null;
  session_state?: unknown;
}

export interface OAuthProfileInput {
  email?: string | null;
  email_verified?: boolean | null;
}

/**
 * Decides an OAuth sign-in: `true` lets Auth.js continue, a string is where the
 * browser is sent instead.
 */
export async function decideOAuthSignIn(input: {
  account: OAuthAccountInput | null | undefined;
  profile: OAuthProfileInput | undefined;
  session: SessionCookieState;
}): Promise<true | string> {
  const { account, profile, session } = input;

  // Reject OAuth sign-ins where the provider email is not verified.
  // Google always sets email_verified: true. GitHub does not guarantee it.
  if (profile && profile.email_verified === false) {
    return '/login?error=OAuthEmailNotVerified';
  }

  // OAuth sign-in: allow existing OAuth accounts regardless of invite setting
  if (account?.providerAccountId && account?.provider) {
    const existingAccount = await db.account.findUnique({
      where: {
        provider_providerAccountId: {
          provider: account.provider,
          providerAccountId: account.providerAccountId,
        },
      },
      select: { id: true },
    });
    if (existingAccount) return true;
  }

  // Auth.js attaches a provider account it has not seen before to whoever the
  // session cookie names, and it decodes that cookie without running the jwt
  // callback. A cookie from before a password change would therefore still be
  // enough to add a sign-in method to the account. Nothing in the product links
  // accounts this way, so a new provider account is only accepted from a
  // browser that is signed out.
  if (session === 'live') return '/login?error=AlreadySignedIn';
  if (session === 'stale') return '/login?error=SessionExpired';

  // New OAuth user: block when invite-only mode is active
  if (isInviteCodeRequired()) {
    return '/login?error=RegistrationClosed';
  }

  await supersedeUnverifiedPasswordSignup(account, profile);
  return true;
}

/**
 * A password signup that never proved its address gives way to a provider that
 * has proved it.
 *
 * Without this, anyone could fill in the signup form with an address they do
 * not own and leave its real owner unable to sign in with Google, because
 * Auth.js refuses a provider account whose email already belongs to a user. The
 * pending row keeps its id and anything it was invited to, loses the password
 * nobody verified, and gets the provider account attached, so Auth.js then
 * finds the account and signs its owner in.
 */
async function supersedeUnverifiedPasswordSignup(
  account: OAuthAccountInput | null | undefined,
  profile: OAuthProfileInput | undefined
): Promise<void> {
  if (profile?.email_verified !== true || typeof profile.email !== 'string') return;
  if (!account?.provider || !account.providerAccountId || !account.type) return;

  const email = normalizeEmail(profile.email);
  const pending = await db.user.findFirst({
    where: { email, emailVerified: null, password: { not: null }, accounts: { none: {} } },
    select: { id: true },
  });
  if (!pending) return;

  try {
    await db.$transaction([
      db.user.update({
        where: { id: pending.id },
        data: { password: null, emailVerified: new Date(), sessionVersion: { increment: 1 } },
      }),
      db.verificationToken.deleteMany({ where: { identifier: email } }),
      db.account.create({
        data: {
          userId: pending.id,
          type: account.type,
          provider: account.provider,
          providerAccountId: account.providerAccountId,
          refresh_token: account.refresh_token ?? null,
          access_token: account.access_token ?? null,
          expires_at: account.expires_at ?? null,
          token_type: account.token_type ?? null,
          scope: account.scope ?? null,
          id_token: account.id_token ?? null,
          session_state: typeof account.session_state === 'string' ? account.session_state : null,
        },
      }),
    ]);
  } catch (error) {
    // Losing a race with another callback or a verification leaves the row as it
    // was, and Auth.js then answers the way it always has.
    logError('Failed to hand a pending signup to its OAuth provider', error);
    return;
  }

  // The createUser event does not fire for a row that already existed.
  await startCardlessTrialOnSignup(pending.id);
}
