// Telegram notifications go to a chat id the user types into settings. Typing
// one proves nothing about whose chat it is, so the id only becomes usable
// once a code sent to that chat has been read back.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { GET, POST, PUT } from '@/app/api/settings/notifications/route';
import { apiRequest, callRoute, readData, readError } from '../helpers/request';
import { signedInAs } from '../helpers/session';
import { createUser } from '../factories';

const CHAT = '123456789';
const OTHER_CHAT = '987654321';

/** Every message the bot was asked to send. */
let sent: Array<{ chat_id: string; text: string }>;
/** Whether Telegram accepts the next sends, as it does for a chat that started the bot. */
let telegramAccepts: boolean;

beforeEach(() => {
  sent = [];
  telegramAccepts = true;
  vi.stubEnv('TELEGRAM_BOT_TOKEN', 'test-bot-token');
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)));
      return telegramAccepts
        ? new Response(JSON.stringify({ ok: true }), { status: 200 })
        : new Response(JSON.stringify({ ok: false, description: 'chat not found' }), {
            status: 400,
          });
    })
  );
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function post(body: Record<string, unknown>) {
  return callRoute(POST, apiRequest('/api/settings/notifications', { body }));
}

function save(body: Record<string, unknown>) {
  return callRoute(PUT, apiRequest('/api/settings/notifications', { method: 'PUT', body }));
}

function codeFrom(message: { text: string } | undefined): string {
  return /\b(\d{6})\b/.exec(message?.text ?? '')?.[1] ?? '';
}

async function verify(chatId = CHAT) {
  await post({ channel: 'telegram', telegramChatId: chatId });
  return post({ channel: 'telegram-verify', code: codeFrom(sent.at(-1)) });
}

