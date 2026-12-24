import { describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { checkVideoAccess, visibleVideoWhere } from '@/lib/content-access';
import {
  addProjectMember,
  addWorkspaceMember,
  createProject,
  createUser,
  createVideo,
  createWorkspace,
} from '../factories';

async function expectVideoRights(
  videoId: string,
  userId: string | undefined,
  expected: { hasAccess: boolean; canEdit: boolean }
) {
  const [access, visible, editable] = await Promise.all([
    checkVideoAccess(videoId, userId),
    db.video.count({ where: { id: videoId, AND: visibleVideoWhere(userId) } }),
    db.video.count({ where: { id: videoId, AND: visibleVideoWhere(userId, true) } }),
  ]);
  expect({ hasAccess: access.hasAccess, canEdit: access.canEdit }).toEqual(expected);
  expect(access.hasAccess).toBe(visible > 0);
  expect(access.canEdit).toBe(editable > 0);
  if (!access.canManageProject) expect(access.canDelete).toBe(access.canEdit);
}

describe('checkVideoAccess narrow permission lookup', () => {
  it('does not expand list filters when checking a flat video for a commentator', async () => {
    const [owner, viewer] = await Promise.all([createUser(), createUser()]);
    const workspace = await createWorkspace({ ownerId: owner.id });
    const project = await createProject({ workspaceId: workspace.id, ownerId: owner.id });
    const video = await createVideo({ projectId: project.id });
    await addProjectMember({ projectId: project.id, userId: viewer.id });

    const count = vi.spyOn(db.video, 'count');
    try {
      const access = await checkVideoAccess(video.id, viewer.id);
      expect(access.hasAccess).toBe(true);
      expect(access.canEdit).toBe(false);
      expect(count).not.toHaveBeenCalled();
    } finally {
      count.mockRestore();
    }
  });

  it('matches the list filter for public, project and workspace audiences', async () => {
    const [owner, viewer, manager] = await Promise.all([createUser(), createUser(), createUser()]);
    const workspace = await createWorkspace({ ownerId: owner.id });
    const project = await createProject({ workspaceId: workspace.id, ownerId: owner.id });
    const video = await createVideo({ projectId: project.id });

    await expectVideoRights(video.id, undefined, { hasAccess: false, canEdit: false });
    await expectVideoRights(video.id, viewer.id, { hasAccess: false, canEdit: false });
    await db.project.update({ where: { id: project.id }, data: { visibility: 'PUBLIC' } });
    await expectVideoRights(video.id, undefined, { hasAccess: true, canEdit: false });
    await db.project.update({ where: { id: project.id }, data: { visibility: 'PRIVATE' } });
    await addProjectMember({ projectId: project.id, userId: viewer.id });
    await expectVideoRights(video.id, viewer.id, { hasAccess: true, canEdit: false });
    await db.projectMember.deleteMany({ where: { projectId: project.id, userId: viewer.id } });
    await addWorkspaceMember({ workspaceId: workspace.id, userId: viewer.id });
    await expectVideoRights(video.id, viewer.id, { hasAccess: true, canEdit: false });
    await addProjectMember({ projectId: project.id, userId: manager.id, role: 'ADMIN' });
    await expectVideoRights(video.id, manager.id, { hasAccess: true, canEdit: true });
    await expectVideoRights(video.id, owner.id, { hasAccess: true, canEdit: true });
  });

  it('combines direct and inherited grants, then reflects revocation and billing loss', async () => {
    const [owner, viewer] = await Promise.all([createUser(), createUser()]);
    const workspace = await createWorkspace({ ownerId: owner.id });
    const project = await createProject({ workspaceId: workspace.id, ownerId: owner.id });
    const parent = await db.projectFolder.create({
      data: { projectId: project.id, name: 'Parent', accessMode: 'RESTRICTED' },
    });
    const child = await db.projectFolder.create({
      data: { projectId: project.id, parentId: parent.id, name: 'Child' },
    });
    const video = await db.video.create({
      data: { projectId: project.id, folderId: child.id, title: 'Restricted ancestry' },
    });

    await expectVideoRights(video.id, viewer.id, { hasAccess: false, canEdit: false });
    await db.projectFolderMember.create({
      data: { folderId: parent.id, userId: viewer.id, role: 'COMMENTATOR' },
    });
    await expectVideoRights(video.id, viewer.id, { hasAccess: true, canEdit: false });
    await db.projectFolderMember.create({
      data: { folderId: child.id, userId: viewer.id, role: 'COMMENTATOR' },
    });
    await db.projectFolderMember.update({
      where: { folderId_userId: { folderId: parent.id, userId: viewer.id } },
      data: { role: 'ADMIN' },
    });
    await expectVideoRights(video.id, viewer.id, { hasAccess: true, canEdit: true });
    await db.projectFolderMember.update({
      where: { folderId_userId: { folderId: parent.id, userId: viewer.id } },
      data: { role: 'COMMENTATOR' },
    });
    await db.projectFolderMember.delete({
      where: { folderId_userId: { folderId: child.id, userId: viewer.id } },
    });
    await db.projectFolder.update({
      where: { id: child.id },
      data: { accessMode: 'RESTRICTED' },
    });
    await expectVideoRights(video.id, viewer.id, { hasAccess: false, canEdit: false });
    await db.videoMember.create({
      data: { videoId: video.id, userId: viewer.id, role: 'ADMIN' },
    });
    await expectVideoRights(video.id, viewer.id, { hasAccess: true, canEdit: true });
    await db.video.update({ where: { id: video.id }, data: { accessMode: 'RESTRICTED' } });
    await expectVideoRights(video.id, viewer.id, { hasAccess: true, canEdit: true });
    await db.videoMember.deleteMany({ where: { videoId: video.id, userId: viewer.id } });
    await expectVideoRights(video.id, viewer.id, { hasAccess: false, canEdit: false });
    await db.videoMember.create({
      data: { videoId: video.id, userId: viewer.id, role: 'ADMIN' },
    });
    await db.user.update({
      where: { id: owner.id },
      data: { trialEndsAt: new Date(0), billingAccessEndedAt: new Date(0) },
    });
    await expectVideoRights(video.id, viewer.id, { hasAccess: false, canEdit: false });
  });

  it('resolves inheritance and direct grants at the tenth folder level', async () => {
    const [owner, viewer] = await Promise.all([createUser(), createUser()]);
    const workspace = await createWorkspace({ ownerId: owner.id });
    const project = await createProject({
      workspaceId: workspace.id,
      ownerId: owner.id,
      visibility: 'PUBLIC',
    });
    let parentId: string | null = null;
    let rootId = '';
    let leafId = '';
    for (let level = 1; level <= 10; level++) {
      const folder: { id: string } = await db.projectFolder.create({
        data: { projectId: project.id, parentId, name: `Level ${level}` },
      });
      if (level === 1) rootId = folder.id;
      if (level === 10) leafId = folder.id;
      parentId = folder.id;
    }
    const video = await db.video.create({
      data: { projectId: project.id, folderId: leafId, title: 'Deep video' },
    });

    await expectVideoRights(video.id, undefined, { hasAccess: true, canEdit: false });
    await db.projectFolder.update({
      where: { id: rootId },
      data: { accessMode: 'RESTRICTED' },
    });
    await expectVideoRights(video.id, undefined, { hasAccess: false, canEdit: false });
    await db.projectFolderMember.create({
      data: { folderId: rootId, userId: viewer.id, role: 'ADMIN' },
    });
    await expectVideoRights(video.id, viewer.id, { hasAccess: true, canEdit: true });
  });

  it('selects the videos the per-video check admits, across random folder trees', async () => {
    let state = 20261224;
    const random = () => (state = (state * 1103515245 + 12345) % 2147483648) / 2147483648;
    const pick = <T>(items: T[]): T => items[Math.floor(random() * items.length)]!;

    const [owner, ...members] = await Promise.all(Array.from({ length: 4 }, () => createUser()));
    const workspace = await createWorkspace({ ownerId: owner.id });
    for (const visibility of ['PRIVATE', 'PUBLIC'] as const) {
      const project = await createProject({
        workspaceId: workspace.id,
        ownerId: owner.id,
        visibility,
      });
      await addProjectMember({ projectId: project.id, userId: members[0].id });

      const folders: Array<{ id: string; depth: number }> = [];
      for (let i = 0; i < 40; i++) {
        // Continuing the newest folder half of the time gives chains deep enough to matter.
        const newest = folders.at(-1);
        const candidate = random() < 0.5 ? newest : folders.length ? pick(folders) : undefined;
        const parent = candidate && candidate.depth < 10 ? candidate : undefined;
        const folder = await db.projectFolder.create({
          data: {
            projectId: project.id,
            parentId: parent?.id ?? null,
            name: `Folder ${i}`,
            accessMode: pick(['INHERIT', 'INHERIT', 'INHERIT', 'INHERIT', 'PUBLIC', 'RESTRICTED']),
          },
        });
        folders.push({ id: folder.id, depth: (parent?.depth ?? 0) + 1 });
        if (random() < 0.3) {
          await db.projectFolderMember.create({
            data: {
              folderId: folder.id,
              userId: pick(members).id,
              role: pick(['ADMIN', 'COMMENTATOR']),
            },
          });
        }
        await db.video.create({
          data: {
            projectId: project.id,
            folderId: folder.id,
            title: `Video ${i}`,
            accessMode: random() < 0.1 ? 'RESTRICTED' : 'INHERIT',
          },
        });
      }
    }

    const videos = await db.video.findMany({ select: { id: true } });
    for (const userId of [undefined, owner.id, ...members.map((member) => member.id)]) {
      const listed = async (manage: boolean) =>
        (await db.video.findMany({ where: visibleVideoWhere(userId, manage) })).map((v) => v.id);
      const [visible, editable] = await Promise.all([listed(false), listed(true)]);

      const admitted: string[] = [];
      const admittedToEdit: string[] = [];
      for (const { id } of videos) {
        const access = await checkVideoAccess(id, userId);
        if (access.hasAccess) admitted.push(id);
        if (access.canEdit) admittedToEdit.push(id);
      }
      expect(visible.sort()).toEqual(admitted.sort());
      expect(editable.sort()).toEqual(admittedToEdit.sort());
      if (userId !== owner.id) {
        // Both answers have to occur, or the comparison above proves nothing.
        expect(admitted.length).toBeGreaterThan(0);
        expect(admitted.length).toBeLessThan(videos.length);
      }
    }
  });
});
