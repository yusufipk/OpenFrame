import { describe, expect, it } from 'vitest';
import { checkProjectAccess } from '@/lib/auth';
import {
  listedFolderWhere,
  listedVideoWhere,
  publicListingRoot,
  visibleFolderWhere,
  visibleVideoWhere,
} from '@/lib/content-access';
import { folderSubtree } from '@/lib/content-mutations';
import { db } from '@/lib/db';
import { projectContentReach } from '@/lib/project-content-reach';
import {
  addProjectMember,
  addWorkspaceMember,
  createProject,
  createUser,
  createWorkspace,
} from '../factories';

const ids = (rows: Array<{ id: string }>) => rows.map((row) => row.id).sort();

/** Both forms of the rule for one viewer of one project, from the given opened folder. */
async function bothForms(
  projectId: string,
  userId: string | undefined,
  openedFolder: string | null
) {
  const project = await db.project.findUniqueOrThrow({ where: { id: projectId } });
  const access = await checkProjectAccess(project, userId);
  const opened =
    openedFolder && !access.hasAccess
      ? await folderSubtree(db, projectId, await publicListingRoot(openedFolder))
      : [];
  const folders = await db.projectFolder.findMany({
    where: { projectId },
    select: {
      id: true,
      parentId: true,
      accessMode: true,
      members: { where: { userId: userId ?? '' }, select: { role: true } },
    },
  });
  const reach = projectContentReach(folders, access, userId, opened);

  const listedFolders = access.hasAccess
    ? visibleFolderWhere(userId)
    : listedFolderWhere(userId, opened);
  const listedVideos = access.hasAccess
    ? visibleVideoWhere(userId)
    : listedVideoWhere(userId, opened);
  const select = { id: true } as const;
  const [filterFolders, filterEditable, filterVideos, reachVideos] = await Promise.all([
    db.projectFolder.findMany({ where: { projectId, AND: listedFolders }, select }),
    db.projectFolder.findMany({
      where: { projectId, AND: visibleFolderWhere(userId, true) },
      select,
    }),
    db.video.findMany({ where: { projectId, AND: listedVideos }, select }),
    db.video.findMany({ where: { projectId, AND: reach.videoWhere }, select }),
  ]);
  return {
    filters: {
      listed: ids(filterFolders),
      editable: ids(filterEditable),
      videos: ids(filterVideos),
    },
    reach: {
      listed: [...reach.listed].sort(),
      editable: [...reach.editable].sort(),
      videos: ids(reachVideos),
    },
  };
}

describe('projectContentReach', () => {
  it('admits what the query filters admit, for every kind of viewer across random folder trees', async () => {
    let state = 20261225;
    const random = () => (state = (state * 1103515245 + 12345) % 2147483648) / 2147483648;
    const pick = <T>(items: T[]): T => items[Math.floor(random() * items.length)]!;

    const [
      owner,
      projectOwner,
      projectMember,
      projectAdmin,
      workspaceMember,
      workspaceAdmin,
      ...guests
    ] = await Promise.all(Array.from({ length: 8 }, () => createUser()));
    const workspace = await createWorkspace({ ownerId: owner!.id });
    await addWorkspaceMember({ workspaceId: workspace.id, userId: workspaceMember!.id });
    await addWorkspaceMember({
      workspaceId: workspace.id,
      userId: workspaceAdmin!.id,
      role: 'ADMIN',
    });
    const grantees = [projectMember!, workspaceMember!, ...guests];

    // How many of the compared answers were neither everything nor nothing.
    let partial = 0;
    let editable = 0;
    for (const visibility of ['PRIVATE', 'PUBLIC'] as const) {
      const project = await createProject({
        workspaceId: workspace.id,
        ownerId: projectOwner!.id,
        visibility,
      });
      await addProjectMember({ projectId: project.id, userId: projectMember!.id });
      await addProjectMember({ projectId: project.id, userId: projectAdmin!.id, role: 'ADMIN' });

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
            ...(random() < 0.4
              ? {
                  members: {
                    create: { userId: pick(grantees).id, role: pick(['ADMIN', 'COMMENTATOR']) },
                  },
                }
              : {}),
          },
        });
        folders.push({ id: folder.id, depth: (parent?.depth ?? 0) + 1 });
      }
      const videos = Array.from({ length: 60 }, (_, i) =>
        db.video.create({
          data: {
            projectId: project.id,
            folderId: i % 6 === 0 ? null : pick(folders).id,
            title: `Video ${i}`,
            accessMode: random() < 0.2 ? 'RESTRICTED' : 'INHERIT',
            ...(random() < 0.2
              ? {
                  members: {
                    create: { userId: pick(grantees).id, role: pick(['ADMIN', 'COMMENTATOR']) },
                  },
                }
              : {}),
          },
        })
      );
      await Promise.all(videos);

      const viewers = [
        undefined,
        owner,
        projectOwner,
        projectMember,
        projectAdmin,
        workspaceMember,
        workspaceAdmin,
        ...guests,
      ];
      for (const viewer of viewers) {
        // Which folder was opened only matters to a viewer without project access.
        const outside = !viewer || guests.includes(viewer);
        const openings = outside ? [null, pick(folders).id, pick(folders).id] : [null];
        for (const openedFolder of openings) {
          const { filters, reach } = await bothForms(project.id, viewer?.id, openedFolder);
          expect(reach).toEqual(filters);
          if (filters.videos.length > 0 && filters.videos.length < 60) partial += 1;
          if (filters.editable.length > 0 && filters.editable.length < 40) editable += 1;
        }
      }
    }
    // Both have to occur, or the comparison above proves nothing.
    expect(partial).toBeGreaterThan(10);
    expect(editable).toBeGreaterThan(5);
  });

  it('admits nobody once the workspace owner has no billing access', async () => {
    const [owner, member] = await Promise.all([createUser(), createUser()]);
    const workspace = await createWorkspace({ ownerId: owner.id });
    const project = await createProject({
      workspaceId: workspace.id,
      ownerId: owner.id,
      visibility: 'PUBLIC',
    });
    const folder = await db.projectFolder.create({
      data: {
        projectId: project.id,
        name: 'Shared',
        accessMode: 'PUBLIC',
        members: { create: { userId: member.id, role: 'ADMIN' } },
      },
    });
    await db.video.create({
      data: { projectId: project.id, folderId: folder.id, title: 'Cut' },
    });

    for (const userId of [undefined, owner.id, member.id]) {
      const before = await bothForms(project.id, userId, folder.id);
      expect(before.reach.videos).toHaveLength(1);
      expect(before.reach).toEqual(before.filters);
    }
    await db.user.update({
      where: { id: owner.id },
      data: { trialEndsAt: new Date(0), billingAccessEndedAt: new Date(0) },
    });
    for (const userId of [undefined, owner.id, member.id]) {
      const { filters, reach } = await bothForms(project.id, userId, folder.id);
      expect(reach).toEqual({ listed: [], editable: [], videos: [] });
      expect(filters).toEqual(reach);
    }
  });
});