describe('proving a Telegram chat', () => {
  it('sends an unproven chat a code and nothing else', async () => {
    signedInAs(await createUser());

    const response = await post({ channel: 'telegram', telegramChatId: CHAT });

    expect(response.status).toBe(200);
    expect(await readData(response)).toEqual({
      message: 'If the bot can reach that chat, a code is on its way.',
      verificationRequired: true,
    });
    expect(sent).toHaveLength(1);
    expect(sent[0].chat_id).toBe(CHAT);
    expect(codeFrom(sent[0])).toMatch(/^\d{6}$/);
    // Only a digest is kept, so reading the table does not hand out the code.
    const row = await db.notificationSetting.findFirstOrThrow();
    expect(row.telegramCodeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.telegramCodeHash).not.toContain(codeFrom(sent[0]));
    expect(row.telegramVerifiedChatId).toBeNull();
  });

  // The old test button reported whether the send worked, which told the
  // caller which chat ids had started the bot.
  it('answers the same whether or not Telegram could deliver', async () => {
    signedInAs(await createUser());

    const delivered = await post({ channel: 'telegram', telegramChatId: CHAT });
    telegramAccepts = false;
    const refused = await post({ channel: 'telegram', telegramChatId: OTHER_CHAT });

    expect(refused.status).toBe(delivered.status);
    expect(await readData(refused)).toEqual(await readData(delivered));
  });

  it('accepts the code that was sent and marks that chat as the user’s', async () => {
    const user = await createUser();
    signedInAs(user);

    const response = await verify();

    expect(response.status).toBe(200);
    const body = await readData(response);
    expect(body.settings).toMatchObject({ telegramChatId: CHAT, telegramVerifiedChatId: CHAT });
    expect(body.settings).not.toHaveProperty('telegramCodeHash');
    expect(
      await db.notificationSetting.findUniqueOrThrow({ where: { userId: user.id } })
    ).toMatchObject({
      telegramVerifiedChatId: CHAT,
      telegramCodeHash: null,
      telegramCodeChatId: null,
    });
  });

  it('refuses a wrong code, a reused one and an expired one', async () => {
    const user = await createUser();
    signedInAs(user);
    await post({ channel: 'telegram', telegramChatId: CHAT });
    const code = codeFrom(sent[0]);
    const wrong = code === '000000' ? '000001' : '000000';

    expect((await post({ channel: 'telegram-verify', code: wrong })).status).toBe(400);
    expect((await post({ channel: 'telegram-verify', code: '12' })).status).toBe(400);
    expect((await post({ channel: 'telegram-verify', code })).status).toBe(200);
    expect((await post({ channel: 'telegram-verify', code })).status).toBe(400);

    await post({ channel: 'telegram', telegramChatId: OTHER_CHAT });
    await db.notificationSetting.update({
      where: { userId: user.id },
      data: { telegramCodeExpiresAt: new Date(Date.now() - 1000) },
    });
    expect((await post({ channel: 'telegram-verify', code: codeFrom(sent.at(-1)) })).status).toBe(
      400
    );
    expect(
      (await db.notificationSetting.findUniqueOrThrow({ where: { userId: user.id } }))
        .telegramVerifiedChatId
    ).toBe(CHAT);
  });

  it('gives up on a code after five wrong guesses', async () => {
    signedInAs(await createUser());
    await post({ channel: 'telegram', telegramChatId: CHAT });
    const code = codeFrom(sent[0]);
    const wrong = code === '000000' ? '000001' : '000000';

    for (let attempt = 0; attempt < 5; attempt++) {
      expect((await post({ channel: 'telegram-verify', code: wrong })).status).toBe(400);
    }

    expect((await post({ channel: 'telegram-verify', code })).status).toBe(400);
  });

  it('does not accept a code another account asked for', async () => {
    const first = await createUser();
    const second = await createUser();
    signedInAs(first);
    await post({ channel: 'telegram', telegramChatId: CHAT });
    const code = codeFrom(sent[0]);
    signedInAs(second);
    await post({ channel: 'telegram', telegramChatId: OTHER_CHAT });

    expect((await post({ channel: 'telegram-verify', code })).status).toBe(400);
  });

  it('limits how many codes one account can send in an hour', async () => {
    vi.stubEnv('DISABLE_RATE_LIMIT', 'false');
    signedInAs(await createUser());

    const statuses: number[] = [];
    for (let n = 0; n < 6; n++) {
      statuses.push((await post({ channel: 'telegram', telegramChatId: `${1000 + n}` })).status);
    }

    expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
    expect(sent).toHaveLength(5);
  });

  it('limits how many codes one chat can be sent, whichever accounts ask', async () => {
    vi.stubEnv('DISABLE_RATE_LIMIT', 'false');
    const statuses: number[] = [];
    for (let account = 0; account < 2; account++) {
      signedInAs(await createUser());
      for (let n = 0; n < 5; n++) {
        statuses.push((await post({ channel: 'telegram', telegramChatId: CHAT })).status);
      }
    }
    // The chat's own ceiling is used up now. Whoever owns the chat can still ask
    // for a code from their account, once, so nobody else can shut them out.
    const owner = await createUser();
    signedInAs(owner);

    const first = await post({ channel: 'telegram', telegramChatId: CHAT });
    const second = await post({ channel: 'telegram', telegramChatId: CHAT });
    const proven = await post({ channel: 'telegram-verify', code: codeFrom(sent.at(-1)) });
    const anotherChat = await post({ channel: 'telegram', telegramChatId: OTHER_CHAT });

    expect(statuses).toEqual(Array(10).fill(200));
    expect(first.status).toBe(200);
    expect(second.status).toBe(429);
    expect(sent.filter((message) => message.chat_id === CHAT)).toHaveLength(11);
    expect(proven.status).toBe(200);
    expect(
      (await db.notificationSetting.findUniqueOrThrow({ where: { userId: owner.id } }))
        .telegramVerifiedChatId
    ).toBe(CHAT);
    expect(anotherChat.status).toBe(200);
  });

  it('takes a chat id in one spelling only, so a chat has one ceiling', async () => {
    signedInAs(await createUser());

    for (const spelling of [`0${CHAT}`, `00${CHAT}`, `-0${CHAT}`, '0']) {
      const response = await post({ channel: 'telegram', telegramChatId: spelling });
      expect(response.status).toBe(400);
      expect(await readError(response)).toBe('Invalid Chat ID format');
    }
    expect(sent).toEqual([]);
    expect((await post({ channel: 'telegram', telegramChatId: `-${CHAT}` })).status).toBe(200);
  });

  it('counts guesses sent side by side one at a time', async () => {
    const user = await createUser();
    signedInAs(user);
    await post({ channel: 'telegram', telegramChatId: CHAT });
    const code = codeFrom(sent[0]);
    const wrong = code === '000000' ? '000001' : '000000';

    const responses = await Promise.all(
      Array.from({ length: 12 }, () => post({ channel: 'telegram-verify', code: wrong }))
    );

    expect(responses.every((response) => response.status === 400)).toBe(true);
    expect(
      (await db.notificationSetting.findUniqueOrThrow({ where: { userId: user.id } }))
        .telegramCodeAttempts
    ).toBe(5);
    expect((await post({ channel: 'telegram-verify', code })).status).toBe(400);
  });

  it('still takes the right code on the fifth guess', async () => {
    signedInAs(await createUser());
    await post({ channel: 'telegram', telegramChatId: CHAT });
    const code = codeFrom(sent[0]);
    const wrong = code === '000000' ? '000001' : '000000';

    for (let attempt = 0; attempt < 4; attempt++) {
      await post({ channel: 'telegram-verify', code: wrong });
    }

    expect((await post({ channel: 'telegram-verify', code })).status).toBe(200);
  });
});

