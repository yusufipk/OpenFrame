import type { NextRequest } from 'next/server';
import bcrypt from 'bcryptjs';
import { apiErrors, successResponse } from '@/lib/api-response';
import { auth } from '@/lib/auth';
import { db } from '@/lib/db';
import { logError } from '@/lib/logger';
import { checkRateLimit } from '@/lib/rate-limit';
import { isTrustedSameOriginRequest } from '@/lib/request-origin';

export async function POST(request: NextRequest) {
  try {
    if (!isTrustedSameOriginRequest(request)) {
      return apiErrors.forbidden('Invalid request origin');
    }
    const session = await auth();
    const id = session?.user?.id;
    if (!id) return apiErrors.unauthorized();

    const limit = await checkRateLimit(`change-password:${id}`, 'change-password');
    if (!limit.allowed) return apiErrors.rateLimited('Try again in 15 minutes.');

    const body = await request.json().catch(() => null);
    const current = body?.currentPassword;
    const next = body?.newPassword;
    if (typeof current !== 'string' || !current || current.length > 128) {
      return apiErrors.badRequest('Enter your current password.');
    }
    if (typeof next !== 'string' || next.length < 8 || !next.trim()) {
      return apiErrors.badRequest('Use at least 8 characters for your new password.');
    }
    // Existing passwords may exceed bcrypt's byte limit. Never silently truncate a new one.
    if (bcrypt.truncates(next)) {
      return apiErrors.badRequest('Use a shorter password (maximum 72 bytes).');
    }

    const user = await db.user.findUnique({ where: { id }, select: { password: true } });
    if (!user?.password) return apiErrors.forbidden('This account has no password.');
    if (!(await bcrypt.compare(current, user.password))) {
      return apiErrors.forbidden('Current password is incorrect.');
    }
    if (
      next === current ||
      (bcrypt.truncates(current) && (await bcrypt.compare(next, user.password)))
    ) {
      return apiErrors.badRequest('Choose a different password.');
    }

    const nextHash = await bcrypt.hash(next, 12);
    const changed = await db.$transaction(async (tx) => {
      // Only one request can replace the hash that was verified above.
      const result = await tx.user.updateMany({
        where: { id, password: user.password },
        data: { password: nextHash, sessionVersion: { increment: 1 } },
      });
      if (!result.count) return false;
      // A password change is how an account is taken back, so everything that
      // can act for it without the password goes with the old sessions.
      await tx.apiToken.deleteMany({ where: { userId: id } });
      return true;
    });
    if (!changed) return apiErrors.conflict('Password already changed. Sign in again.');
    return successResponse({ changed: true });
  } catch (error) {
    // Database errors can include query parameters. Keep credentials out of logs.
    logError('Password change failed', { type: error instanceof Error ? error.name : 'Unknown' });
    return apiErrors.internalError('Failed to change password.');
  }
}
