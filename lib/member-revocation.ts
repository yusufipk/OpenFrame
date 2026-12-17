import { InvitationStatus, ProjectMemberRole, type Prisma } from '@prisma/client';
import { MAX_FOLDER_DEPTH, visibleFolderWhere, visibleVideoWhere } from '@/lib/content-access';

type Scope = { workspaceId: string } | { projectId: string };

function projectFilter(scope: Scope): Prisma.ProjectWhereInput {
  return 'workspaceId' in scope ? { workspaceId: scope.workspaceId } : { id: scope.projectId };
}

function invitationFilter(scope: Scope): Prisma.InvitationWhereInput {
  return 'workspaceId' in scope
    ? { OR: [{ workspaceId: scope.workspaceId }, { project: { workspaceId: scope.workspaceId } }] }
    : { projectId: scope.projectId };
}

/**
 * Cancels the invitations a person sent inside a workspace or project that
 * nobody has accepted yet. An invitation outlives the right to send it unless
 * it is withdrawn, so someone leaving could otherwise keep a way back in
 * through an address of their own.
 */
export async function cancelIssuedInvitations(
  tx: Prisma.TransactionClient,
  userId: string,
  scope: Scope
): Promise<void> {
  await tx.invitation.updateMany({
    where: { invitedById: userId, status: InvitationStatus.PENDING, ...invitationFilter(scope) },
    data: { status: InvitationStatus.CANCELED },
  });
}

/**
 * Removes the folder and video grants a person holds inside a workspace or
 * project. They are separate rows from the membership, so deleting the
 * membership alone leaves the person able to open whatever those rows cover.
 */
export async function revokeScopedGrants(
  tx: Prisma.TransactionClient,
  userId: string,
  scope: Scope
): Promise<void> {
  await tx.projectFolderMember.deleteMany({
    where: { userId, folder: { project: projectFilter(scope) } },
  });
  await tx.videoMember.deleteMany({
    where: { userId, video: { project: projectFilter(scope) } },
  });
}

/** Brings a person's folder and video grants down to commenting, after a demotion. */
export async function downgradeScopedGrants(
  tx: Prisma.TransactionClient,
  userId: string,
  scope: Scope
): Promise<void> {
  await tx.projectFolderMember.updateMany({
    where: { userId, role: ProjectMemberRole.ADMIN, folder: { project: projectFilter(scope) } },
    data: { role: ProjectMemberRole.COMMENTATOR },
  });
  await tx.videoMember.updateMany({
    where: { userId, role: ProjectMemberRole.ADMIN, video: { project: projectFilter(scope) } },
    data: { role: ProjectMemberRole.COMMENTATOR },
  });
}

/**
 * Withdraws the invitations still waiting for a person inside a workspace or
 * project. One sent before they were removed, or one that would hand back the
 * role they were just taken down from, is otherwise a way straight back in.
 * `adminOnly` is for a demotion, where invitations to comment stay.
 */
export async function cancelPendingInvitationsFor(
  tx: Prisma.TransactionClient,
  userId: string,
  scope: Scope,
  options: { adminOnly?: boolean } = {}
): Promise<void> {
  const person = await tx.user.findUnique({ where: { id: userId }, select: { email: true } });
  if (!person?.email) return;
  await tx.invitation.updateMany({
    where: {
      email: { equals: person.email, mode: 'insensitive' },
      status: InvitationStatus.PENDING,
      ...(options.adminOnly ? { role: 'ADMIN' as const } : {}),
      ...invitationFilter(scope),
    },
    data: { status: InvitationStatus.CANCELED },
  });
}

/**
 * The folders and videos a folder grant reached that the person can no longer
 * manage once the grant is gone.
 *
 * A grant reaches down through the folders and videos that inherit from the
 * folder it is on and stops at a restricted one, which admits only the people
 * named on it. Whatever the person still manages some other way is left out: a
 * grant of their own further down, or a wider one that still covers the folder.
 * Worked out in three queries however large the project is, because it runs
 * inside the transaction that holds the project.
 */
export async function contentLostWithFolderGrant(
  tx: Prisma.TransactionClient,
  userId: string,
  projectId: string,
  folderId: string
): Promise<{ folderIds: string[]; videoIds: string[] }> {
  const folders = await tx.projectFolder.findMany({
    where: { projectId },
    select: { id: true, parentId: true, accessMode: true },
  });
  const covered = new Set([folderId]);
  for (let depth = 0; depth < MAX_FOLDER_DEPTH; depth++) {
    for (const folder of folders) {
      if (folder.parentId && covered.has(folder.parentId) && folder.accessMode !== 'RESTRICTED') {
        covered.add(folder.id);
      }
    }
  }
  const stillManaged = await tx.projectFolder.findMany({
    where: { id: { in: [...covered] }, AND: visibleFolderWhere(userId, true) },
    select: { id: true },
  });
  const kept = new Set(stillManaged.map((folder) => folder.id));
  const folderIds = [...covered].filter((id) => !kept.has(id));
  const videos = await tx.video.findMany({
    where: {
      projectId,
      folderId: { in: folderIds },
      accessMode: 'INHERIT',
      invitations: { some: { status: InvitationStatus.PENDING } },
      NOT: visibleVideoWhere(userId, true),
    },
    select: { id: true },
  });
  return { folderIds, videoIds: videos.map((video) => video.id) };
}

/**
 * The same two withdrawals on the folders and videos given: the invitations a
 * person sent there, and the ones waiting for them. Used when their grant on a
 * folder or video is taken away, for the content they can no longer manage.
 */
export async function cancelContentInvitations(
  tx: Prisma.TransactionClient,
  userId: string,
  target: { projectId: string; folderIds: string[]; videoIds: string[] }
): Promise<void> {
  if (target.folderIds.length === 0 && target.videoIds.length === 0) return;
  const where: Prisma.InvitationWhereInput = {
    OR: [{ folderId: { in: target.folderIds } }, { videoId: { in: target.videoIds } }],
  };
  const person = await tx.user.findUnique({ where: { id: userId }, select: { email: true } });
  await tx.invitation.updateMany({
    where: {
      projectId: target.projectId,
      status: InvitationStatus.PENDING,
      AND: [
        where,
        {
          OR: [
            { invitedById: userId },
            ...(person?.email
              ? [{ email: { equals: person.email, mode: 'insensitive' as const } }]
              : []),
          ],
        },
      ],
    },
    data: { status: InvitationStatus.CANCELED },
  });
}
