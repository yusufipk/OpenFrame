import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import { NextRequest } from 'next/server';
import type { NotificationSetting } from '@prisma/client';
import { db } from '@/lib/db';
import { auth } from '@/lib/auth';
import { checkRateLimit, rateLimit } from '@/lib/rate-limit';
import nodemailer from 'nodemailer';
import { testEmailHtml } from '@/lib/notifications';
import { apiErrors, successResponse, withCacheControl } from '@/lib/api-response';
import { logError } from '@/lib/logger';

const TELEGRAM_CODE_TTL_MS = 10 * 60 * 1000;
const TELEGRAM_CODE_MAX_ATTEMPTS = 5;
const TELEGRAM_CODE_REFUSAL = 'That code is wrong or has expired. Request a new one.';

function hashTelegramCode(userId: string, code: string): string {
  return createHash('sha256').update(`${userId}:${code}`).digest('hex');
}

/** The settings as the client sees them: everything except the pending code. */
function shapeSettings(settings: NotificationSetting) {
  const visible: Partial<NotificationSetting> = { ...settings };
  delete visible.telegramCodeHash;
  delete visible.telegramCodeChatId;
  delete visible.telegramCodeExpiresAt;
  delete visible.telegramCodeAttempts;
  return visible;
}

// GET /api/settings/notifications — Fetch current notification preferences
export async function GET() {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return apiErrors.unauthorized();
    }

    const settings = await db.notificationSetting.findUnique({
      where: { userId: session.user.id },
    });

    // Return defaults if no settings exist yet
    const response = successResponse(
      settings
        ? shapeSettings(settings)
        : {
            telegramChatId: null,
            telegramVerifiedChatId: null,
            telegramEnabled: false,
            emailEnabled: false,
            onNewVideo: true,
            onNewVersion: true,
            onNewComment: true,
            onNewReply: true,
            onApprovalEvents: true,
            timezone: 'UTC',
          }
    );

    return withCacheControl(response, 'private, max-age=30, stale-while-revalidate=60');
  } catch (error) {
    logError('Error fetching notification settings:', error);
    return apiErrors.internalError('Failed to fetch settings');
  }
}

// PUT /api/settings/notifications — Update notification preferences
export async function PUT(request: NextRequest) {
  try {
    const limited = await rateLimit(request, 'mutate');
    if (limited) return limited;

    const session = await auth();
    if (!session?.user?.id) {
      return apiErrors.unauthorized();
    }

    const body = await request.json();
    const {
      telegramChatId,
      telegramEnabled,
      emailEnabled,
      onNewVideo,
      onNewVersion,
      onNewComment,
      onNewReply,
      onApprovalEvents,
      timezone,
    } = body;

    // Validate: if enabling Telegram, chatId is required and must be a valid Telegram ID
    if (telegramChatId && !/^-?\d{1,20}$/.test(telegramChatId)) {
      return apiErrors.badRequest('Invalid Chat ID format');
    }
    if (telegramEnabled && !telegramChatId) {
      return apiErrors.badRequest('Chat ID is required to enable Telegram notifications');
    }
    // Telegram can only be switched on for the chat that read a code back.
    if (telegramEnabled) {
      const current = await db.notificationSetting.findUnique({
        where: { userId: session.user.id },
        select: { telegramVerifiedChatId: true },
      });
      if (current?.telegramVerifiedChatId !== telegramChatId) {
        return apiErrors.badRequest('Verify this Chat ID before enabling Telegram notifications');
      }
    }

    const settings = await db.notificationSetting.upsert({
      where: { userId: session.user.id },
      create: {
        userId: session.user.id,
        telegramChatId: telegramChatId || null,
        telegramEnabled: !!telegramEnabled,
        emailEnabled: !!emailEnabled,
        onNewVideo: onNewVideo ?? true,
        onNewVersion: onNewVersion ?? true,
        onNewComment: onNewComment ?? true,
        onNewReply: onNewReply ?? true,
        onApprovalEvents: onApprovalEvents ?? true,
        timezone: timezone || 'UTC',
      },
      update: {
        telegramChatId: telegramChatId || null,
        telegramEnabled: !!telegramEnabled,
        emailEnabled: !!emailEnabled,
        onNewVideo: onNewVideo ?? true,
        onNewVersion: onNewVersion ?? true,
        onNewComment: onNewComment ?? true,
        onNewReply: onNewReply ?? true,
        onApprovalEvents: onApprovalEvents ?? true,
        timezone: timezone || 'UTC',
      },
    });

    const response = successResponse(shapeSettings(settings));
    return withCacheControl(response, 'private, no-store');
  } catch (error) {
    logError('Error updating notification settings:', error);
    return apiErrors.internalError('Failed to update settings');
  }
}

