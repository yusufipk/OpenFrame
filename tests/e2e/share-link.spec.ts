// Share links: the owner creates one, a stranger opens it, and an expired one is
// refused.
//
// Accessibility findings this spec has to work around, reported rather than
// hidden: neither the guest-name input (components/video-page/guest-name-gate.tsx)
// nor the password input (components/share-link-unlock.tsx) has a label, an
// aria-label or an id, and a password input has no ARIA role at all, so there is
// no getByRole route to either. They are located by placeholder here.
import sharp from 'sharp';
import { test, expect, anonTest } from './fixtures';

test('a signed-in reviewer can forward the address bar URL to a new guest', async ({
  page,
  browser,
  seed,
}) => {
  const owner = await seed.user();
  const seeded = await seed.version(owner);
  const link = await seed.shareLink({
    projectId: seeded.project.id,
    videoId: seeded.videoId,
    permission: 'COMMENT',
  });
  let sessionPosts = 0;
  page.on('request', (request) => {
    if (
      request.method() === 'POST' &&
      new URL(request.url()).pathname === `/watch/${seeded.videoId}/session`
    ) {
      sessionPosts++;
    }
  });
  await page.goto(`/s/${link.token}`);
  await expect(page.getByPlaceholder('Add a comment...')).toBeVisible();
  expect(sessionPosts).toBe(1);
  const forwarded = page.url();
  await page.reload();
  await expect(page.getByPlaceholder('Add a comment...')).toBeVisible();
  expect(sessionPosts).toBe(1);

  // Old bookmarks in a browser that already opened the link are shareable too.
  await page.goto(`/watch/${seeded.videoId}`);
  await expect(page).toHaveURL(forwarded);
  await expect(page.getByPlaceholder('Add a comment...')).toBeVisible();
  expect(sessionPosts).toBe(1);

  const recipient = await browser.newContext({ storageState: undefined });
  try {
    const guest = await recipient.newPage();
    await guest.goto(`/watch/${seeded.videoId}`);
    await expect(guest.getByText('Video not found or access denied')).toBeVisible();
    await guest.goto(forwarded);
    await guest.getByPlaceholder('Your name').fill('Second Reviewer');
    await guest.getByRole('button', { name: 'Continue' }).click();
    await expect(guest.getByPlaceholder('Add a comment...')).toBeVisible();
    expect(new URL(guest.url()).pathname).toBe(`/s/${link.token}`);
  } finally {
    await recipient.close();
  }
});

