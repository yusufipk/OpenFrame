import { db } from '@/lib/db';
import { visibleVideoWhere } from '@/lib/content-access';
import nodemailer from 'nodemailer';
import {
  EMAIL_COLORS,
  brandedEmailTemplate,
  emailButton,
  emailHeading,
  emailHighlight,
  emailRow,
  escapeHtml,
  rawEmailHtml,
} from '@/lib/email-brand';
import { logError } from '@/lib/logger';

// ============================================
// NOTIFICATION CHANNELS
// ============================================

/**
 * Send a message via Telegram Bot API with optional inline keyboard button.
 */
async function sendTelegram(
  botToken: string,
  chatId: string,
  text: string,
  buttonLabel?: string,
  buttonUrl?: string
): Promise<boolean> {
  try {
    const payload: Record<string, unknown> = {
      chat_id: chatId,
      text,
      link_preview_options: { is_disabled: true },
    };

    // Add inline keyboard button for clickable URL (Telegram requires HTTPS)
    if (buttonLabel && buttonUrl && buttonUrl.startsWith('https://')) {
      payload.reply_markup = {
        inline_keyboard: [[{ text: buttonLabel, url: buttonUrl }]],
      };
    }

    const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const body = await res.text();
      console.error('Telegram API error:', res.status, body);
      return false;
    }
    return true;
  } catch (err) {
    logError('Telegram send failed:', err);
    return false;
  }
}

/**
 * Create a nodemailer SMTP transporter from environment variables.
 * Required env vars: SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASSWORD
 */
function createSmtpTransport() {
  const host = process.env.SMTP_HOST;
  const port = Number(process.env.SMTP_PORT || '587');
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASSWORD;

  if (!host || !user || !pass) return null;

  return nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: { user, pass },
  });
}

/**
 * Send an email notification via SMTP.
 * Requires SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASSWORD environment variables.
 * Falls back to logging if not configured.
 */
async function sendEmail(to: string, subject: string, html: string): Promise<boolean> {
  const transporter = createSmtpTransport();
  const fromAddress =
    process.env.SMTP_FROM || process.env.EMAIL_FROM || 'OpenFrame <info@open-frame.net>';

  if (!transporter) {
    console.warn('SMTP not configured — skipping email notification');
    return false;
  }

  try {
    await transporter.sendMail({
      from: fromAddress,
      to: { name: '', address: to },
      subject,
      html,
    });
    return true;
  } catch (err) {
    logError('Email send failed:', err);
    return false;
  }
}

// ============================================
// NOTIFICATION EVENT TYPES
// ============================================

export type NotificationEvent = (
  | { type: 'new_video'; projectName: string; videoTitle: string; addedBy: string; url: string }
  | {
      type: 'new_version';
      projectName: string;
      videoTitle: string;
      versionLabel: string;
      addedBy: string;
      url: string;
    }
  | {
      type: 'new_comment';
      projectName: string;
      videoTitle: string;
      commentAuthor: string;
      commentText: string;
      timestamp: string | null;
      url: string;
    }
  | {
      type: 'new_reply';
      projectName: string;
      videoTitle: string;
      replyAuthor: string;
      replyText: string;
      parentAuthor: string;
      timestamp: string | null;
      url: string;
    }
  | {
      type: 'approval_requested';
      projectName: string;
      videoTitle: string;
      versionLabel: string;
      requestedBy: string;
      message?: string;
      url: string;
    }
  | {
      type: 'approval_action';
      projectName: string;
      videoTitle: string;
      versionLabel: string;
      actorName: string;
      action: 'approved' | 'rejected';
      note?: string;
      url: string;
    }
  | {
      type: 'approval_completed';
      projectName: string;
      videoTitle: string;
      versionLabel: string;
      approvedByCount: number;
      url: string;
    }
  | {
      type: 'approval_rejected';
      projectName: string;
      videoTitle: string;
      versionLabel: string;
      rejectedBy: string;
      note?: string;
      url: string;
    }
) & { mediaType?: 'VIDEO' | 'IMAGE' };

