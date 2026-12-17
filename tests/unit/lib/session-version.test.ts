import { createRequire } from 'node:module';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearSessionCookies,
  DUMMY_PASSWORD_HASH,
  isCurrentSession,
  mentionsSessionCookie,
  readSessionCookieState,
  sessionCookieNames,
} from '@/lib/auth';

// The parser Auth.js reads the Cookie header with. It is not one of the
// package's public entry points, so it is reached by path, from the copy of
// @auth/core that next-auth itself resolves.
const requireFromHere = createRequire(import.meta.url);
const requireFromNextAuth = createRequire(requireFromHere.resolve('next-auth'));
const { parse: parseAsAuthJs } = (await import(
  path.join(path.dirname(requireFromNextAuth.resolve('@auth/core')), 'lib/vendored/cookie.js')
)) as { parse: (header: string) => Record<string, string | undefined> };

vi.mock('@/lib/db', () => ({ db: {} }));

// The request the sign-in callback runs in: its Cookie header, and the cookies
// the response is told to set.
const request = vi.hoisted(() => ({
  cookieHeader: '' as string | null,
  expired: [] as Array<{ name: string; value: string; options: Record<string, unknown> }>,
}));
vi.mock('next/headers', () => ({
  headers: async () => {
    if (request.cookieHeader === null) throw new Error('called outside a request');
    return new Headers(request.cookieHeader ? { cookie: request.cookieHeader } : {});
  },
  cookies: async () => ({
    set: (name: string, value: string, options: Record<string, unknown>) =>
      request.expired.push({ name, value, options }),
  }),
}));

describe('session versions', () => {
  it('keeps pre-deployment sessions only until the first password change', () => {
    expect(isCurrentSession({ sessionVersion: 0 }, undefined)).toBe(true);
    expect(isCurrentSession({ sessionVersion: 1 }, undefined)).toBe(false);
  });

  it('requires a matching version and an existing account', () => {
    expect(isCurrentSession({ sessionVersion: 2 }, 2)).toBe(true);
    expect(isCurrentSession({ sessionVersion: 2 }, 1)).toBe(false);
    expect(isCurrentSession(null, 0)).toBe(false);
    expect(isCurrentSession(null, undefined)).toBe(false);
  });
});

// A sign-in for an address with no account compares against this hash so it
// costs the same as a real one. bcryptjs skips the work entirely for a string
// that is not a full 60-character hash, which is what the old placeholder was.
describe('the placeholder password hash', () => {
  it('is a complete bcrypt hash at the cost real passwords are stored with', () => {
    expect(DUMMY_PASSWORD_HASH).toHaveLength(60);
    expect(bcrypt.getRounds(DUMMY_PASSWORD_HASH)).toBe(12);
  });

  it('makes bcrypt do the work and matches nothing a caller can send', async () => {
    const started = performance.now();
    const matched = await bcrypt.compare('any password at all', DUMMY_PASSWORD_HASH);
    const elapsed = performance.now() - started;

    expect(matched).toBe(false);
    // A malformed hash returns in well under a millisecond.
    expect(elapsed).toBeGreaterThan(20);
  });
});

// The sign-in callback has to know whether Auth.js is about to read a session
// from the request. Auth.js parses the Cookie header with its own parser, so the
// check is held against that parser here: every header it reads a session from
// has to count, including the ones written so that two parsers disagree.
function authJsReadsASession(cookieHeader: string): boolean {
  return Object.entries(parseAsAuthJs(cookieHeader)).some(
    ([name, value]) =>
      (name.startsWith('authjs.session-token') ||
        name.startsWith('__Secure-authjs.session-token')) &&
      Boolean(value)
  );
}

