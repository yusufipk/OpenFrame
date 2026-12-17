import { createHash } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { apiErrors, successResponse, withCacheControl } from '@/lib/api-response';
import { consumeVerificationToken } from '@/lib/email-verification';
import { checkRateLimit, rateLimit } from '@/lib/rate-limit';
import { logError } from '@/lib/logger';
import { getPublicOrigin, isTrustedSameOriginRequest } from '@/lib/request-origin';
import { getSafeCallbackUrl } from '@/lib/safe-redirect';

// A raw 32-byte hex token is exactly 64 characters.
const TOKEN_REGEX = /^[0-9a-f]{64}$/;

// GET /api/auth/verify-email
// Opening the link changes nothing: mail scanners follow links too. It only
// forwards to the page where the account's owner confirms with their password.
export async function GET(request: NextRequest) {
  // Redirect targets must be built from the public origin, not `request.url`:
  // behind a reverse proxy the latter is the container-internal address and the
  // user lands on a dead host.
  const origin = getPublicOrigin(request);
  const redirectTo = (path: string) => NextResponse.redirect(new URL(path, origin));

  try {
    const limited = await rateLimit(request, 'verify-email');
    if (limited) return limited;

    const token = request.nextUrl.searchParams.get('token')?.trim();
    if (!token || !TOKEN_REGEX.test(token)) {
      return redirectTo('/login?error=InvalidVerificationToken');
    }

    const next = getSafeCallbackUrl(request.nextUrl.searchParams.get('next'), {
      origin,
      fallback: '',
    });
    return redirectTo(
      `/verify-email/confirm?token=${token}${next ? `&next=${encodeURIComponent(next)}` : ''}`
    );
  } catch (err) {
    logError('Email verification error:', err);
    return redirectTo('/login?error=VerificationFailed');
  }
}

// POST /api/auth/verify-email
export async function POST(request: NextRequest) {
  try {
    if (!isTrustedSameOriginRequest(request)) {
      return apiErrors.forbidden('Invalid request origin');
    }
    // Rate-limit by IP to prevent token enumeration and password guessing.
    const limited = await rateLimit(request, 'verify-email');
    if (limited) return limited;

    const body = await request.json().catch(() => null);
    const token = typeof body?.token === 'string' ? body.token.trim() : '';
    const password = typeof body?.password === 'string' ? body.password : '';
    if (!TOKEN_REGEX.test(token)) {
      return apiErrors.badRequest('The verification link is invalid or has expired.');
    }
    if (!password || password.length > 128) {
      return apiErrors.badRequest('Enter your password.');
    }

    // The limit above is per address. A link that leaked could still have its
    // password guessed from many addresses, so the link has a ceiling of its own.
    const tokenLimit = await checkRateLimit(
      `verify-email-token:${createHash('sha256').update(token).digest('hex')}`,
      'verify-email-token'
    );
    if (!tokenLimit.allowed) {
      return apiErrors.rateLimited('Too many attempts. Please try again later.');
    }

    const outcome = await consumeVerificationToken(token, password);
    if (outcome.status === 'wrong_password') {
      return apiErrors.forbidden('Incorrect password.');
    }
    if (outcome.status !== 'verified') {
      return apiErrors.badRequest('The verification link is invalid or has expired.');
    }

    return withCacheControl(
      successResponse({ verified: true, email: outcome.email }),
      'private, no-store'
    );
  } catch (err) {
    logError('Email verification error:', err);
    return apiErrors.internalError('Email verification failed. Please try again.');
  }
}
