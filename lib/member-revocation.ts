import { InvitationStatus, ProjectMemberRole, type Prisma } from '@prisma/client';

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