describe('recognising a session in the Cookie header', () => {
  it.each([
    ['the plain cookie', 'authjs.session-token=jwt'],
    ['the secure cookie', '__Secure-authjs.session-token=jwt'],
    ['a chunked cookie', 'authjs.session-token.0=jw; authjs.session-token.1=t'],
    ['a cookie among others', 'theme=dark; __Secure-authjs.session-token=jwt; lang=tr'],
    ['a name sent again with no value', 'authjs.session-token=jwt; authjs.session-token='],
    [
      'a secure name sent again with no value',
      '__Secure-authjs.session-token=jwt; __Secure-authjs.session-token=',
    ],
    ['a chunk sent again with no value', 'authjs.session-token.0=jwt; authjs.session-token.0='],
    ['a tab in front of the name', 'theme=dark;\t__Secure-authjs.session-token=jwt'],
    ['spaces in front of the name', 'theme=dark;    authjs.session-token=jwt'],
    ['a space before the equals sign', 'authjs.session-token =jwt'],
    ['a pair with no name in front', '=x; authjs.session-token=jwt'],
    ['a bare word in front', 'theme; authjs.session-token=jwt'],
    ['a quoted value', 'authjs.session-token="jwt"'],
  ])('counts %s, which Auth.js reads as a session', (_label, header) => {
    expect(authJsReadsASession(header)).toBe(true);
    expect(mentionsSessionCookie(header)).toBe(true);
  });

  it.each([
    ['no cookies', ''],
    ['the other Auth.js cookies', 'authjs.csrf-token=a; authjs.callback-url=b'],
    ['a guest identity', 'openframe_guest_identity=abc; theme=dark'],
    // A link can put any text into the callback cookie's value. That must not
    // make a signed-out browser look signed in.
    [
      'the name inside another cookie’s value',
      'authjs.callback-url=https%3A%2F%2Fapp.example%2Fdashboard%3Fauthjs.session-token',
    ],
    ['the name after another cookie’s equals sign', 'theme=authjs.session-token=jwt'],
    ['the name with no equals sign after it', 'theme=dark; authjs.session-token'],
    ['another application’s cookie', 'xauthjs.session-token=jwt; AUTHJS.SESSION-TOKEN=jwt'],
  ])('does not count %s', (_label, header) => {
    expect(authJsReadsASession(header)).toBe(false);
    expect(mentionsSessionCookie(header)).toBe(false);
  });

  // Headers built at random from the pieces an attacker would combine. Whenever
  // the Auth.js parser finds a session in one, the check has to find it too.
  it('never misses a session the Auth.js parser finds', () => {
    const pieces = [
      'authjs.session-token',
      '__Secure-',
      '.0',
      '=',
      '=',
      ';',
      ';',
      ' ',
      '\t',
      '"',
      'jwt',
      'theme',
      '%3D',
      '%3B',
      ',',
    ];
    let seed = 20261217;
    const next = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed;
    };
    let sessions = 0;
    for (let sample = 0; sample < 50000; sample++) {
      let header = '';
      for (let length = 2 + (next() % 12); length > 0; length--) {
        header += pieces[next() % pieces.length];
      }
      if (!authJsReadsASession(header)) continue;
      sessions++;
      expect(mentionsSessionCookie(header), JSON.stringify(header)).toBe(true);
    }
    // The generator has to produce real sessions for the loop to mean anything.
    expect(sessions).toBeGreaterThan(500);
  });

  it('names every session cookie in the header once, for expiring them', () => {
    expect(
      sessionCookieNames(
        'theme=dark; authjs.session-token.0=a; authjs.session-token.1=b;\t__Secure-authjs.session-token=c; authjs.session-token.0=; authjs.csrf-token=d'
      )
    ).toEqual([
      'authjs.session-token.0',
      'authjs.session-token.1',
      '__Secure-authjs.session-token',
    ]);
    expect(sessionCookieNames('')).toEqual([]);
  });
});

describe('reading the session at an OAuth callback', () => {
  const live = vi.fn(async () => true);
  const stale = vi.fn(async () => false);

  beforeEach(() => {
    request.cookieHeader = '';
    request.expired.length = 0;
    live.mockClear();
    stale.mockClear();
  });

  it('reports no session, and does not look one up, when the header names none', async () => {
    request.cookieHeader = 'theme=dark; authjs.csrf-token=a';

    expect(await readSessionCookieState(live)).toEqual({ state: 'none', names: [] });
    expect(live).not.toHaveBeenCalled();
  });

  it('tells a live session from one that no longer passes', async () => {
    request.cookieHeader = '__Secure-authjs.session-token=jwt';

    expect((await readSessionCookieState(live))?.state).toBe('live');
    expect((await readSessionCookieState(stale))?.state).toBe('stale');
  });

  it.each([
    ['sent again with no value', 'authjs.session-token=jwt; authjs.session-token='],
    ['behind a tab', 'theme=dark;\t__Secure-authjs.session-token=jwt'],
  ])('never reports no session for a cookie %s', async (_label, header) => {
    request.cookieHeader = header;

    expect((await readSessionCookieState(stale))?.state).toBe('stale');
    expect(stale).toHaveBeenCalledOnce();
  });

  // A link can put any text into the callback cookie. A browser that follows one
  // and signs in is signed out, and has to be treated as such.
  it('reports no session when the name only appears in another cookie’s value', async () => {
    request.cookieHeader =
      '__Secure-authjs.callback-url=https%3A%2F%2Fapp.example%2Fdashboard%3Fauthjs.session-token';

    expect(await readSessionCookieState(stale)).toEqual({ state: 'none', names: [] });
    expect(stale).not.toHaveBeenCalled();
  });

  it('hands back every chunk of a stale session for expiring', async () => {
    request.cookieHeader = 'authjs.session-token.0=a; authjs.session-token.1=b; theme=dark';

    expect(await readSessionCookieState(stale)).toEqual({
      state: 'stale',
      names: ['authjs.session-token.0', 'authjs.session-token.1'],
    });
  });

  it('gives no answer at all when the request cannot be read', async () => {
    request.cookieHeader = null;

    expect(await readSessionCookieState(live)).toBeNull();
    expect(live).not.toHaveBeenCalled();
  });

  it('expires each cookie it is given, the secure ones as secure', async () => {
    await clearSessionCookies(['authjs.session-token.0', '__Secure-authjs.session-token']);

    expect(request.expired.map(({ name, value }) => ({ name, value }))).toEqual([
      { name: 'authjs.session-token.0', value: '' },
      { name: '__Secure-authjs.session-token', value: '' },
    ]);
    expect(request.expired.map(({ options }) => [options.maxAge, options.secure])).toEqual([
      [0, false],
      [0, true],
    ]);
  });
});
