import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { VideoPageContent } from '@/components/video-page-content';
import type { Comment, VideoData } from '@/components/video-page/types';

// Every comment and reply with text renders one of these, so its calls count how many
// entries of the list React went through for an update.
const richText = vi.hoisted(() => ({ rendered: [] as string[] }));
vi.mock('@/components/video-page/comment-rich-text', () => ({
  CommentRichText: ({ text }: { text: string }) => {
    richText.rendered.push(text);
    return <>{text}</>;
  },
}));
vi.mock('next/navigation', () => ({
  usePathname: () => '/projects/project-1/videos/video-1',
  useRouter: () => ({ push: vi.fn() }),
}));

// jsdom's track list has no events, and the subtitle hook listens to them until it unmounts.
Object.defineProperty(HTMLMediaElement.prototype, 'textTracks', {
  configurable: true,
  value: Object.assign([], { addEventListener: vi.fn(), removeEventListener: vi.fn() }),
});

function comment(index: number, extra: Partial<Comment> = {}): Comment {
  return {
    id: `comment-${index}`,
    content: `Comment ${index}`,
    timestamp: index,
    timestampEnd: null,
    voiceUrl: null,
    voiceDuration: null,
    images: [],
    annotationData: null,
    isResolved: false,
    createdAt: '2026-12-01T10:00:00.000Z',
    author: { id: 'user-1', name: 'Reviewer', image: null },
    guestName: null,
    tag: null,
    replies: [],
    ...extra,
  } as Comment;
}

const comments = [
  comment(1, {
    replies: [{ ...comment(50), id: 'reply-1', content: 'Reply 1' }],
  } as Partial<Comment>),
  comment(2, { voiceUrl: '/api/upload/audio/a.webm', voiceDuration: 10 }),
  comment(3),
  comment(4),
];

const video = {
  id: 'video-1',
  title: 'Cut',
  mediaType: 'VIDEO',
  projectId: 'project-1',
  project: { name: 'Project', ownerId: 'user-1', visibility: 'PRIVATE' },
  isAuthenticated: true,
  currentUserId: 'user-1',
  currentUserName: 'Reviewer',
  canResolveComments: true,
  versions: [
    {
      id: 'version-1',
      versionNumber: 1,
      versionLabel: null,
      providerId: 'r2',
      videoId: 'object',
      originalUrl: '/api/upload/video/a.mp4',
      title: null,
      thumbnailUrl: null,
      duration: 60,
      isActive: true,
      _count: { comments: comments.length },
    },
  ],
} as unknown as VideoData;

/** Requests other than GET, in order. */
let sent: Array<{ url: string; method: string; body: unknown }>;

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify({ data }), { status });
}