// POST /api/settings/notifications — Test a notification channel
export async function POST(request: NextRequest) {
  try {
    const limited = await rateLimit(request, 'mutate');
    if (limited) return limited;

    const session = await auth();
    if (!session?.user?.id) {
      return apiErrors.unauthorized();
    }

    const body = await request.json();
    const { channel, telegramChatId } = body;
    const userId = session.user.id;

    if (channel === 'telegram') {
      const telegramBotToken = process.env.TELEGRAM_BOT_TOKEN;
      if (!telegramBotToken) {
        return apiErrors.internalError('Telegram bot not configured (TELEGRAM_BOT_TOKEN missing)');
      }
      if (!telegramChatId) {
        return apiErrors.badRequest('Chat ID is required');
      }
      if (typeof telegramChatId !== 'string' || !/^-?\d{1,20}$/.test(telegramChatId)) {
        return apiErrors.badRequest('Invalid Chat ID format');
      }

      const current = await db.notificationSetting.findUnique({
        where: { userId },
        select: { telegramVerifiedChatId: true },
      });

      // A chat that has not proved it belongs to this user is sent one thing
      // only, a short code, and the answer is the same whether or not Telegram
      // delivered it. Otherwise this endpoint would message any chat that has
      // ever started the bot, and say which ids those are.
      if (current?.telegramVerifiedChatId !== telegramChatId) {
        // One chat has one spelling here. With leading zeros the same chat
        // could be asked for under many, each with a ceiling of its own.
        if (!/^-?[1-9]\d{0,19}$/.test(telegramChatId)) {
          return apiErrors.badRequest('Invalid Chat ID format');
        }
        const codeLimit = await checkRateLimit(`telegram-code:${userId}`, 'telegram-code');
        if (!codeLimit.allowed) {
          return apiErrors.rateLimited('Too many codes requested. Try again in an hour.');
        }
        const chatLimit = await checkRateLimit(
          `telegram-code-chat:${telegramChatId}`,
          'telegram-code-chat'
        );
        if (!chatLimit.allowed) {
          // The chat's ceiling is shared, so accounts that do not own the chat
          // could keep it full. One code an hour still goes through for each
          // account, which is all the chat's owner needs to prove it.
          const ownLimit = await checkRateLimit(
            `telegram-code-own:${userId}:${telegramChatId}`,
            'telegram-code-own'
          );
          if (!ownLimit.allowed) {
            return apiErrors.rateLimited('Too many codes requested. Try again in an hour.');
          }
        }

        const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
        const pendingCode = {
          telegramCodeHash: hashTelegramCode(userId, code),
          telegramCodeChatId: telegramChatId,
          telegramCodeExpiresAt: new Date(Date.now() + TELEGRAM_CODE_TTL_MS),
          telegramCodeAttempts: 0,
        };
        await db.notificationSetting.upsert({
          where: { userId },
          create: { userId, ...pendingCode },
          update: pendingCode,
        });

        try {
          const res = await fetch(`https://api.telegram.org/bot${telegramBotToken}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              chat_id: telegramChatId,
              text: `Your OpenFrame code is ${code}. It expires in 10 minutes. If you did not ask for it, ignore this message.`,
              link_preview_options: { is_disabled: true },
            }),
            signal: AbortSignal.timeout(10_000),
          });
          if (!res.ok) logError('Telegram code delivery failed:', res.status);
        } catch (telegramErr) {
          logError('Telegram code delivery failed:', telegramErr);
        }

        return withCacheControl(
          successResponse({
            message: 'If the bot can reach that chat, a code is on its way.',
            verificationRequired: true,
          }),
          'private, no-store'
        );
      }

      const settingsUrl = `${process.env.NEXTAUTH_URL || ''}/settings`;
      const telegramPayload: Record<string, unknown> = {
        chat_id: telegramChatId,
        text: '✅ OpenFrame notifications connected successfully!\n\nYou will receive notifications here when activity happens on your projects.',
        link_preview_options: { is_disabled: true },
      };
      // Telegram inline keyboard buttons require HTTPS URLs
      if (settingsUrl.startsWith('https://')) {
        telegramPayload.reply_markup = {
          inline_keyboard: [[{ text: 'Open Settings', url: settingsUrl }]],
        };
      }
      const res = await fetch(`https://api.telegram.org/bot${telegramBotToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(telegramPayload),
      });

      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        logError('Telegram test failed:', (data as { description?: string }).description);
        return apiErrors.badRequest(
          'Telegram test failed: check that the Chat ID is correct and the bot has been started'
        );
      }

      const response = successResponse({ message: 'Test message sent to Telegram' });
      return withCacheControl(response, 'private, no-store');
    }

    if (channel === 'telegram-verify') {
      const verifyLimit = await checkRateLimit(`telegram-verify:${userId}`, 'telegram-verify');
      if (!verifyLimit.allowed) {
        return apiErrors.rateLimited('Too many attempts. Try again later.');
      }
      const code = typeof body.code === 'string' ? body.code.trim() : '';
      if (!/^\d{6}$/.test(code)) {
        return apiErrors.badRequest('Enter the 6-digit code.');
      }

      // The guess is counted before it is compared, in one statement, so guesses
      // sent side by side cannot share a slot.
      const counted = await db.notificationSetting.updateMany({
        where: {
          userId,
          telegramCodeHash: { not: null },
          telegramCodeChatId: { not: null },
          telegramCodeExpiresAt: { gt: new Date() },
          telegramCodeAttempts: { lt: TELEGRAM_CODE_MAX_ATTEMPTS },
        },
        data: { telegramCodeAttempts: { increment: 1 } },
      });
      if (counted.count !== 1) return apiErrors.badRequest(TELEGRAM_CODE_REFUSAL);

      const pending = await db.notificationSetting.findUnique({ where: { userId } });
      if (!pending?.telegramCodeHash || !pending.telegramCodeChatId) {
        return apiErrors.badRequest(TELEGRAM_CODE_REFUSAL);
      }

      const expected = Buffer.from(pending.telegramCodeHash, 'hex');
      const given = Buffer.from(hashTelegramCode(userId, code), 'hex');
      if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
        return apiErrors.badRequest(TELEGRAM_CODE_REFUSAL);
      }

      // Matched on the hash so one code cannot be redeemed twice.
      const redeemed = await db.notificationSetting.updateMany({
        where: { userId, telegramCodeHash: pending.telegramCodeHash },
        data: {
          telegramChatId: pending.telegramCodeChatId,
          telegramVerifiedChatId: pending.telegramCodeChatId,
          telegramCodeHash: null,
          telegramCodeChatId: null,
          telegramCodeExpiresAt: null,
          telegramCodeAttempts: 0,
        },
      });
      if (redeemed.count !== 1) return apiErrors.badRequest(TELEGRAM_CODE_REFUSAL);

      const verified = await db.notificationSetting.findUniqueOrThrow({ where: { userId } });
      return withCacheControl(
        successResponse({ message: 'Telegram chat verified', settings: shapeSettings(verified) }),
        'private, no-store'
      );
    }

    if (channel === 'email') {
      const user = await db.user.findUnique({
        where: { id: session.user.id },
        select: { email: true },
      });

      if (!user?.email) {
        return apiErrors.badRequest('No email address on your account');
      }

      const smtpHost = process.env.SMTP_HOST;
      const smtpPort = Number(process.env.SMTP_PORT || '587');
      const smtpUser = process.env.SMTP_USER;
      const smtpPass = process.env.SMTP_PASSWORD;

      if (!smtpHost || !smtpUser || !smtpPass) {
        return apiErrors.internalError('Email service not configured (SMTP settings missing)');
      }

      const transporter = nodemailer.createTransport({
        host: smtpHost,
        port: smtpPort,
        secure: smtpPort === 465,
        auth: { user: smtpUser, pass: smtpPass },
      });

      const fromAddress =
        process.env.SMTP_FROM || process.env.EMAIL_FROM || 'OpenFrame <info@open-frame.net>';

      try {
        await transporter.sendMail({
          from: fromAddress,
          to: { name: '', address: user.email },
          subject: '[OpenFrame] Test notification',
          html: testEmailHtml(),
        });
      } catch (emailErr) {
        logError('SMTP test email failed:', emailErr);
        return apiErrors.internalError('Failed to send test email — check SMTP settings');
      }

      const response = successResponse({ message: `Test email sent to ${user.email}` });
      return withCacheControl(response, 'private, no-store');
    }

    return apiErrors.badRequest('Unknown channel');
  } catch (error) {
    logError('Error testing notification:', error);
    return apiErrors.internalError('Failed to test notification');
  }
}
