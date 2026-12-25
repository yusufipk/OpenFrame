import type { Prisma } from '@prisma/client';
import { db } from '@/lib/db';
import { checkProjectAccess } from '@/lib/auth';
import { buildBillingAccessWhereInput } from '@/lib/billing';

export type ContentClient = Prisma.TransactionClient;
export type ContentRole = 'ADMIN' | 'COMMENTATOR';
export type ContentMode = 'INHERIT' | 'RESTRICTED' | 'PUBLIC';
export const MAX_FOLDER_DEPTH = 10;

/** Who the project itself admits. Billing is not part of it: both filters below require it first. */
function projectAudience(
  userId?: string,
  manage = false,
  includePublic = true
): Prisma.ProjectWhereInput {
  return {
    OR: [
      ...(!manage && includePublic ? [{ visibility: 'PUBLIC' as const }] : []),
      ...(userId
        ? [
            { ownerId: userId },
            { members: { some: { userId, ...(manage ? { role: 'ADMIN' as const } : {}) } } },
            { workspace: { ownerId: userId } },
            {
              workspace: {
                members: { some: { userId, ...(manage ? { role: 'ADMIN' as const } : {}) } },
              },
            },
          ]
        : []),
    ],
  };
}

// Modes that let access from the folder above through. RESTRICTED cuts it off.
const OPEN_MODES: ContentMode[] = ['INHERIT', 'PUBLIC'];
const NO_FOLDER: Prisma.ProjectFolderWhereInput = { id: { in: [] } };

/** Neither this folder nor any folder above it is restricted. */
function openToRoot(depth = MAX_FOLDER_DEPTH): Prisma.ProjectFolderWhereInput {
  if (depth <= 0) return NO_FOLDER;
  return {
    accessMode: { in: OPEN_MODES },
    OR: [{ parentId: null }, { parent: openToRoot(depth - 1) }],
  };
}

/** The viewer is a member of this folder, or of one above it with no restriction between. */
function memberReach(
  userId: string,
  manage: boolean,
  depth = MAX_FOLDER_DEPTH
): Prisma.ProjectFolderWhereInput {
  if (depth <= 0) return NO_FOLDER;
  return {
    OR: [
      { members: { some: { userId, ...(manage ? { role: 'ADMIN' as const } : {}) } } },
      { accessMode: { in: OPEN_MODES }, parent: memberReach(userId, manage, depth - 1) },
    ],
  };
}

/** This folder or one above it is public. Says nothing about restrictions on the way up. */
function publicAtOrAbove(depth = MAX_FOLDER_DEPTH): Prisma.ProjectFolderWhereInput {
  if (depth <= 0) return NO_FOLDER;
  return { OR: [{ accessMode: 'PUBLIC' }, { parent: publicAtOrAbove(depth - 1) }] };
}

/**
 * Who reaches a folder. Folders inherit from the one above, so a viewer gets in as a member
 * of any folder up the tree until a restriction cuts it off, or, when nothing up to the root
 * is restricted, through the project's own audience or a public folder on the way (which
 * opens to everyone the way a public project does, and never grants management).
 *
 * The project's audience is asked for once and not at every level: composite foreign keys
 * keep a folder, its parents and its videos in one project. Repeating it, and the way to the
 * root, per level made the statement long enough that planning it took longer than running it.
 */
function folderAudience(
  userId: string | undefined,
  manage: boolean,
  includePublic = true,
  publicFolders = true
): Prisma.ProjectFolderWhereInput {
  return {
    OR: [
      ...(userId ? [memberReach(userId, manage)] : []),
      {
        AND: [
          openToRoot(),
          {
            OR: [
              { project: projectAudience(userId, manage, includePublic) },
              ...(!manage && includePublic && publicFolders ? [publicAtOrAbove()] : []),
            ],
          },
        ],
      },
    ],
  };
}