beforeEach(() => {
  sent = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (method !== 'GET') {
        sent.push({
          url,
          method,
          body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
        });
      }
      if (url.startsWith('/api/projects/project-1/videos/video-1')) return json(video);
      if (url.startsWith('/api/versions/version-1/comments') && method === 'GET') {
        return json({ comments, total: comments.length, hasMore: false });
      }
      if (url.startsWith('/api/versions/version-1/comments')) {
        const body = JSON.parse(String(init?.body));
        return json({ ...comment(90), id: 'saved', content: body.content }, 201);
      }
      return json(null, 404);
    })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function openPage() {
  const view = render(
    <VideoPageContent mode="dashboard" videoId="video-1" projectId="project-1" />
  );
  await screen.findByText('Comment 4');
  const media = view.container.querySelector('video')!;
  let currentTime = 0;
  Object.defineProperty(media, 'duration', { configurable: true, get: () => 60 });
  Object.defineProperty(media, 'currentTime', {
    configurable: true,
    get: () => currentTime,
    set: (value: number) => (currentTime = value),
  });
  // The player attaches to the element a moment after the version is known.
  await waitFor(() => expect(media.getAttribute('src')).toBeTruthy());
  await act(async () => {
    fireEvent(media, new Event('loadedmetadata'));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  richText.rendered = [];
  return { ...view, media };
}

function threadOf(text: string): HTMLElement {
  return screen.getByText(text).closest<HTMLElement>('.group')!;
}

/** Moves playback on the way the media element reports it. */
function playTo(media: HTMLVideoElement, seconds: number) {
  act(() => {
    media.currentTime = seconds;
    fireEvent(media, new Event('timeupdate'));
  });
}

describe('comment list of the video page', () => {
  it('leaves the list alone while the video plays and while a comment is typed', async () => {
    const { media } = await openPage();

    playTo(media, 1.5);
    playTo(media, 2.5);
    expect(richText.rendered).toEqual([]);

    const composer = screen.getByPlaceholderText('Add a comment...');
    fireEvent.change(composer, { target: { value: 'Looks' } });
    fireEvent.change(composer, { target: { value: 'Looks good' } });
    expect(composer).toHaveValue('Looks good');
    expect(richText.rendered).toEqual([]);
  });

  it('sends a reply with the text and the playback time of the moment it is sent', async () => {
    const { media } = await openPage();

    fireEvent.click(within(threadOf('Comment 3')).getByRole('button', { name: 'Reply' }));
    richText.rendered = [];
    const box = within(threadOf('Comment 3')).getByPlaceholderText('Write a reply...');
    fireEvent.change(box, { target: { value: 'Agreed' } });
    playTo(media, 12.5);
    expect(box).toHaveValue('Agreed');
    expect(new Set(richText.rendered)).toEqual(new Set(['Comment 3']));

    await act(async () => {
      fireEvent.click(within(threadOf('Comment 3')).getByRole('button', { name: 'Reply' }));
    });
    const posted = sent.filter((request) => request.url === '/api/versions/version-1/comments');
    expect(posted).toHaveLength(1);
    expect(posted[0].body).toMatchObject({
      content: 'Agreed',
      parentId: 'comment-3',
      timestamp: 12.5,
    });
  });

  it('edits a reply inside its thread and saves what was typed last', async () => {
    await openPage();
    const menus = threadOf('Reply 1').querySelectorAll('[aria-haspopup="menu"]');
    // The comment's own menu comes first, then the one of its only reply.
    expect(menus).toHaveLength(2);
    fireEvent.keyDown(menus[1], { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Edit' }));
    const box = await screen.findByDisplayValue('Reply 1');
    fireEvent.change(box, { target: { value: 'Reply 1, changed' } });
    expect(box).toHaveValue('Reply 1, changed');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    });

    const patched = sent.filter((request) => request.method === 'PATCH');
    expect(patched.map((request) => request.url)).toEqual(['/api/comments/reply-1']);
    expect(patched[0].body).toMatchObject({ content: 'Reply 1, changed' });
  });

  it('moves the progress of a playing voice note without touching other threads', async () => {
    await openPage();
    let audio: { currentTime: number; onplay?: () => void } | undefined;
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
      frames.push(callback)
    );
    vi.stubGlobal(
      'Audio',
      class {
        currentTime = 0;
        duration = 10;
        playbackRate = 1;
        onplay?: () => void;
        constructor() {
          // eslint-disable-next-line @typescript-eslint/no-this-alias
          audio = this;
        }
        play() {
          return Promise.resolve();
        }
        pause() {}
      }
    );

    const thread = threadOf('Comment 2');
    const player = within(thread).getByLabelText('Open voice preview').parentElement!;
    fireEvent.click(within(player).getAllByRole('button')[0]);
    act(() => audio!.onplay!());
    richText.rendered = [];
    audio!.currentTime = 4;
    act(() => {
      for (const callback of frames.splice(0)) callback(0);
    });

    expect(within(player).getByText('0:04 / 0:10')).toBeInTheDocument();
    expect(new Set(richText.rendered)).toEqual(new Set(['Comment 2']));
  });
});
