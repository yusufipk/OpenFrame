import { NextRequest } from 'next/server';
import { db } from '@/lib/db';
import bcrypt from 'bcryptjs';
import { acceptInvitationTokenForUser, getValidInvitationByToken } from '@/lib/invitations';
import {
  checkRateLimit,
  getClientIp,
  rateLimitHeaders,
  RATE_LIMIT_CONFIGS,
} from '@/lib/rate-limit';
import { apiErrors, successResponse, withCacheControl } from '@/lib/api-response';
import { isInviteCodeRequired } from '@/lib/feature-flags';
import { logError } from '@/lib/logger';
import {
  createVerificationToken,
  isEmailVerificationEnabled,
  sendAccountExistsEmail,
  sendVerificationEmail,
  warnIfTrialsSkipVerification,
} from '@/lib/email-verification';
import {
  isDisposableEmailDomain,
  isValidEmailAddress,
  normalizeEmail,
} from '@/lib/email-validation';
import { startCardlessTrialOnSignup } from '@/lib/billing';
import { recordSignupCompleted } from '@/lib/analytics/signup';
import { readRequestVisitor } from '@/lib/analytics/visitor';

const VERIFICATION_PENDING_MESSAGE =
  'Account created. Please check your email to verify your address before signing in.';

export async function POST(request: NextRequest) {
  try {
    // Rate limiting by IP
    const clientIp = getClientIp(request);
    const rateLimitKey = `register:${clientIp}`;
    const rateLimit = await checkRateLimit(rateLimitKey, 'register');

    if (!rateLimit.allowed) {
      return apiErrors.rateLimited('Too many registration attempts. Please try again later.');
    }

    const body = await request.json();
    const { name, email, password, inviteCode, invitationToken } = body;

    // Validate required fields
    if (!name || typeof name !== 'string' || name.trim().length < 2 || name.trim().length > 100) {
      return apiErrors.badRequest('Name must be between 2 and 100 characters');
    }

    if (!email || typeof email !== 'string') {
      return apiErrors.badRequest('Email is required');
    }
    const normalizedEmail = normalizeEmail(email);

    // Basic email validation
    if (!isValidEmailAddress(normalizedEmail)) {
      return apiErrors.validationError('Invalid email format');
    }

    // Checked before the invitation branch reads its token, but only applied to
    // people signing themselves up: an invited collaborator was vouched for by a
    // paying customer, and refusing their address breaks that customer's review
    // rather than stopping anyone from farming trials.
    const isDisposableAddress = isDisposableEmailDomain(normalizedEmail);

    // Allow registration via a valid invitation token OR global invite code.
    let invitationIsValid = false;
    let validatedInvitationToken: string | null = null;
    if (typeof invitationToken === 'string' && invitationToken.trim()) {
      const normalizedToken = invitationToken.trim();
      const invitation = await getValidInvitationByToken(normalizedToken);
      if (invitation && invitation.email === normalizedEmail) {
        invitationIsValid = true;
        validatedInvitationToken = normalizedToken;
      } else {
        return apiErrors.forbidden('Invalid or expired invitation token');
      }
    }

    if (!invitationIsValid && isInviteCodeRequired()) {
      // Validate invite code using constant-time comparison to prevent timing attacks
      const validInviteCode = process.env.INVITE_CODE;
      if (!validInviteCode || !inviteCode) {
        return apiErrors.forbidden('Invalid invite code');
      }

      // Constant-time comparison
      const { timingSafeEqual } = await import('crypto');
      const validBuffer = Buffer.from(validInviteCode);
      const providedBuffer = Buffer.from(String(inviteCode));

      // Ensure same length for comparison (prevents length-based timing leak)
      const isValidLength = validBuffer.length === providedBuffer.length;
      const compareBuffer = isValidLength ? providedBuffer : validBuffer;
      const isValidCode = isValidLength && timingSafeEqual(validBuffer, compareBuffer);

      if (!isValidCode) {
        return apiErrors.forbidden('Invalid invite code');
      }
    }

    if (!invitationIsValid && isDisposableAddress) {
      return apiErrors.badRequest(
        'Please sign up with a permanent email address. Disposable mailboxes are not accepted.'
      );
    }

    if (!password || typeof password !== 'string' || password.length < 8 || password.length > 128) {
      return apiErrors.badRequest('Password must be between 8 and 128 characters');
    }

    // The same per-address ceiling whether or not the address has an account,
    // so it cannot be used to tell the two apart.
    const addressLimit = await checkRateLimit(
      `register-address:${normalizedEmail}`,
      'register-address'
    );
    if (!addressLimit.allowed) {
      return apiErrors.rateLimited('Too many registration attempts. Please try again later.');
    }

    // Hashed before the lookup so every outcome below costs the same work.
    const hashedPassword = await bcrypt.hash(password, 12);

    // If SMTP is not configured, auto-verify the email so users aren't locked out
    const emailVerificationRequired = isEmailVerificationEnabled();

    const existingUser = await db.user.findUnique({
      where: { email: normalizedEmail },
      select: {
        id: true,
        name: true,
        emailVerified: true,
        password: true,
        _count: { select: { accounts: true } },
      },
    });

    // A signup that never proved its address does not own it. The next person
    // to sign up with that address takes the pending row over: without this,
    // filling in the form once with somebody else's address would keep them
    // out for good.
    const replacesPendingSignup =
      existingUser !== null &&
      emailVerificationRequired &&
      existingUser.emailVerified === null &&
      existingUser.password !== null &&
      existingUser._count.accounts === 0;

    // With mail available the form does not say whether the address is taken.
    // Its owner is told by mail, and the caller sees the usual answer, rate
    // limit headers included.
    const answerForExistingAccount = async () => {
      await sendAccountExistsEmail(normalizedEmail);
      const response = successResponse(
        {
          message: VERIFICATION_PENDING_MESSAGE,
          user: { name: name.trim(), email: normalizedEmail },
          emailVerificationRequired: true,
        },
        201
      );
      Object.entries(rateLimitHeaders(rateLimit, RATE_LIMIT_CONFIGS.register.maxRequests)).forEach(
        ([key, value]) => response.headers.set(key, value)
      );
      return withCacheControl(response, 'private, no-store');
    };

    if (existingUser && !replacesPendingSignup) {
      if (!emailVerificationRequired) {
        return apiErrors.conflict('An account with this email already exists');
      }
      return answerForExistingAccount();
    }

    let user: { id: string; name: string | null; email: string | null; createdAt?: Date };
    if (replacesPendingSignup) {
      // Conditional on the row still being the unverified signup that was read:
      // its owner may have verified it since, and a verified account must never
      // have its password replaced from this form.
      const replaced = await db.user.updateMany({
        where: {
          id: existingUser.id,
          emailVerified: null,
          password: existingUser.password,
          accounts: { none: {} },
        },
        data: {
          name: name.trim(),
          password: hashedPassword,
          sessionVersion: { increment: 1 },
        },
      });
      if (replaced.count !== 1) return answerForExistingAccount();
      user = { id: existingUser.id, name: name.trim(), email: normalizedEmail };
    } else {
      user = await db.user.create({
        data: {
          name: name.trim(),
          email: normalizedEmail,
          password: hashedPassword,
          emailVerified: emailVerificationRequired ? null : new Date(),
        },
        select: {
          id: true,
          name: true,
          email: true,
          createdAt: true,
        },
      });
    }

    if (validatedInvitationToken) {
      // A refused invitation leaves nothing of this request behind: a row it
      // created is removed, and a pending signup it replaced gets back the name
      // and password it had, so the link already mailed for it still works.
      const undoSignup = async () => {
        if (replacesPendingSignup) {
          await db.user.updateMany({
            where: { id: user.id, emailVerified: null, password: hashedPassword },
            data: { name: existingUser.name, password: existingUser.password },
          });
        } else {
          await db.user.delete({ where: { id: user.id } });
        }
      };

      let result: Awaited<ReturnType<typeof acceptInvitationTokenForUser>>;
      try {
        result = await acceptInvitationTokenForUser({
          token: validatedInvitationToken,
          userId: user.id,
          email: normalizedEmail,
        });
      } catch (error) {
        await undoSignup().catch((undoError) =>
          logError('Failed to undo a signup after its invitation failed:', undoError)
        );
        throw error;
      }
      if (result !== 'accepted') {
        await undoSignup();
        if (result === 'editor_limit') {
          return apiErrors.editorLimitReached(
            'This invitation is for an editor, and the inviting account’s plan has no room for another one. Ask the person who invited you to upgrade, or to invite you as a reviewer.',
            true
          );
        }
        return apiErrors.conflict(
          'Invitation could not be accepted. Please request a new invitation.'
        );
      }
    }

    // Ties the account to the first touch stored in this browser's cookie and
    // claims the visitor events that led here. Recorded after the invitation has
    // been accepted, so an account that gets rolled back never leaves a signup.
    if (!replacesPendingSignup) {
      await recordSignupCompleted({
        userId: user.id,
        visitor: await readRequestVisitor(request),
      });
    }

    // With SMTP configured the trial starts when the address is proven, not here.
    // Without it there is no verification step to hang the trial on and the
    // account is already marked verified above, so withholding the trial would
    // just lock the user out of an instance that has billing switched on.
    if (!emailVerificationRequired) {
      warnIfTrialsSkipVerification();
      await startCardlessTrialOnSignup(user.id);
    }

    // Send verification email if SMTP is configured
    if (emailVerificationRequired) {
      const verificationToken = await createVerificationToken(normalizedEmail);
      // Invited users are sent back to the invitation after verifying, which forwards them
      // to the workspace/project they joined instead of the generic dashboard.
      await sendVerificationEmail(normalizedEmail, verificationToken, {
        next: validatedInvitationToken
          ? `/invitations/accept?token=${encodeURIComponent(validatedInvitationToken)}`
          : undefined,
      });
    }

    const message = emailVerificationRequired
      ? VERIFICATION_PENDING_MESSAGE
      : 'Account created successfully';

    // While the address is unproven the response carries nothing the caller did
    // not send, so it reads the same as the one for an address already taken.
    const response = successResponse(
      {
        message,
        user: emailVerificationRequired ? { name: user.name, email: user.email } : user,
        emailVerificationRequired,
      },
      201
    );

    // Add rate limit headers to successful response
    const headers = rateLimitHeaders(rateLimit, RATE_LIMIT_CONFIGS.register.maxRequests);
    Object.entries(headers).forEach(([key, value]) => {
      response.headers.set(key, value);
    });

    return withCacheControl(response, 'private, no-store');
  } catch (error) {
    logError('Registration error:', error);
    return apiErrors.internalError('Failed to create account');
  }
}