/** Filters before pagination, counts and metadata selection. No per-video query loop. */
export function visibleVideoWhere(
  userId?: string,
  manage = false,
  includePublic = true,
  publicFolders = true
): Prisma.VideoWhereInput {
  return {
    project: { workspace: { owner: buildBillingAccessWhereInput() } },
    OR: [
      { project: projectAudience(userId, true) },
      ...(userId
        ? [{ members: { some: { userId, ...(manage ? { role: 'ADMIN' as const } : {}) } } }]
        : []),
      {
        accessMode: 'INHERIT',
        OR: [
          { folderId: null, project: projectAudience(userId, manage, includePublic) },
          { folder: folderAudience(userId, manage, includePublic, publicFolders) },
        ],
      },
    ],
  };
}

export function visibleFolderWhere(
  userId?: string,
  manage = false,
  publicFolders = true
): Prisma.ProjectFolderWhereInput {
  return {
    project: { workspace: { owner: buildBillingAccessWhereInput() } },
    OR: [
      { project: projectAudience(userId, true) },
      folderAudience(userId, manage, true, publicFolders),
    ],
  };
}

/**
 * Filters for listing a project's contents. A public folder is opened by its URL, so in a
 * list its reach only counts inside `openedSubtree`, the folder the visitor opened and its
 * descendants. Otherwise the link to one public folder would list every other public
 * folder in the project.
 */
export function listedVideoWhere(
  userId: string | undefined,
  openedSubtree: string[]
): Prisma.VideoWhereInput {
  return {
    OR: [
      visibleVideoWhere(userId, false, true, false),
      { folderId: { in: openedSubtree }, AND: visibleVideoWhere(userId) },
    ],
  };
}

export function listedFolderWhere(
  userId: string | undefined,
  openedSubtree: string[]
): Prisma.ProjectFolderWhereInput {
  return {
    OR: [
      visibleFolderWhere(userId, false, false),
      { id: { in: openedSubtree }, AND: visibleFolderWhere(userId) },
    ],
  };
}

export async function checkVideoAccess(
  videoId: string,
  userId?: string,
  client: ContentClient = db
) {
  const video = await client.video.findUnique({
    where: { id: videoId },
    include: { project: true },
  });
  if (!video)
    return {
      isOwner: false,
      isProjectMember: false,
      isProjectAdmin: false,
      isWorkspaceMember: false,
      isWorkspaceAdmin: false,
      hasAccess: false,
      canEdit: false,
      canDelete: false,
      ownerBillingActive: false,
      hasProjectAccess: false,
      canManageProject: false,
      video: null,
    };
  const access = await checkProjectAccess(video.project, userId, client);
  if (access.canEdit)
    return {
      ...access,
      hasProjectAccess: access.hasAccess,
      canManageProject: access.canEdit,
      video,
    };
  let hasAccess = false;
  let canEdit = false;
  let publicReach = false;
  if (access.ownerBillingActive) {
    const videoMember = userId
      ? await client.videoMember.findUnique({
          where: { videoId_userId: { videoId, userId } },
          select: { role: true },
        })
      : null;
    hasAccess = !!videoMember;
    canEdit = videoMember?.role === 'ADMIN';

    if (video.accessMode === 'INHERIT' && !canEdit) {
      if (!video.folderId) {
        hasAccess ||= access.hasAccess;
      } else {
        let folderId: string | null = video.folderId;
        for (let depth = 0; folderId && depth < MAX_FOLDER_DEPTH; depth++) {
          const folder: {
            parentId: string | null;
            accessMode: ContentMode;
            members: Array<{ role: ContentRole }>;
          } | null = await client.projectFolder.findUnique({
            where: { id: folderId },
            select: {
              parentId: true,
              accessMode: true,
              members: {
                where: { userId: userId ?? '' },
                select: { role: true },
              },
            },
          });
          if (!folder) break;
          const folderRole = userId ? folder.members[0]?.role : undefined;
          hasAccess ||= !!folderRole;
          if (folderRole === 'ADMIN') {
            canEdit = true;
            break;
          }
          if (folder.accessMode === 'RESTRICTED') break;
          // Counts only once the walk reaches the root without passing a restricted folder.
          if (folder.accessMode === 'PUBLIC') publicReach = true;
          if (!folder.parentId) {
            hasAccess ||= access.hasAccess || publicReach;
            break;
          }
          folderId = folder.parentId;
        }
      }
    }
  }
  return {
    ...access,
    hasProjectAccess: access.hasAccess,
    canManageProject: access.canEdit,
    hasAccess,
    canEdit,
    canDelete: canEdit,
    video,
  };
}

