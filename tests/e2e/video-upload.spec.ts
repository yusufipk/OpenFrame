// The direct upload path, end to end: the browser presigns against the app,
// PUTs the bytes straight at MinIO, and the app finalises the version.
//
// This needs the `e2e` compose profile up (minio-test plus its bucket) and the
// R2_* variables from playwright.config.ts. Without them
// isDirectFileUploadEnabled() is false and the `Direct Upload` tab is not
// rendered at all, so the first assertion below fails loudly rather than
// silently testing nothing.
//
// Note on TESTING.md section 6: it says to upload "through the drag-drop
// uploader". The uploader on the dashboard and project pages
// (components/video-drag-drop-uploader.tsx) has no <input type="file"> at all,
// only window-level drop listeners, so setInputFiles cannot reach it. The real
// upload form is /projects/{id}/videos/new, which does have a file input, and
// that is what this spec drives.
import path from 'node:path';
import { db } from '@/lib/db';
import { test, expect } from './fixtures';
import { REPO_ROOT } from '../helpers/env';

const SAMPLE_VIDEO = path.join(REPO_ROOT, 'tests', 'fixtures', 'sample.mp4');

// The upload is three network round trips plus a MinIO PUT, and `next build`
// output is cold on the first hit of each route.
test.setTimeout(120_000);