// The test database is built from the schema, so the statement that carries
// existing chats over is run here straight from the migration file.
describe('chats saved before a code was required', () => {
  it('carries over a chat that was switched on and named by one account only', async () => {
    const [enabled, disabled, sharedA, sharedB, none] = await Promise.all(
      Array.from({ length: 5 }, () => createUser())
    );
    await db.notificationSetting.createMany({
      data: [
        { userId: enabled.id, telegramChatId: '111', telegramEnabled: true },
        { userId: disabled.id, telegramChatId: '222', telegramEnabled: false },
        { userId: sharedA.id, telegramChatId: '333', telegramEnabled: true },
        { userId: sharedB.id, telegramChatId: '333', telegramEnabled: false },
        { userId: none.id, telegramChatId: null, telegramEnabled: false },
      ],
    });
    const migration = readFileSync(
      path.join(
        process.cwd(),
        'prisma/migrations/20261217140000_telegram_chat_verification/migration.sql'
      ),
      'utf8'
    );

    await db.$executeRawUnsafe(
      migration.slice(migration.indexOf('UPDATE "notification_settings"'))
    );

    const verified = Object.fromEntries(
      (await db.notificationSetting.findMany()).map((row) => [
        row.userId,
        row.telegramVerifiedChatId,
      ])
    );
    expect(verified).toEqual({
      [enabled.id]: '111',
      [disabled.id]: null,
      [sharedA.id]: null,
      [sharedB.id]: null,
      [none.id]: null,
    });
  });
});

describe('using a Telegram chat', () => {
  it('cannot be switched on for a chat that was never proven', async () => {
    const user = await createUser();
    signedInAs(user);

    const response = await save({ telegramChatId: CHAT, telegramEnabled: true });

    expect(response.status).toBe(400);
    expect(await readError(response)).toContain('Verify this Chat ID');
    expect(await db.notificationSetting.count()).toBe(0);
  });

  it('can be switched on once proven, and not for a different id afterwards', async () => {
    const user = await createUser();
    signedInAs(user);
    await verify();

    expect((await save({ telegramChatId: CHAT, telegramEnabled: true })).status).toBe(200);
    expect((await save({ telegramChatId: OTHER_CHAT, telegramEnabled: true })).status).toBe(400);
    expect(
      (await db.notificationSetting.findUniqueOrThrow({ where: { userId: user.id } }))
        .telegramChatId
    ).toBe(CHAT);
  });

  it('sends the test message only to the proven chat', async () => {
    signedInAs(await createUser());
    await verify();
    sent.length = 0;

    const response = await post({ channel: 'telegram', telegramChatId: CHAT });

    expect((await readData(response)).message).toBe('Test message sent to Telegram');
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain('notifications connected');
  });

  it('never returns the pending code fields from the settings endpoints', async () => {
    signedInAs(await createUser());
    await post({ channel: 'telegram', telegramChatId: CHAT });

    const read = await readData(await callRoute(GET, apiRequest('/api/settings/notifications')));
    const saved = await readData(await save({ telegramChatId: CHAT, telegramEnabled: false }));

    for (const body of [read, saved]) {
      expect(Object.keys(body).filter((key) => key.startsWith('telegramCode'))).toEqual([]);
    }
  });
});