export async function checkFolderAccess(
  projectId: string,
  folderId: string | null,
  userId?: string,
  client: ContentClient = db
) {
  const project = await client.project.findUnique({ where: { id: projectId } });
  if (!project) return null;
  const access = await checkProjectAccess(project, userId, client);
  if (!folderId) return { ...access, project, folder: null };
  const folder = await client.projectFolder.findFirst({ where: { id: folderId, projectId } });
  if (!folder) return null;
  if (access.canEdit) return { ...access, project, folder };
  const [visible, editable] = await Promise.all([
    client.projectFolder.count({ where: { id: folderId, AND: visibleFolderWhere(userId) } }),
    userId
      ? client.projectFolder.count({
          where: { id: folderId, AND: visibleFolderWhere(userId, true) },
        })
      : 0,
  ]);
  return {
    ...access,
    hasAccess: visible > 0,
    canEdit: editable > 0,
    canDelete: editable > 0,
    project,
    folder,
  };
}

/** Used only for the guest link boundary, never as a substitute for account access. */
export async function videoIsRestricted(
  videoId: string,
  client: ContentClient = db
): Promise<boolean> {
  const video = await client.video.findUnique({
    where: { id: videoId },
    select: { accessMode: true, folderId: true },
  });
  if (!video || video.accessMode === 'RESTRICTED') return true;
  let folderId = video.folderId;
  for (let depth = 0; folderId && depth < MAX_FOLDER_DEPTH; depth++) {
    const folder = await client.projectFolder.findUnique({
      where: { id: folderId },
      select: { accessMode: true, parentId: true },
    });
    if (!folder || folder.accessMode === 'RESTRICTED') return true;
    folderId = folder.parentId;
  }
  return folderId !== null;
}

/**
 * The folder whose subtree a listing opens public reach in: the nearest public folder at or
 * above `folderId`, so a guest who walks into a subfolder still sees the way back up. Not the
 * topmost one: the link to a public folder nested in another must not list the outer one.
 */
export async function publicListingRoot(
  folderId: string,
  client: ContentClient = db
): Promise<string> {
  let current: string | null = folderId;
  for (let depth = 0; current && depth < MAX_FOLDER_DEPTH; depth++) {
    const folder: { accessMode: ContentMode; parentId: string | null } | null =
      await client.projectFolder.findUnique({
        where: { id: current },
        select: { accessMode: true, parentId: true },
      });
    // Public reach ends at a restricted folder, so nothing above it can widen the listing.
    if (!folder || folder.accessMode === 'RESTRICTED') break;
    if (folder.accessMode === 'PUBLIC') return current;
    current = folder.parentId;
  }
  return folderId;
}

/** Whether any folder above `folderId` is restricted, which keeps the folder from being public. */
export async function hasRestrictedAncestor(
  folderId: string,
  client: ContentClient = db
): Promise<boolean> {
  let parentId = (
    await client.projectFolder.findUnique({ where: { id: folderId }, select: { parentId: true } })
  )?.parentId;
  for (let depth = 0; parentId && depth < MAX_FOLDER_DEPTH; depth++) {
    const parent = await client.projectFolder.findUnique({
      where: { id: parentId },
      select: { accessMode: true, parentId: true },
    });
    if (!parent || parent.accessMode === 'RESTRICTED') return true;
    parentId = parent.parentId;
  }
  return parentId != null;
}

export async function checkUploadDestination(
  projectId: string,
  folderId: string | null,
  targetVideoId: string | null,
  userId: string,
  client: ContentClient = db
) {
  if (!targetVideoId) return checkFolderAccess(projectId, folderId, userId, client);
  const access = await checkVideoAccess(targetVideoId, userId, client);
  if (!access.video || access.video.projectId !== projectId) return null;
  return { ...access, project: access.video.project };
}
