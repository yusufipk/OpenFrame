import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useLayoutEffect } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { VideoPageContent } from '@/components/video-page-content';
import type { Comment, VideoData } from '@/components/video-page/types';

// Every comment and reply with text renders one of these, so its calls count how many
// entries of the list React went through for an update.
const richText = vi.hoisted(() => ({ rendered: [] as string[], threadsAtMount: [] as number[] }));
vi.mock('@/components/video-page/comment-rich-text', () => ({
  CommentRichText: function CommentRichText({ text }: { text: string }) {
    richText.rendered.push(text);
    useLayoutEffect(() => {
      richText.threadsAtMount.push(document.querySelectorAll('.group.rounded-lg').length);
    }, []);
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

/** What the server lists. */
let listed: Comment[];
/** Requests other than GET, in order. */
let sent: Array<{ url: string; method: string; body: unknown }>;

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify({ data }), { status });
}

beforeEach(() => {
  sent = [];
  listed = comments;
  richText.threadsAtMount = [];
  polls = [];
  const every = window.setInterval.bind(window);
  vi.spyOn(window, 'setInterval').mockImplementation(((callback: () => void, delay?: number) => {
    if (delay === 10_000) polls.push(callback);
    return every(callback, delay);
  }) as typeof window.setInterval);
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
        return json({ comments: listed, total: listed.length, hasMore: false });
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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

let polls: Array<() => void>;

/** The ten second poll, on demand. */
async function poll() {
  await act(async () => {
    for (const callback of polls) callback();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}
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

/** A long list needs more than the usual second to appear on a busy machine. */
const SLOW = { timeout: 4000 };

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

  it('renders only the thread a poll changed, whatever part of it changed', async () => {
    await openPage();
    await poll();
    expect(richText.rendered).toEqual([]);

    const change = async (index: number, part: Partial<Comment>) => {
      listed = listed.map((entry) =>
        entry.id === `comment-${index}` ? { ...entry, ...part } : entry
      );
      richText.rendered = [];
      await poll();
      return new Set(richText.rendered);
    };
    listed = [...listed, comment(5)];
    await poll();
    expect(richText.rendered).toEqual(['Comment 5']);

    // Neither of these two touches the comment row itself.
    const author = { id: 'user-1', name: 'Renamed', image: null };
    expect(await change(3, { author })).toEqual(new Set(['Comment 3']));
    expect(within(threadOf('Comment 3')).getByText('Renamed')).toBeInTheDocument();
    const tag = { id: 'tag-1', name: 'Urgent', color: '#ff0000' };
    expect(await change(4, { tag })).toEqual(new Set(['Comment 4']));
    expect(within(threadOf('Comment 4')).getByText('Urgent')).toBeInTheDocument();

    const replies = [{ ...comment(60), id: 'reply-2', content: 'Reply 2' }];
    expect(await change(2, { replies })).toEqual(new Set(['Comment 2', 'Reply 2']));
    expect(await change(1, { replies: [] })).toEqual(new Set(['Comment 1']));
    expect(screen.queryByText('Reply 1')).not.toBeInTheDocument();

    listed = listed.filter((entry) => entry.id !== 'comment-4');
    await poll();
    expect(screen.queryByText('Comment 4')).not.toBeInTheDocument();
  });

  it('renders no other thread when a comment is sent and saved', async () => {
    await openPage();
    fireEvent.change(screen.getByPlaceholderText('Add a comment...'), {
      target: { value: 'New note' },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Add comment' }));
    });

    expect(sent.some((request) => request.url === '/api/versions/version-1/comments')).toBe(true);
    expect(screen.getByText('New note')).toBeInTheDocument();
    expect(new Set(richText.rendered)).toEqual(new Set(['New note']));
  });

  it('renders no other thread when a comment or a reply is deleted', async () => {
    await openPage();
    const menus = threadOf('Reply 1').querySelectorAll('[aria-haspopup="menu"]');
    fireEvent.keyDown(menus[1], { key: 'Enter' });
    const remove = await screen.findByRole('menuitem', { name: 'Delete' });
    richText.rendered = [];
    await act(async () => {
      fireEvent.click(remove);
    });

    expect(sent.map((request) => `${request.method} ${request.url}`)).toContain(
      'DELETE /api/comments/reply-1'
    );
    // The page has no DELETE answer in this test, so the reply comes back; its thread is the
    // only one either step may render.
    expect(new Set(richText.rendered)).toEqual(new Set(['Comment 1', 'Reply 1']));
  });

  it('leaves the list alone when playback starts and stops', async () => {
    const { media } = await openPage();
    act(() => void fireEvent(media, new Event('play')));
    act(() => void fireEvent(media, new Event('pause')));
    expect(richText.rendered).toEqual([]);
  });

  it('mounts the top of a long list first and then the rest, each thread once', async () => {
    listed = Array.from({ length: 60 }, (_, index) => comment(index + 1));
    render(<VideoPageContent mode="dashboard" videoId="video-1" projectId="project-1" />);
    await screen.findByText('Comment 60', {}, SLOW);

    expect(richText.rendered).toEqual(listed.map((entry) => entry.content));
    expect(richText.threadsAtMount.slice(0, 20)).toEqual(Array(20).fill(20));
    expect(richText.threadsAtMount.slice(20)).toEqual(Array(40).fill(60));
    expect(
      [...document.querySelectorAll('.group.rounded-lg p.text-sm')].map((node) => node.textContent)
    ).toEqual(listed.map((entry) => entry.content));
  });

  it('keeps every thread mounted when a short list grows past the first step', async () => {
    listed = Array.from({ length: 20 }, (_, index) => comment(index + 10));
    render(<VideoPageContent mode="dashboard" videoId="video-1" projectId="project-1" />);
    await screen.findByText('Comment 29', {}, SLOW);
    fireEvent.click(within(threadOf('Comment 29')).getByRole('button', { name: 'Reply' }));
    const box = within(threadOf('Comment 29')).getByPlaceholderText('Write a reply...');

    // An earlier timestamp, so the last thread moves behind the twentieth place.
    listed = [comment(1), ...listed];
    await poll();
    expect(screen.getByText('Comment 1')).toBeInTheDocument();
    expect(within(threadOf('Comment 29')).getByPlaceholderText('Write a reply...')).toBe(box);
  });
});