test('the owner creates a review link and a stranger opens it through the guest gate', async ({
  page,
  browser,
  seed,
  seededUser,
}) => {
  const seeded = await seed.version(seededUser, { title: `Shared Video ${Date.now()}` });

  await page.goto(`/projects/${seeded.project.id}/videos/${seeded.videoId}/share`);

  // The page is identified by its create control rather than by the card title
  // "Share Video For Review": that title is server-rendered, and while the
  // streamed markup is being swapped into place there are briefly two copies of
  // it in the document (one still hidden), which is a strict-mode violation
  // waiting to happen. The button is rendered only by the client, after the
  // link settings have loaded, so there is only ever one of it, and waiting for
  // it also means the fetch behind "Loading link settings..." has finished.
  const createLink = page.getByRole('button', { name: 'Create Review Link' });
  await expect(createLink).toBeVisible();
  await createLink.click();

  const linkField = page.locator('input[readonly]');
  await expect(linkField).toBeVisible();
  const shareUrl = await linkField.inputValue();
  expect(new URL(shareUrl).pathname).toMatch(/^\/s\/[A-Za-z0-9_-]{16}$/);
  expect(new URL(shareUrl).search).toBe('');
  await expect(page.getByText('No opens recorded yet')).toBeVisible();
  await expect(page.getByText(/Shows recorded page opens/)).toHaveCount(0);

  // A stranger, in a context with no session at all.
  //
  // `storageState: undefined` is load-bearing. Playwright Test feeds the test's
  // own context options into `browser.newContext()`, and this file's `test`
  // fixture sets `storageState` to the seeded owner's session, so a bare
  // `newContext()` opens the share link as the owner: `/api/watch/:id` then
  // answers `isAuthenticated: true`, `isGuest` is false in
  // components/video-page-content.tsx, and the guest gate is skipped.
  const guestContext = await browser.newContext({ storageState: undefined });
  try {
    const guestPage = await guestContext.newPage();
    const recordedOpen = guestPage.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === `/api/watch/${seeded.videoId}/open` &&
        response.request().method() === 'POST'
    );
    await guestPage.goto(shareUrl);

    // Guest name gate: no account, so the visitor has to say who they are.
    await expect(guestPage.getByRole('heading', { name: 'Welcome to OpenFrame' })).toBeVisible();
    await guestPage.getByPlaceholder('Your name').fill('Passing Reviewer');
    await guestPage.getByRole('button', { name: 'Continue' }).click();

    // The permission level on a link created through this UI is COMMENT, so the
    // guest gets a comment composer, not a read-only page.
    await expect(guestPage.getByPlaceholder('Add a comment...')).toBeVisible();
    await expect(guestPage).toHaveURL(shareUrl);
    const openResponse = await recordedOpen;
    expect(openResponse.status()).toBe(200);
    expect(await openResponse.json()).toMatchObject({ data: { recorded: true } });
    await page.getByRole('button', { name: 'Refresh activity' }).click();
    await expect(page.getByText('First recorded open')).toBeVisible();
    await expect(page.getByText('Last recorded open')).toBeVisible();
    await expect(page.locator('time[datetime]')).toHaveCount(2);
    await page.getByRole('button', { name: 'Regenerate Link' }).click();
    await expect(page.getByText('No opens recorded yet')).toBeVisible();
    await expect(page.locator('time[datetime]')).toHaveCount(0);
    await expect(linkField).not.toHaveValue(shareUrl);
    await guestPage.goto(`/watch/${seeded.videoId}`);
    await expect(guestPage.getByText('Video not found or access denied')).toBeVisible();
  } finally {
    await guestContext.close();
  }
});

test('a password on the link puts an unlock form in front of the video', async ({
  page,
  browser,
  seed,
  seededUser,
}) => {
  const seeded = await seed.version(seededUser);

  await page.goto(`/projects/${seeded.project.id}/videos/${seeded.videoId}/share`);
  await page.getByRole('button', { name: 'Create Review Link' }).click();
  await expect(page.locator('input[readonly]')).toBeVisible();

  // Setting a password rotates the token, so read the URL only afterwards.
  await page.locator('input[type="password"]').fill('share-secret-123');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Remove' })).toBeVisible();

  const shareUrl = await page.locator('input[readonly]').inputValue();

  // Anonymous on purpose; see the note in the first test about why the
  // `storageState` override is required here.
  const guestContext = await browser.newContext({ storageState: undefined });
  try {
    const guestPage = await guestContext.newPage();
    await guestPage.goto(shareUrl);

    await expect(guestPage).toHaveURL(/unlock=1$/);
    await expect(guestPage.getByRole('heading', { name: 'Password Required' })).toBeVisible();

    // Wrong password first, so the assertion below is about the password and not
    // about the form merely existing.
    await guestPage.locator('input[type="password"]').fill('not-the-password');
    await guestPage.getByRole('button', { name: 'Continue' }).click();
    await expect(guestPage.getByText('Invalid password')).toBeVisible();

    await guestPage.locator('input[type="password"]').fill('share-secret-123');
    await guestPage.getByRole('button', { name: 'Continue' }).click();

    await expect(guestPage).toHaveURL(new RegExp(`/watch/${seeded.videoId}$`));
    await guestPage.getByPlaceholder('Your name').fill('Unlocked Reviewer');
    await guestPage.getByRole('button', { name: 'Continue' }).click();
    await expect(guestPage.getByPlaceholder('Add a comment...')).toBeVisible();
  } finally {
    await guestContext.close();
  }
});

// The UI has no expiry control at all (permission and expiresAt are fixed
// server-side), so the expired row is seeded directly. That is the only way to
// cover the branch, and it is a gap worth knowing about: an expiring link cannot
// be created through the product.
anonTest('an expired share link is refused', async ({ page, seed }) => {
  const owner = await seed.user();
  const seeded = await seed.version(owner);
  const link = await seed.shareLink({
    projectId: seeded.project.id,
    videoId: seeded.videoId,
    expiresAt: new Date(Date.now() - 60 * 60 * 1000),
  });

  await page.goto(`/watch/${seeded.videoId}?shareToken=${link.token}`);

  await expect(page.getByText('Share session is invalid')).toBeVisible();
  await expect(page.getByPlaceholder('Add a comment...')).toHaveCount(0);
});