/** Structured Telegram message with text body + button label/URL */
interface TelegramMessage {
  text: string;
  buttonLabel: string;
  buttonUrl: string;
}

/**
 * Format a notification event into a Telegram message with an inline keyboard button.
 * The URL is no longer in the text body — it's attached as a clickable button instead.
 */
function formatTelegramMessage(event: NotificationEvent, timezone: string): TelegramMessage {
  const now = formatNow(timezone);
  switch (event.type) {
    case 'new_video':
      return {
        text:
          `🎬 New Video Added\n\n` +
          `▸ Project: ${event.projectName}\n` +
          `▸ ${event.mediaType === 'IMAGE' ? 'Image' : 'Video'}: ${event.videoTitle}\n` +
          `▸ Added by: ${event.addedBy}\n` +
          `▸ ${now}`,
        buttonLabel: 'View Video',
        buttonUrl: event.url,
      };
    case 'new_version':
      return {
        text:
          `🎬 New Version Added\n\n` +
          `▸ Project: ${event.projectName}\n` +
          `▸ ${event.mediaType === 'IMAGE' ? 'Image' : 'Video'}: ${event.videoTitle}\n` +
          `▸ Version: ${event.versionLabel}\n` +
          `▸ Added by: ${event.addedBy}\n` +
          `▸ ${now}`,
        buttonLabel: 'View Version',
        buttonUrl: event.url,
      };
    case 'new_comment':
      return {
        text:
          `💬 New Comment\n\n` +
          `▸ Project: ${event.projectName}\n` +
          `▸ ${event.mediaType === 'IMAGE' ? 'Image' : 'Video'}: ${event.videoTitle}\n` +
          `▸ By: ${event.commentAuthor}${event.timestamp ? ` at ${event.timestamp}` : ''}\n` +
          `▸ ${now}\n\n` +
          `"${truncate(event.commentText, 200)}"`,
        buttonLabel: 'View Comment',
        buttonUrl: event.url,
      };
    case 'new_reply':
      return {
        text:
          `↩️ New Reply\n\n` +
          `▸ Project: ${event.projectName}\n` +
          `▸ ${event.mediaType === 'IMAGE' ? 'Image' : 'Video'}: ${event.videoTitle}\n` +
          `▸ ${event.replyAuthor} replied to ${event.parentAuthor}\n` +
          `▸ ${now}\n\n` +
          `"${truncate(event.replyText, 200)}"`,
        buttonLabel: 'View Reply',
        buttonUrl: event.url,
      };
    case 'approval_requested':
      return {
        text:
          `✅ Approval Requested\n\n` +
          `▸ Project: ${event.projectName}\n` +
          `▸ ${event.mediaType === 'IMAGE' ? 'Image' : 'Video'}: ${event.videoTitle}\n` +
          `▸ Version: ${event.versionLabel}\n` +
          `▸ Requested by: ${event.requestedBy}\n` +
          `▸ ${now}` +
          (event.message ? `\n\n"${truncate(event.message, 200)}"` : ''),
        buttonLabel: 'Review Request',
        buttonUrl: event.url,
      };
    case 'approval_action':
      return {
        text:
          `✅ Approval Update\n\n` +
          `▸ Project: ${event.projectName}\n` +
          `▸ ${event.mediaType === 'IMAGE' ? 'Image' : 'Video'}: ${event.videoTitle}\n` +
          `▸ Version: ${event.versionLabel}\n` +
          `▸ ${event.actorName} ${event.action}\n` +
          `▸ ${now}` +
          (event.note ? `\n\n"${truncate(event.note, 200)}"` : ''),
        buttonLabel: 'Open Request',
        buttonUrl: event.url,
      };
    case 'approval_completed':
      return {
        text:
          `✅ Approval Completed\n\n` +
          `▸ Project: ${event.projectName}\n` +
          `▸ ${event.mediaType === 'IMAGE' ? 'Image' : 'Video'}: ${event.videoTitle}\n` +
          `▸ Version: ${event.versionLabel}\n` +
          `▸ Approved by: ${event.approvedByCount}\n` +
          `▸ ${now}`,
        buttonLabel: 'Open Version',
        buttonUrl: event.url,
      };
    case 'approval_rejected':
      return {
        text:
          `⛔ Approval Rejected\n\n` +
          `▸ Project: ${event.projectName}\n` +
          `▸ ${event.mediaType === 'IMAGE' ? 'Image' : 'Video'}: ${event.videoTitle}\n` +
          `▸ Version: ${event.versionLabel}\n` +
          `▸ Rejected by: ${event.rejectedBy}\n` +
          `▸ ${now}` +
          (event.note ? `\n\n"${truncate(event.note, 200)}"` : ''),
        buttonLabel: 'Open Request',
        buttonUrl: event.url,
      };
  }
}

