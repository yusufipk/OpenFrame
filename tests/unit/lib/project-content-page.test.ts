import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Children, isValidElement, Suspense, type ReactNode } from 'react';
import ProjectPage from '@/app/(dashboard)/projects/[projectId]/page';
import ProjectLoading from '@/app/(dashboard)/projects/[projectId]/loading';
import { ProjectContentClient } from '@/app/(dashboard)/projects/[projectId]/project-content-client';

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  projectAccess: vi.fn(),
  folderAccess: vi.fn(),
  db: {
    project: { findUnique: vi.fn() },
    projectFolder: { findMany: vi.fn() },
    workspace: { findUnique: vi.fn() },
    workspaceMember: { findUnique: vi.fn() },
    video: { findMany: vi.fn(), groupBy: vi.fn() },
    videoVersion: { groupBy: vi.fn() },
    comment: { groupBy: vi.fn() },
  },
}));

vi.mock('@/lib/db', () => ({ db: mocks.db }));
vi.mock('@/lib/auth', () => ({ auth: mocks.auth, checkProjectAccess: mocks.projectAccess }));
vi.mock('@/lib/content-access', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/content-access')>()),
  checkFolderAccess: mocks.folderAccess,
}));
vi.mock('@/app/(dashboard)/projects/[projectId]/project-content-client', () => ({
  ProjectContentClient: () => null,
}));
vi.mock('@/components/guest-gate', () => ({ GuestGate: () => null }));

// Inspect returned props without rendering an async component. The mocked database
// verifies query wiring, not SQL execution or the visibility predicate itself.
function clientProps(node: ReactNode): Record<string, unknown> | undefined {
  for (const child of Children.toArray(node)) {
    if (!isValidElement<{ children?: ReactNode }>(child)) continue;
    if (child.type === ProjectContentClient) return child.props as Record<string, unknown>;
    const result = clientProps(child.props.children);
    if (result) return result;
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-15T12:00:00Z'));
  vi.resetAllMocks();
  mocks.auth.mockResolvedValue({ user: { id: 'viewer-1' } });
  mocks.projectAccess.mockResolvedValue({
    hasAccess: true,
    canEdit: false,
    ownerBillingActive: true,
  });
  mocks.folderAccess.mockResolvedValue({ hasAccess: true, canEdit: false });
  mocks.db.project.findUnique.mockResolvedValue({
    id: 'project-1',
    ownerId: 'owner-1',
    workspaceId: 'workspace-1',
    name: 'Project',
    visibility: 'PUBLIC',
    allowDownloads: false,
    workspace: null,
    members: [],
  });
  mocks.db.projectFolder.findMany.mockResolvedValue([
    { id: 'folder-1', name: 'Recordings', parentId: null, accessMode: 'INHERIT', members: [] },
    { id: 'folder-2', name: 'Private', parentId: null, accessMode: 'RESTRICTED', members: [] },
    { id: 'folder-3', name: 'Takes', parentId: 'folder-2', accessMode: 'INHERIT', members: [] },
    { id: 'folder-4', name: 'Empty', parentId: 'folder-1', accessMode: 'INHERIT', members: [] },
  ]);
  mocks.db.workspace.findUnique.mockResolvedValue({ ownerId: 'owner-1' });
  mocks.db.workspaceMember.findUnique.mockResolvedValue(null);
  mocks.db.video.findMany.mockResolvedValue([]);
  mocks.db.video.groupBy.mockResolvedValue([{ folderId: 'folder-1', _count: { _all: 2 } }]);
  mocks.db.videoVersion.groupBy.mockResolvedValue([]);
  mocks.db.comment.groupBy.mockResolvedValue([]);
});

afterEach(() => vi.useRealTimers());

async function loadProjectContent(props: Parameters<typeof ProjectPage>[0]) {
  const boundary = await ProjectPage(props);
  const content = boundary.props.children;
  return content.type(content.props);
}