test('a video file is uploaded to object storage and a second version is added', async ({
  page,
  seed,
  seededUser,
}) => {
  const { project } = await seed.project(seededUser);
  const tag = await db.commentTag.create({
    data: { projectId: project.id, name: 'Review cut', color: '#123456' },
  });
  const title = `Uploaded Video ${Date.now()}`;

  await page.goto(`/projects/${project.id}/videos/new`);
  // `CardTitle` renders a <div>, so the page is identified by its tab strip.
  await expect(page.getByRole('tab', { name: 'Paste URL' })).toBeVisible();

  // Present only when the app resolved a direct upload provider.
  const directUploadTab = page.getByRole('tab', { name: 'Direct Upload' });
  await expect(directUploadTab).toBeVisible();
  // The form opens on Direct Upload, so no click is needed to reach the file input.
  await expect(directUploadTab).toHaveAttribute('aria-selected', 'true');

  await page.getByLabel('Files').setInputFiles(SAMPLE_VIDEO);
  await expect(page.getByText('sample.mp4')).toBeVisible();

  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let releaseSave!: () => void;
  const saving = new Promise<void>((resolve) => {
    releaseSave = resolve;
  });
  let saves = 0;
  let puts = 0;
  await page.route('**/*', async (route) => {
    if (
      route.request().method() === 'POST' &&
      new URL(route.request().url()).pathname === `/api/projects/${project.id}/videos`
    ) {
      saves++;
      await saving;
    }
    if (route.request().method() === 'PUT') {
      puts++;
      await held;
    }
    await route.continue();
  });
  await page.getByLabel('Title').fill(title);
  await page.getByRole('button', { name: 'Add Video', exact: true }).click();

  try {
    await expect.poll(() => puts).toBeGreaterThan(0);
    const preview = page.getByLabel('Local preview');
    await expect(preview).toBeVisible();
    await expect(preview).toHaveAttribute('src', /^blob:/);
    await expect(preview).not.toHaveAttribute('controls');
    const review = page.getByRole('dialog', { name: 'sample.mp4' });
    await expect(review.getByTitle('Toggle frame step mode')).toBeVisible();
    await expect(review.getByRole('button', { name: 'Loop playback' })).toBeVisible();
    await expect
      .poll(() => preview.evaluate((el) => (el as HTMLVideoElement).readyState))
      .toBeGreaterThan(0);
    await page.keyboard.press('Space');
    await expect
      .poll(() => preview.evaluate((el) => (el as HTMLVideoElement).currentTime))
      .toBeGreaterThan(0);
    await page.keyboard.press('Space');
    await expect(preview).toHaveJSProperty('paused', true);
    await expect(review.getByText(/^Uploading/)).toBeVisible();
    await expect(review.getByRole('button', { name: 'Create & upload' })).toHaveCount(0);
    await review.getByRole('button', { name: 'Set In', exact: true }).click();
    await preview.evaluate(
      (el) =>
        new Promise<void>((resolve) => {
          el.addEventListener('seeked', () => resolve(), { once: true });
          (el as HTMLVideoElement).currentTime = 1.5;
        })
    );
    await expect(review.getByRole('button', { name: 'Set Out', exact: true })).toBeVisible();
    await review.getByRole('button', { name: 'Set Out', exact: true }).click();
    await review.getByTitle('Select tag').click();
    await page.getByRole('menuitem', { name: /Review cut/ }).click();
    await review.getByTitle('Draw annotation on video').click();
    const canvas = review.getByLabel('Annotation canvas', { exact: true });
    await review.getByRole('button', { name: 'Green', exact: true }).click();
    const bounds = await canvas.boundingBox();
    if (!bounds) throw new Error('Missing annotation surface');
    await page.mouse.move(bounds.x + bounds.width * 0.3, bounds.y + bounds.height * 0.3);
    await page.mouse.down();
    await page.mouse.move(bounds.x + bounds.width * 0.7, bounds.y + bounds.height * 0.6, {
      steps: 8,
    });
    await page.mouse.up();
    await expect(canvas.locator('path')).toHaveCount(1);
    await expect(review.getByRole('button', { name: 'Add comment' })).toBeEnabled();
    await review.getByPlaceholder('Add a comment...').fill('Trim the opening shot');
    await review.getByRole('button', { name: 'Add comment' }).click();
    await expect(review.getByText('Trim the opening shot')).toBeVisible();
    await expect(review.getByTitle('Jump to this timestamp')).toBeVisible();
    await expect(review.getByText('Annotated', { exact: true })).toBeVisible();
    await expect(review.getByTitle('Record voice comment')).toBeVisible();
    const chooser = page.waitForEvent('filechooser');
    await review.getByTitle(/Attach images/).click();
    await (
      await chooser
    ).setFiles({
      name: 'frame.png',
      mimeType: 'image/png',
      buffer: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
        'base64'
      ),
    });
    await expect(review.getByAltText('Preview 1')).toBeVisible();
    await review.getByPlaceholder('Add a comment...').fill('See reference');
    await review.getByRole('button', { name: 'Add comment' }).click();
    await expect(review.getByRole('button', { name: 'Open image preview' })).toBeVisible();
    await review
      .getByRole('button', { name: 'Open image preview' })
      .locator('../..')
      .getByRole('button', { name: 'Reply', exact: true })
      .click();
    const reply = review.getByPlaceholder('Write a reply...');
    await reply.fill('Check contrast');
    await reply.press('Control+Enter');
    await expect(review.getByText('Check contrast')).toBeVisible();
    expect(await db.comment.count({ where: { authorId: seededUser.id } })).toBe(0);
    await review.getByPlaceholder('Add a comment...').fill('Draft for later');
    await review.getByRole('button', { name: 'Back to upload' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Back to upload' }).click();
    await page.getByRole('button', { name: 'Review upload' }).click();
    await expect(review.getByText('Trim the opening shot')).toBeVisible();
  } finally {
    release();
  }

  try {
    await expect.poll(() => saves).toBe(1);
    await expect(page.getByText('Saving video and comments…', { exact: true })).toBeVisible();
    await expect(page.getByPlaceholder('Add a comment...')).toBeDisabled();
    await expect(page.getByText('Upload complete', { exact: true })).toHaveCount(0);
  } finally {
    releaseSave();
  }
  await expect(page).toHaveURL(new RegExp(`/projects/${project.id}/videos/(?!new$)[^/]+$`), {
    timeout: 90000,
  });
  await expect(page.getByPlaceholder('Add a comment...')).toHaveValue('Draft for later');
  await page.reload();
  await expect(page.getByText('Trim the opening shot').first()).toBeVisible();
  await expect(page.getByText('Draft for later', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Check contrast')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Open image preview' })).toBeVisible();
  const note = await db.comment.findFirstOrThrow({
    where: { authorId: seededUser.id, content: 'Trim the opening shot' },
  });
  expect(JSON.parse(note.annotationData!)).toEqual([expect.objectContaining({ color: '#34C759' })]);
  expect(note.timestampEnd).toBeGreaterThan(note.timestamp);
  expect(note.tagId).toBe(tag.id);
  const image = await db.comment.findFirstOrThrow({
    where: { versionId: note.versionId, content: 'See reference' },
    include: { replies: true, images: true },
  });
  expect(image.images[0].url).toMatch(/^\/api\/upload\/image\//);
  expect(image.replies.map((r) => r.content)).toEqual(['Check contrast']);

  // --- second version ------------------------------------------------------

  // One version so far, so there is nothing to compare against yet.
  await expect(page.getByText('v1', { exact: true })).toBeVisible();
  const moreActions = page.getByRole('button', { name: 'More actions' });
  await moreActions.click();
  await expect(page.getByRole('menuitem', { name: 'Request Approval' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Compare' })).toHaveCount(0);
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: 'New Version' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'Add New Version' })).toBeVisible();

  await dialog.getByRole('tab', { name: 'Upload File' }).click();
  await dialog.getByLabel('Video File').setInputFiles(SAMPLE_VIDEO);
  // Located by placeholder, not by label: the "Version Label (optional)" <Label>
  // in components/video-page/version-actions-dialog.tsx has no htmlFor and the
  // <Input> next to it has no id, so the two are not associated and there is no
  // accessible name to match. Another entry for the accessibility list.
  await dialog.getByPlaceholder('e.g. Final Cut, Review Round 2').fill('Round 2');
  await dialog.getByRole('button', { name: 'Add Version 2' }).click();

  // The new version becomes the active one, which is also what makes the
  // compare view reachable.
  await expect(page.getByText('v2', { exact: true })).toBeVisible({ timeout: 90_000 });
  await moreActions.click();
  await expect(page.getByRole('menuitem', { name: 'Compare' })).toBeVisible();
});