anonTest('a legacy watch link tolerates spaces around the token', async ({ page, seed }) => {
  const owner = await seed.user();
  const seeded = await seed.version(owner);
  const token = '1234567890abcdefghijklmnopqrstuv';
  await seed.shareLink({ projectId: seeded.project.id, videoId: seeded.videoId, token });

  const recordedOpen = page.waitForResponse(`/api/watch/${seeded.videoId}/open`);
  await page.goto(`/watch/${seeded.videoId}?shareToken=%20${token}%20`);

  await expect(page).toHaveURL(`/s/${token}`);
  await expect(page.getByRole('heading', { name: 'Welcome to OpenFrame' })).toBeVisible();
  const response = await recordedOpen;
  expect(response.status()).toBe(200);
  expect(await response.request().headerValue('referer')).toBe(`${new URL(page.url()).origin}/`);
});

test('a crawler sees the selected thumbnail without starting a review', async ({
  page,
  seed,
  seededUser,
  playwright,
}, testInfo) => {
  const seeded = await seed.version(seededUser, { title: 'Harbor at dawn' });
  await page.goto(`/projects/${seeded.project.id}/videos/${seeded.videoId}/share`);
  await page.getByRole('button', { name: 'Create Review Link' }).click();
  const field = page.locator('input[readonly]');
  const url = await field.inputValue();
  const visitor = await playwright.request.newContext({ userAgent: 'Twitterbot/1.0' });
  try {
    const cardImage = async () => {
      const html = await (await visitor.get(url)).text();
      const head = html.split('</head>')[0];
      expect(head).toContain('property="og:title" content="Harbor at dawn"');
      const image = head.match(/property="og:image" content="([^"]+)"/)?.[1];
      expect(image).toMatch(/^https?:\/\//);
      expect(head).toContain(`name="twitter:image" content="${image}"`);
      return image!;
    };
    const automatic = await cardImage();
    const redirect = await visitor.get(automatic, { maxRedirects: 0 });
    expect(redirect.status()).toBe(302);
    expect(redirect.headers().location).toBe(
      'https://img.youtube.com/vi/dQw4w9WgXcQ/hqdefault.jpg'
    );
    const png = await sharp(
      Buffer.from(
        '<svg width="640" height="360" xmlns="http://www.w3.org/2000/svg"><rect width="640" height="360" fill="#ffad70"/><circle cx="385" cy="177" r="78" fill="#fff3bd"/><path d="M0 130L245 220L640 145V360H0Z" fill="#346776"/><path d="M0 245L640 222V360H0Z" fill="#183447"/></svg>'
      )
    )
      .png()
      .toBuffer();
    await page
      .getByLabel('Upload thumbnail')
      .setInputFiles({ name: 'harbor.png', mimeType: 'image/png', buffer: png });
    const reset = page.getByRole('button', { name: 'Use video thumbnail' });
    await expect(reset).toBeVisible();
    await page.reload();
    await expect(reset).toBeVisible();
    await expect(page.getByAltText('Review link thumbnail')).toHaveJSProperty('naturalWidth', 640);
    const custom = await cardImage();
    expect(custom).not.toBe(automatic);
    const response = await visitor.get(custom);
    expect(response.status()).toBe(200);
    expect(response.headers()['content-type']).toBe('image/jpeg');
    expect(await sharp(await response.body()).metadata()).toMatchObject({
      width: 640,
      height: 360,
    });
    await page.getByRole('button', { name: 'Refresh activity' }).click();
    await expect(page.getByText('No opens recorded yet')).toBeVisible();
    await expect(page.getByAltText('Review link thumbnail')).toHaveJSProperty('naturalWidth', 640);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 1000 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width
      );
      await page.screenshot({ path: testInfo.outputPath(`share-${width}.png`), fullPage: true });
    }
    await reset.click();
    await expect(reset).toHaveCount(0);
    expect(await cardImage()).toBe(automatic);
    expect((await visitor.get(custom)).status()).toBe(404);
  } finally {
    await visitor.dispose();
  }
});
