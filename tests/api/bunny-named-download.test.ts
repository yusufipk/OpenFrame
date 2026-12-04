/**
 * GET /api/versions/[versionId]/download with Bunny named downloads switched on.
 *
 * The CDN is a boundary here: every fetch the route makes (the availability probe
 * and the HEAD that sizes the egress record) answers with a QuickTime file. What
 * is asserted is the redirect the browser follows, because the CDN builds the
 * Content-Disposition header from its `fn` parameter.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as downloadVersion } from '@/app/api/versions/[versionId]/download/route';
import { computeBunnyToken } from '@/lib/bunny-cdn-token';
import { apiRequest, callRoute, readData } from '../helpers/request';
import { signedInAs } from '../helpers/session';
import { createVersion, createVideo, nextSeq, seedProject } from '../factories';

const CDN_HOST = 'vz-test.b-cdn.net';
const TOKEN_KEY = 'test-pull-zone-key';

beforeEach(() => {
  vi.stubEnv('BUNNY_CDN_URL', `https://${CDN_HOST}`);
  vi.stubEnv('BUNNY_CDN_TOKEN_KEY', TOKEN_KEY);
  vi.stubEnv('OPENFRAME_ENABLE_BUNNY_NAMED_DOWNLOADS', 'true');
  vi.stubGlobal(
    'fetch',
    vi.fn(() =>
      Promise.resolve(
        new Response(null, {
          status: 200,
          headers: { 'content-type': 'video/quicktime', 'content-length': '4096' },
        })
      )
    )
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function seedBunnyVersion() {
  const { owner, project } = await seedProject({ visibility: 'PRIVATE', allowDownloads: true });
  const guid = `c5b49497-6911-46f2-b17b-${String(nextSeq()).padStart(12, '0')}`;
  const video = await createVideo({ projectId: project.id, title: 'Magi 2 İlk Video' });
  const version = await createVersion({
    videoParentId: video.id,
    versionNumber: 3,
    versionLabel: '1.1 v3',
    providerId: 'bunny',
    providerVideoId: guid,
    originalUrl: `https://iframe.mediadelivery.net/embed/1/${guid}`,
  });
  signedInAs(owner);
  return { version, guid };
}

function redirectTarget(response: Response): URL {
  expect(response.status).toBe(302);
  return new URL(response.headers.get('location') ?? '');
}

describe('GET /api/versions/[versionId]/download with named downloads', () => {
  it('tells the client the browser can take the download', async () => {
    const { version } = await seedBunnyVersion();

    const response = await callRoute(
      downloadVersion,
      apiRequest(`/api/versions/${version.id}/download?source=original&prepare=1`),
      { versionId: version.id }
    );

    expect(response.status).toBe(200);
    expect(await readData(response)).toMatchObject({ namedDownload: true });
  });

  it('redirects to the original with the version name and the real extension signed in', async () => {
    const { version, guid } = await seedBunnyVersion();

    const target = redirectTarget(
      await callRoute(
        downloadVersion,
        apiRequest(`/api/versions/${version.id}/download?source=original`),
        { versionId: version.id }
      )
    );

    expect(target.host).toBe(CDN_HOST);
    expect(target.pathname).toBe(`/${guid}/original`);
    const fn = target.searchParams.get('fn');
    expect(fn).toBe('Magi%202%20%C4%B0lk%20Video%201.1%20v3.mov');
    expect(target.searchParams.get('token_ignore_params')).toBeNull();
    const expires = Number(target.searchParams.get('expires'));
    expect(target.searchParams.get('token')).toBe(
      computeBunnyToken(TOKEN_KEY, `/${guid}/original`, expires, { fn: fn ?? '' })
    );
  });

  it('uses the stem the caller asked for but never its extension', async () => {
    const { version } = await seedBunnyVersion();

    const target = redirectTarget(
      await callRoute(
        downloadVersion,
        apiRequest(`/api/versions/${version.id}/download?source=original&name=invoice.exe`),
        { versionId: version.id }
      )
    );

    expect(target.searchParams.get('fn')).toBe('invoice.exe.mov');
  });

  it('keeps the plain redirect while the flag is off', async () => {
    vi.stubEnv('OPENFRAME_ENABLE_BUNNY_NAMED_DOWNLOADS', 'false');
    const { version } = await seedBunnyVersion();

    const target = redirectTarget(
      await callRoute(
        downloadVersion,
        apiRequest(`/api/versions/${version.id}/download?source=original`),
        { versionId: version.id }
      )
    );

    expect(target.searchParams.get('fn')).toBeNull();
    expect(target.searchParams.get('token_ignore_params')).toBe('true');
  });
});