// ============================================
// EMAIL TEMPLATE
// ============================================

function emailTemplate(body: string): string {
  const baseUrl = process.env.NEXTAUTH_URL || '';
  return brandedEmailTemplate(body, {
    footerText: 'You received this because email notifications are enabled.',
    footerLinkText: 'Unsubscribe · Manage notification settings',
    footerLinkUrl: `${baseUrl}/settings`,
  });
}

/**
 * Format a notification event into an email subject + full branded HTML email.
 */
function formatEmail(
  event: NotificationEvent,
  timezone: string
): { subject: string; html: string } {
  const now = formatNow(timezone);
  switch (event.type) {
    case 'new_video':
      return {
        subject: `[OpenFrame] New video in ${event.projectName}: ${event.videoTitle}`,
        html: emailTemplate(`
                    <tr>${emailHeading('▶', 'New Video Added')}</tr>
                    <tr><td style="padding:20px;">
                      <table cellpadding="0" cellspacing="0" style="width:100%;margin-bottom:20px;">
                        ${emailRow('Project', event.projectName, true)}
                        ${emailRow(event.mediaType === 'IMAGE' ? 'Image' : 'Video', event.videoTitle, true)}
                        ${emailRow('Added by', event.addedBy)}
                        ${emailRow('When', now)}
                      </table>
                      ${emailButton('View Video  →', event.url)}
                    </td></tr>
                `),
      };
    case 'new_version':
      return {
        subject: `[OpenFrame] New version of ${event.videoTitle} in ${event.projectName}`,
        html: emailTemplate(`
                    <tr>${emailHeading('▶', 'New Version Added')}</tr>
                    <tr><td style="padding:20px;">
                      <table cellpadding="0" cellspacing="0" style="width:100%;margin-bottom:20px;">
                        ${emailRow('Project', event.projectName, true)}
                        ${emailRow(event.mediaType === 'IMAGE' ? 'Image' : 'Video', event.videoTitle, true)}
                        ${emailRow('Version', event.versionLabel)}
                        ${emailRow('Added by', event.addedBy)}
                        ${emailRow('When', now)}
                      </table>
                      ${emailButton('View Version  →', event.url)}
                    </td></tr>
                `),
      };
    case 'new_comment':
      return {
        subject: `[OpenFrame] New comment on ${event.videoTitle}`,
        html: emailTemplate(`
                    <tr>${emailHeading('●', 'New Comment')}</tr>
                    <tr><td style="padding:20px;">
                      <table cellpadding="0" cellspacing="0" style="width:100%;margin-bottom:16px;">
                        ${emailRow('Project', event.projectName, true)}
                        ${emailRow(event.mediaType === 'IMAGE' ? 'Image' : 'Video', event.videoTitle, true)}
                        ${emailRow('From', event.commentAuthor)}
                        ${event.timestamp ? emailRow('At', event.timestamp) : ''}
                        ${emailRow('When', now)}
                      </table>
                      <div style="border-left:2px solid #7aa7ff;padding:10px 14px;margin:0 0 20px;background-color:#2f2f2f;color:#c6c6cc;font-size:13px;line-height:1.6;">
                        ${escapeHtml(truncate(event.commentText, 300))}
                      </div>
                      ${emailButton('View Comment  →', event.url)}
                    </td></tr>
                `),
      };
    case 'new_reply':
      return {
        subject: `[OpenFrame] ${event.replyAuthor} replied on ${event.videoTitle}`,
        html: emailTemplate(`
                    <tr>${emailHeading('↵', 'New Reply')}</tr>
                    <tr><td style="padding:20px;">
                      <table cellpadding="0" cellspacing="0" style="width:100%;margin-bottom:16px;">
                        ${emailRow('Project', event.projectName, true)}
                        ${emailRow(event.mediaType === 'IMAGE' ? 'Image' : 'Video', event.videoTitle, true)}
                        ${emailRow('From', rawEmailHtml(`<span style="color:${EMAIL_COLORS.text};font-weight:500;">${escapeHtml(event.replyAuthor)}</span> <span style="color:${EMAIL_COLORS.textDim};">&#8594;</span> ${escapeHtml(event.parentAuthor)}`))}
                        ${emailRow('When', now)}
                      </table>
                      <div style="border-left:2px solid #7aa7ff;padding:10px 14px;margin:0 0 20px;background-color:#2f2f2f;color:#c6c6cc;font-size:13px;line-height:1.6;">
                        ${escapeHtml(truncate(event.replyText, 300))}
                      </div>
                      ${emailButton('View Reply  →', event.url)}
                    </td></tr>
                `),
      };
    case 'approval_requested':
      return {
        subject: `[OpenFrame] Approval requested for ${event.versionLabel} in ${event.projectName}`,
        html: emailTemplate(`
                    <tr>${emailHeading('✓', 'Approval Requested')}</tr>
                    <tr><td style="padding:20px;">
                      ${emailHighlight(`A new approval request is waiting for your response.`)}
                      <table cellpadding="0" cellspacing="0" style="width:100%;margin-bottom:16px;">
                        ${emailRow('Project', event.projectName, true)}
                        ${emailRow(event.mediaType === 'IMAGE' ? 'Image' : 'Video', event.videoTitle, true)}
                        ${emailRow('Version', event.versionLabel)}
                        ${emailRow('Requested by', event.requestedBy)}
                        ${emailRow('When', now)}
                      </table>
                      ${event.message ? `<div style="border-left:2px solid #7aa7ff;padding:10px 14px;margin:0 0 20px;background-color:#2f2f2f;color:#c6c6cc;font-size:13px;line-height:1.6;">${escapeHtml(truncate(event.message, 300))}</div>` : ''}
                      ${emailButton('Review Request  →', event.url)}
                    </td></tr>
                `),
      };
    case 'approval_action':
      return {
        subject: `[OpenFrame] Approval ${event.action} by ${event.actorName}`,
        html: emailTemplate(`
                    <tr>${emailHeading('✓', 'Approval Update')}</tr>
                    <tr><td style="padding:20px;">
                      ${emailHighlight(`${event.actorName} ${event.action} this request.`)}
                      <table cellpadding="0" cellspacing="0" style="width:100%;margin-bottom:16px;">
                        ${emailRow('Project', event.projectName, true)}
                        ${emailRow(event.mediaType === 'IMAGE' ? 'Image' : 'Video', event.videoTitle, true)}
                        ${emailRow('Version', event.versionLabel)}
                        ${emailRow('Action', `${event.actorName} ${event.action}`)}
                        ${emailRow('When', now)}
                      </table>
                      ${event.note ? `<div style="border-left:2px solid #7aa7ff;padding:10px 14px;margin:0 0 20px;background-color:#2f2f2f;color:#c6c6cc;font-size:13px;line-height:1.6;">${escapeHtml(truncate(event.note, 300))}</div>` : ''}
                      ${emailButton('Open Request  →', event.url)}
                    </td></tr>
                `),
      };
    case 'approval_completed':
      return {
        subject: `[OpenFrame] Approval completed for ${event.versionLabel}`,
        html: emailTemplate(`
                    <tr>${emailHeading('✓', 'Approval Completed')}</tr>
                    <tr><td style="padding:20px;">
                      ${emailHighlight(`All approvers accepted this request.`)}
                      <table cellpadding="0" cellspacing="0" style="width:100%;margin-bottom:20px;">
                        ${emailRow('Project', event.projectName, true)}
                        ${emailRow(event.mediaType === 'IMAGE' ? 'Image' : 'Video', event.videoTitle, true)}
                        ${emailRow('Version', event.versionLabel)}
                        ${emailRow('Approvals', String(event.approvedByCount))}
                        ${emailRow('When', now)}
                      </table>
                      ${emailButton('Open Version  →', event.url)}
                    </td></tr>
                `),
      };
    case 'approval_rejected':
      return {
        subject: `[OpenFrame] Approval rejected by ${event.rejectedBy}`,
        html: emailTemplate(`
                    <tr>${emailHeading('⛔', 'Approval Rejected')}</tr>
                    <tr><td style="padding:20px;">
                      ${emailHighlight(`${event.rejectedBy} rejected this request.`)}
                      <table cellpadding="0" cellspacing="0" style="width:100%;margin-bottom:16px;">
                        ${emailRow('Project', event.projectName, true)}
                        ${emailRow(event.mediaType === 'IMAGE' ? 'Image' : 'Video', event.videoTitle, true)}
                        ${emailRow('Version', event.versionLabel)}
                        ${emailRow('Rejected by', event.rejectedBy)}
                        ${emailRow('When', now)}
                      </table>
                      ${event.note ? `<div style="border-left:2px solid #7aa7ff;padding:10px 14px;margin:0 0 20px;background-color:#2f2f2f;color:#c6c6cc;font-size:13px;line-height:1.6;">${escapeHtml(truncate(event.note, 300))}</div>` : ''}
                      ${emailButton('Open Request  →', event.url)}
                    </td></tr>
                `),
      };
  }
}

/**
 * Generate branded HTML for test emails sent from settings page.
 */
export function testEmailHtml(): string {
  return emailTemplate(`
        <tr>${emailHeading('✓', 'Test Notification')}</tr>
        <tr><td style="padding:20px;">
          <p style="margin:0 0 8px;font-size:14px;color:${EMAIL_COLORS.text};">Email notifications are working.</p>
          <p style="margin:0;font-size:13px;color:${EMAIL_COLORS.textSecondary};">You&rsquo;ll receive emails when there&rsquo;s activity on your projects.</p>
        </td></tr>
    `);
}

// ============================================
// MAIN DISPATCH
// ============================================

function isApprovalEvent(event: NotificationEvent): boolean {
  return (
    event.type === 'approval_requested' ||
    event.type === 'approval_action' ||
    event.type === 'approval_completed' ||
    event.type === 'approval_rejected'
  );
}

function shouldSendEvent(
  settings: {
    onNewVideo: boolean;
    onNewVersion: boolean;
    onNewComment: boolean;
    onNewReply: boolean;
    onApprovalEvents: boolean;
  },
  event: NotificationEvent
): boolean {
  if (event.type === 'new_video') return settings.onNewVideo;
  if (event.type === 'new_version') return settings.onNewVersion;
  if (event.type === 'new_comment') return settings.onNewComment;
  if (event.type === 'new_reply') return settings.onNewReply;
  if (isApprovalEvent(event)) return settings.onApprovalEvents;
  return false;
}

export async function notifyUsers(userIds: string[], event: NotificationEvent): Promise<void> {
  try {
    const dedupedUserIds = Array.from(new Set(userIds.filter(Boolean)));
    if (dedupedUserIds.length === 0) return;

    const settingsList = await db.notificationSetting.findMany({
      where: { userId: { in: dedupedUserIds } },
      include: { user: { select: { email: true } } },
    });

    await Promise.allSettled(
      settingsList.map(async (settings) => {
        if (!shouldSendEvent(settings, event)) return;

        const promises: Promise<boolean>[] = [];
        const tz = settings.timezone || 'UTC';

        const telegramBotToken = process.env.TELEGRAM_BOT_TOKEN;
        // Only a chat that read a code back is written to. An id typed into
        // settings proves nothing about whose chat it is.
        if (
          settings.telegramEnabled &&
          telegramBotToken &&
          settings.telegramChatId &&
          settings.telegramVerifiedChatId === settings.telegramChatId
        ) {
          const msg = formatTelegramMessage(event, tz);
          promises.push(
            sendTelegram(
              telegramBotToken,
              settings.telegramChatId,
              msg.text,
              msg.buttonLabel,
              msg.buttonUrl
            )
          );
        }

        if (settings.emailEnabled && settings.user.email) {
          const { subject, html } = formatEmail(event, tz);
          promises.push(sendEmail(settings.user.email, subject, html));
        }

        await Promise.allSettled(promises);
      })
    );
  } catch (err) {
    logError('Notification dispatch failed:', err);
  }
}

/**
 * Who should hear about activity on a video: everyone who can open it and has
 * a notification channel switched on, minus the person who caused the event.
 * The pool is the people any access path could reach (owners, project and
 * workspace members, folder and video members); the visibility check then
 * drops whoever a restricted folder or video keeps out, so a notification
 * never carries a title or comment its reader could not see. Channels are
 * checked first because most accounts have none on, and the visibility check
 * is the expensive part. Per-event toggles are applied later by notifyUsers.
 */
export async function getVideoNotificationRecipients(
  projectId: string,
  videoId: string,
  actorId: string | null | undefined
): Promise<string[]> {
  const project = await db.project.findUnique({
    where: { id: projectId },
    select: {
      ownerId: true,
      members: { select: { userId: true } },
      workspace: { select: { ownerId: true, members: { select: { userId: true } } } },
    },
  });
  if (!project) return [];

  const [folderMembers, videoMembers] = await Promise.all([
    db.projectFolderMember.findMany({
      where: { folder: { projectId } },
      select: { userId: true },
    }),
    db.videoMember.findMany({ where: { videoId }, select: { userId: true } }),
  ]);

  const pool = new Set<string>([
    project.ownerId,
    project.workspace.ownerId,
    ...project.members.map((m) => m.userId),
    ...project.workspace.members.map((m) => m.userId),
    ...folderMembers.map((m) => m.userId),
    ...videoMembers.map((m) => m.userId),
  ]);
  if (actorId) pool.delete(actorId);
  if (pool.size === 0) return [];

  const reachable = await db.notificationSetting.findMany({
    where: {
      userId: { in: Array.from(pool) },
      OR: [{ emailEnabled: true }, { telegramEnabled: true, telegramChatId: { not: null } }],
    },
    select: { userId: true },
  });

  const recipients: string[] = [];
  for (let i = 0; i < reachable.length; i += 16) {
    const batch = reachable.slice(i, i + 16);
    const visible = await Promise.all(
      batch.map(
        async ({ userId }) =>
          (await db.video.count({
            where: { id: videoId, projectId, AND: visibleVideoWhere(userId, false, false) },
          })) > 0
      )
    );
    batch.forEach(({ userId }, index) => {
      if (visible[index]) recipients.push(userId);
    });
  }
  return recipients;
}

/**
 * Notify everyone who can see the video about an event, skipping whoever
 * caused it.
 * Best-effort: never throws, logs errors.
 */
export async function notifyProjectTeam(
  target: { projectId: string; videoId: string },
  actorId: string | null | undefined,
  event: NotificationEvent
): Promise<void> {
  try {
    const recipients = await getVideoNotificationRecipients(
      target.projectId,
      target.videoId,
      actorId
    );
    await notifyUsers(recipients, event);
  } catch (err) {
    logError('Notification dispatch failed:', err);
  }
}

// ============================================
// HELPERS
// ============================================

/**
 * Format current date/time in the user's timezone.
 * Returns e.g. "Jan 15, 2025 at 3:45 PM"
 */
function formatNow(timezone: string): string {
  try {
    return new Date().toLocaleString('en-US', {
      timeZone: timezone,
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    });
  } catch {
    // Invalid timezone — fall back to UTC
    return new Date().toLocaleString('en-US', {
      timeZone: 'UTC',
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    });
  }
}

function truncate(str: string, maxLen: number): string {
  return str.length > maxLen ? str.slice(0, maxLen) + '...' : str;
}