describe('project page query wiring', () => {
  // Structural regression coverage; this does not exercise browser streaming.
  it('returns the project skeleton boundary before fetching data and resets it between folders', async () => {
    const root = await ProjectPage({
      params: Promise.resolve({ projectId: 'project-1' }),
      searchParams: Promise.resolve({}),
    });
    expect(root.type).toBe(Suspense);
    const folder = await ProjectPage({
      params: Promise.resolve({ projectId: 'project-1' }),
      searchParams: Promise.resolve({ folderId: 'folder-1' }),
    });
    const sibling = await ProjectPage({
      params: Promise.resolve({ projectId: 'project-1' }),
      searchParams: Promise.resolve({ folderId: 'folder-2' }),
    });
    expect(folder.type).toBe(Suspense);
    expect(folder.props.fallback.type).toBe(ProjectLoading);
    expect(root.key).not.toBe(folder.key);
    expect(folder.key).not.toBe(sibling.key);
    const nextPage = await ProjectPage({
      params: Promise.resolve({ projectId: 'project-1' }),
      searchParams: Promise.resolve({ folderId: 'folder-1', page: '2', sort: 'name-desc' }),
    });
    // Keep the client mounted so selections across video pages survive sorting and pagination.
    expect(nextPage.key).toBe(folder.key);
    expect(mocks.auth).not.toHaveBeenCalled();
    expect(mocks.db.project.findUnique).not.toHaveBeenCalled();
  });

  it.each(['viewer-1', undefined])(
    'lists and counts only the folders viewer %s reaches',
    async (userId) => {
      mocks.auth.mockResolvedValue(userId ? { user: { id: userId } } : null);
      const page = await loadProjectContent({
        params: Promise.resolve({ projectId: 'project-1' }),
        searchParams: Promise.resolve({}),
      });
      // The membership rows decide what is listed, so they have to be this viewer's.
      const query = mocks.db.projectFolder.findMany.mock.calls[0][0];
      expect(query.where).toEqual({ projectId: 'project-1' });
      expect(query.select.members.where).toEqual({ userId: userId ?? '' });

      const videosReached = {
        OR: [
          ...(userId ? [{ members: { some: { userId } } }] : []),
          {
            accessMode: 'INHERIT',
            OR: [{ folderId: null }, { folderId: { in: ['folder-1', 'folder-4'] } }],
          },
        ],
      };
      expect(mocks.db.video.groupBy.mock.calls[0][0].where).toEqual({
        projectId: 'project-1',
        folderId: { in: ['folder-1', 'folder-4'] },
        AND: videosReached,
      });
      for (const [videoQuery] of mocks.db.video.findMany.mock.calls) {
        expect(videoQuery.where).toEqual({
          projectId: 'project-1',
          folderId: null,
          AND: videosReached,
        });
      }
      expect(clientProps(page)?.folders).toEqual([
        {
          id: 'folder-1',
          name: 'Recordings',
          parentId: null,
          accessMode: 'INHERIT',
          canEdit: false,
          videoCount: 2,
        },
        {
          id: 'folder-4',
          name: 'Empty',
          parentId: 'folder-1',
          accessMode: 'INHERIT',
          canEdit: false,
          videoCount: 0,
        },
      ]);
    }
  );

  it('shows version and comment counts of the videos on the page', async () => {
    const row = (id: string, versionId?: string) => ({
      id,
      title: id,
      mediaType: 'VIDEO',
      updatedAt: new Date('2026-09-15T11:00:00Z'),
      versions: versionId ? [{ id: versionId, thumbnailUrl: null, duration: 61 }] : [],
    });
    mocks.db.video.findMany
      .mockResolvedValueOnce([row('video-1', 'version-1'), row('video-2')])
      .mockResolvedValueOnce(Array.from({ length: 22 }, (_, i) => ({ id: `video-${i + 1}` })));
    mocks.db.videoVersion.groupBy.mockResolvedValue([
      { videoParentId: 'video-1', _count: { _all: 3 } },
    ]);
    mocks.db.comment.groupBy.mockResolvedValue([{ versionId: 'version-1', _count: { _all: 7 } }]);

    const page = await loadProjectContent({
      params: Promise.resolve({ projectId: 'project-1' }),
      searchParams: Promise.resolve({}),
    });
    expect(mocks.db.videoVersion.groupBy.mock.calls[0][0].where).toEqual({
      videoParentId: { in: ['video-1', 'video-2'] },
    });
    expect(mocks.db.comment.groupBy.mock.calls[0][0].where).toEqual({
      versionId: { in: ['version-1'] },
    });
    const props = clientProps(page);
    expect(props?.videos).toMatchObject([
      { id: 'video-1', currentVersion: 3, commentCount: 7 },
      { id: 'video-2', currentVersion: 0, commentCount: 0 },
    ]);
    expect(props?.totalPages).toBe(2);
    expect(props?.allVideoIds).toHaveLength(22);
  });

  it('passes name ordering and pagination to the database together', async () => {
    await loadProjectContent({
      params: Promise.resolve({ projectId: 'project-1' }),
      searchParams: Promise.resolve({ sort: 'name-desc', page: '2', folderId: 'folder-1' }),
    });
    expect(mocks.db.projectFolder.findMany.mock.calls[0][0].orderBy).toEqual([
      { name: 'desc' },
      { id: 'desc' },
    ]);
    expect(mocks.db.video.findMany.mock.calls[0][0]).toMatchObject({
      where: { projectId: 'project-1', folderId: 'folder-1' },
      skip: 21,
      take: 21,
      orderBy: [{ title: 'desc' }, { id: 'desc' }],
    });
  });

  it('sends a viewer without access away before reading any content', async () => {
    mocks.projectAccess.mockResolvedValue({ hasAccess: false, canEdit: false });
    mocks.folderAccess.mockResolvedValue({ hasAccess: false, canEdit: false });
    const load = () =>
      loadProjectContent({
        params: Promise.resolve({ projectId: 'project-1' }),
        searchParams: Promise.resolve({}),
      });

    await expect(load()).rejects.toMatchObject({
      digest: expect.stringContaining(';/dashboard;'),
    });
    mocks.auth.mockResolvedValue(null);
    await expect(load()).rejects.toMatchObject({ digest: expect.stringContaining(';/login;') });
    expect(mocks.db.projectFolder.findMany).not.toHaveBeenCalled();
    expect(mocks.db.video.findMany).not.toHaveBeenCalled();
    expect(mocks.db.video.groupBy).not.toHaveBeenCalled();
  });

  it('asks for the videos without waiting for the folder counts', async () => {
    let answerCounts: (counts: unknown[]) => void = () => {};
    mocks.db.video.groupBy.mockReturnValue(new Promise((resolve) => (answerCounts = resolve)));

    const page = loadProjectContent({
      params: Promise.resolve({ projectId: 'project-1' }),
      searchParams: Promise.resolve({}),
    });
    await vi.waitFor(() => expect(mocks.db.video.findMany).toHaveBeenCalledTimes(2));
    answerCounts([{ folderId: 'folder-1', _count: { _all: 5 } }]);
    expect(clientProps(await page)?.folders).toMatchObject([
      { id: 'folder-1', videoCount: 5 },
      { id: 'folder-4', videoCount: 0 },
    ]);
  });

  it.each([
    ['viewer-1', null, 'OWNER'],
    ['owner-1', { role: 'ADMIN' }, 'ADMIN'],
    ['owner-1', null, null],
  ])('passes the workspace role (owner %s, membership %o) as %s', async (ownerId, member, role) => {
    mocks.db.workspace.findUnique.mockResolvedValue({ ownerId });
    mocks.db.workspaceMember.findUnique.mockResolvedValue(member);
    const page = await loadProjectContent({
      params: Promise.resolve({ projectId: 'project-1' }),
      searchParams: Promise.resolve({}),
    });
    expect(clientProps(page)?.workspaceRole).toBe(role);
  });
});
