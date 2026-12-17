import { apiTokenScopeRefusal, getSession, withApiToken } from '@/lib/api-tokens';
import type { ApiTokenScope } from '@/lib/api-token-scopes';
import { NextRequest } from 'next/server';
import { revalidatePath } from 'next/cache';
import { db } from '@/lib/db';
import {
  checkFolderAccess,
  checkVideoAccess,
  hasRestrictedAncestor,
  visibleFolderWhere,
} from '@/lib/content-access';
import { accessChangeMessage } from '@/lib/content-access-copy';
import {
  ContentError,
  contentId,
  contentName,
  contentTransaction,
  confirmContentChange,
  folderSubtree,
  moveContentVideos,
} from '@/lib/content-mutations';
import { apiErrors, successResponse, withCacheControl } from '@/lib/api-response';
import { rateLimit } from '@/lib/rate-limit';
import {
  buildInvitationUrl,
  createOrRefreshInvitation,
  sendInvitationEmail,
} from '@/lib/invitations';
import { isValidEmailAddress, normalizeEmail } from '@/lib/email-validation';
import { cancelContentInvitations } from '@/lib/member-revocation';
import { logError } from '@/lib/logger';
import {
  checkEditorAddition,
  editorLimitResponse,
  getWorkspaceOwnerId,
  type EditorAdditionResult,
} from '@/lib/editor-limit';

type RouteParams = { params: Promise<{ projectId: string }> };

class EditorLimitError extends Error {
  constructor(public result: Extract<EditorAdditionResult, { ok: false }>) {
    super(result.message);
  }
}

function failure(error: unknown) {
  if (error instanceof EditorLimitError) return editorLimitResponse(error.result);
  if (error instanceof ContentError) {
    if (error.status === 403) return apiErrors.forbidden(error.message);
    if (error.status === 409) return apiErrors.conflict(error.message);
    return apiErrors.badRequest(error.message);
  }
  logError('Content operation failed', error);
  return apiErrors.internalError('Content operation failed');
}

async function handleGet(request: NextRequest, { params }: RouteParams) {
  try {
    const session = await getSession();
    if (!session?.user?.id) return apiErrors.unauthorized();
    const { projectId } = await params;
    // Public reach is left out: holding one public folder's link must not list the others.
    const folders = await db.projectFolder.findMany({
      where: { projectId, AND: visibleFolderWhere(session.user.id, false, false) },
      orderBy: { name: 'asc' },
      select: { id: true, name: true, parentId: true, accessMode: true },
    });
    const visibleIds = new Set(folders.map((f) => f.id));
    const manageable = await db.projectFolder.findMany({
      where: { projectId, AND: visibleFolderWhere(session.user.id, true) },
      select: { id: true },
    });
    const manageableIds = new Set(manageable.map((f) => f.id));
    return withCacheControl(
      successResponse({
        folders: folders.map((f) => ({
          ...f,
          parentId: f.parentId && visibleIds.has(f.parentId) ? f.parentId : null,
          canEdit: manageableIds.has(f.id),
        })),
      }),
      'private, no-store'
    );
  } catch (error) {
    return failure(error);
  }
}

// One POST does every folder job, so an API token is checked against the job it
// asked for: organising is `manage`, anything that decides who can see the
// content is `share`, and removing a folder is `delete`. Moving is both, since
// what moves takes on the access of where it lands.
const FOLDER_ACTION_SCOPES: Record<string, readonly ApiTokenScope[]> = {
  create: ['manage'],
  rename: ['manage'],
  move: ['manage', 'share'],
  moveVideos: ['manage', 'share'],
  members: ['share'],
  invite: ['share'],
  revokeMember: ['share'],
  revokeInvitation: ['share'],
  access: ['share'],
  delete: ['delete'],
};

async function handlePost(request: NextRequest, { params }: RouteParams) {
  try {
    const limited = await rateLimit(request, 'mutate');
    if (limited) return limited;
    const session = await getSession();
    if (!session?.user?.id) return apiErrors.unauthorized();
    const userId = session.user.id;
    const { projectId } = await params;
    const body = await request.json();
    const folderId = contentId(body.folderId);
    const videoId = contentId(body.videoId);
    const action = body.action;
    // Invitations send mail to an address the caller chose, so they are held to
    // the same hourly ceiling as workspace and project invitations.
    if (action === 'invite') {
      const inviteLimited = await rateLimit(request, 'invite-member');
      if (inviteLimited) return inviteLimited;
    }
    // An action this map does not know is refused below anyway; asking for
    // `manage` keeps a token from learning anything more than a browser would.
    const requiredScopes = Object.prototype.hasOwnProperty.call(FOLDER_ACTION_SCOPES, action)
      ? FOLDER_ACTION_SCOPES[action]
      : (['manage'] as const);
    for (const scope of requiredScopes) {
      const scopeRefusal = apiTokenScopeRefusal(scope);
      if (scopeRefusal) return scopeRefusal;
    }
    if (action === 'moveVideos') {
      if (
        !Array.isArray(body.videoIds) ||
        body.videoIds.length < 1 ||
        body.videoIds.length > 50 ||
        !body.videoIds.every((id: unknown) => typeof id === 'string' && id.length > 0)
      )
        throw new ContentError(400, 'Select 1 to 50 videos');
      const result = await moveContentVideos({
        projectId,
        targetProjectId: contentId(body.targetProjectId) ?? projectId,
        folderId,
        videoIds: [...new Set<string>(body.videoIds)],
        userId,
        confirmationToken: body.confirmationToken,
      });
      revalidatePath(`/projects/${projectId}`);
      return withCacheControl(successResponse(result), 'private, no-store');
    }
    const result = await contentTransaction([projectId], async (tx) => {
      const access = videoId
        ? await checkVideoAccess(videoId, userId, tx)
        : await checkFolderAccess(projectId, folderId, userId, tx);
      if (
        !access?.canEdit ||
        (videoId && (!('video' in access) || access.video?.projectId !== projectId))
      )
        throw new ContentError(403, 'Management access required');
      if (action === 'create') {
        if (videoId) throw new ContentError(400, 'A video cannot contain a folder');
        return tx.projectFolder.create({
          data: { projectId, parentId: folderId, name: contentName(body.name) },
        });
      }
      if (!folderId && !videoId) throw new ContentError(400, 'Select a folder or video');
      if (action === 'members') {
        const members = videoId
          ? await tx.videoMember.findMany({
              where: { videoId },
              include: { user: { select: { name: true, email: true } } },
            })
          : await tx.projectFolderMember.findMany({
              where: { folderId: folderId! },
              include: { user: { select: { name: true, email: true } } },
            });
        const invitations = await tx.invitation.findMany({
          where: {
            projectId,
            folderId: videoId ? null : folderId,
            videoId,
            status: 'PENDING',
            expiresAt: { gt: new Date() },
          },
          select: { id: true, email: true, role: true, token: true },
        });
        const accessMode = 'video' in access ? access.video?.accessMode : access.folder?.accessMode;
        const publicAllowed = !videoId && !(await hasRestrictedAncestor(folderId!, tx));
        return {
          publicAllowed,
          members,
          invitations: invitations.map(({ token, ...invitation }) => ({
            ...invitation,
            invitationUrl: buildInvitationUrl(token),
          })),
          accessMode,
        };
      }
      if (action === 'invite') {
        const email = typeof body.email === 'string' ? normalizeEmail(body.email) : '';
        if (!isValidEmailAddress(email) || !['ADMIN', 'COMMENTATOR'].includes(body.role))
          throw new ContentError(400, 'Valid email and role required');
        if (body.role === 'ADMIN') {
          const ownerId = await getWorkspaceOwnerId({ projectId }, tx);
          if (ownerId) {
            const allowed = await checkEditorAddition({
              ownerId,
              actorUserId: userId,
              candidate: { email },
              client: tx,
            });
            if (!allowed.ok) throw new EditorLimitError(allowed);
          }
        }
        const target = {
          projectId,
          folderId: videoId ? null : folderId,
          videoId,
          scope: videoId ? ('VIDEO' as const) : ('FOLDER' as const),
        };
        const invitation = await createOrRefreshInvitation(
          {
            ...target,
            email,
            role: body.role,
            invitedById: userId,
          },
          tx
        );
        return {
          invitation,
          targetName: 'video' in access ? access.video!.title : access.folder!.name,
        };
      }
      if (action === 'revokeMember') {
        const memberId = contentId(body.memberId);
        if (!memberId) throw new ContentError(400, 'Member required');
        const removed = videoId
          ? await tx.videoMember.findFirst({
              where: { id: memberId, videoId },
              select: { userId: true },
            })
          : await tx.projectFolderMember.findFirst({
              where: { id: memberId, folderId: folderId! },
              select: { userId: true },
            });
        if (videoId) await tx.videoMember.deleteMany({ where: { id: memberId, videoId } });
        else
          await tx.projectFolderMember.deleteMany({ where: { id: memberId, folderId: folderId! } });
        if (removed) {
          // Invitations outlive the grant that let the person send them, and one
          // waiting for the person would give the grant straight back. Both are
          // withdrawn wherever the person can no longer manage the content. A
          // folder or video further down that they hold a grant of their own on,
          // or that something wider still covers, keeps its invitations.
          const lost = { folderIds: [] as string[], videoIds: [] as string[] };
          if (videoId) {
            lost.videoIds.push(videoId);
          } else {
            for (const id of await folderSubtree(tx, projectId, folderId!)) {
              const remaining = await checkFolderAccess(projectId, id, removed.userId, tx);
              if (!remaining?.canEdit) lost.folderIds.push(id);
            }
            const invited = await tx.video.findMany({
              where: {
                projectId,
                folderId: { in: lost.folderIds },
                invitations: { some: { status: 'PENDING' } },
              },
              select: { id: true },
            });
            lost.videoIds.push(...invited.map((video) => video.id));
          }
          const stillManaged = new Set<string>();
          for (const id of lost.videoIds) {
            const remaining = await checkVideoAccess(id, removed.userId, tx);
            if (remaining?.canEdit) stillManaged.add(id);
          }
          await cancelContentInvitations(tx, removed.userId, {
            projectId,
            folderIds: lost.folderIds,
            videoIds: lost.videoIds.filter((id) => !stillManaged.has(id)),
          });
        }
        return { removed: true };
      }
      if (action === 'revokeInvitation') {
        await tx.invitation.updateMany({
          where: {
            id: contentId(body.invitationId) ?? '',
            projectId,
            folderId: videoId ? null : folderId,
            videoId,
          },
          data: { status: 'CANCELED' },
        });
        return { removed: true };
      }
      if (action === 'rename' && folderId && !videoId)
        return tx.projectFolder.update({
          where: { id: folderId },
          data: { name: contentName(body.name) },
        });
      if (action === 'delete' && folderId && !videoId) {
        const [children, videos] = await Promise.all([
          tx.projectFolder.count({ where: { parentId: folderId } }),
          tx.video.count({ where: { folderId } }),
        ]);
        if (children || videos) throw new ContentError(409, 'Only empty folders can be deleted');
        await tx.projectFolder.delete({ where: { id: folderId } });
        return { deleted: true };
      }
      if (action === 'access' || (action === 'move' && folderId && !videoId)) {
        // Only a folder can be public: a single video is shared with a share link instead.
        const modes = videoId ? ['INHERIT', 'RESTRICTED'] : ['INHERIT', 'RESTRICTED', 'PUBLIC'];
        if (action === 'access' && !modes.includes(body.accessMode))
          throw new ContentError(400, 'Invalid access mode');
        if (
          action === 'access' &&
          body.accessMode === 'PUBLIC' &&
          (await hasRestrictedAncestor(folderId!, tx))
        )
          throw new ContentError(400, 'A folder inside a restricted folder cannot be public');
        const currentMode =
          'video' in access ? access.video?.accessMode : access.folder?.accessMode;
        // Video links are revoked when access changes. Going between INHERIT and PUBLIC
        // leaves the subtree just as unrestricted as before, so the links keep working.
        const keepsLinks =
          action === 'access' &&
          !videoId &&
          body.accessMode !== 'RESTRICTED' &&
          currentMode !== 'RESTRICTED';
        const parentId = contentId(body.parentId);
        const subtree = folderId ? await folderSubtree(tx, projectId, folderId) : [];
        if (action === 'move') {
          if (parentId && subtree.includes(parentId))
            throw new ContentError(400, 'A folder cannot move into itself or its descendants');
          const destination = await checkFolderAccess(projectId, parentId, userId, tx);
          if (!destination?.canEdit)
            throw new ContentError(403, 'Destination management access required');
        }
        const operation = { action, folderId, videoId, parentId, accessMode: body.accessMode };
        // Public reach ends at a restricted folder. Public folders that end up below one go
        // back to INHERIT instead of lying dormant until the restriction is lifted.
        const endsBelowRestricted =
          !videoId &&
          (action === 'access'
            ? body.accessMode === 'RESTRICTED'
            : !!parentId &&
              ((
                await tx.projectFolder.findUnique({
                  where: { id: parentId },
                  select: { accessMode: true },
                })
              )?.accessMode === 'RESTRICTED' ||
                (await hasRestrictedAncestor(parentId, tx))));
        const closedPublic = endsBelowRestricted
          ? await tx.projectFolder.findMany({
              where: {
                id: { in: subtree.filter((id) => action === 'move' || id !== folderId) },
                accessMode: 'PUBLIC',
              },
              select: { id: true },
            })
          : [];
        const linkCount = keepsLinks
          ? 0
          : await tx.shareLink.count({
              where: videoId ? { videoId } : { video: { folderId: { in: subtree } } },
            });
        const accessMessage = accessChangeMessage(body.accessMode);
        const message =
          (action === 'access'
            ? accessMessage
            : 'Inherited content will use the destination’s access. Restricted content keeps its invited members.') +
          (linkCount > 0
            ? ` ${linkCount} existing video link${linkCount === 1 ? '' : 's'} will be revoked.`
            : '') +
          (closedPublic.length > 0
            ? ` ${closedPublic.length} public folder link${closedPublic.length === 1 ? '' : 's'} will stop working.`
            : '');
        const confirmation = await confirmContentChange(
          tx,
          [projectId],
          userId,
          operation,
          body.confirmationToken,
          message
        );
        if (confirmation) return confirmation;
        if (closedPublic.length > 0)
          await tx.projectFolder.updateMany({
            where: { id: { in: closedPublic.map((folder) => folder.id) } },
            data: { accessMode: 'INHERIT' },
          });
        if (!keepsLinks)
          await tx.shareLink.deleteMany({
            where: videoId ? { videoId } : { video: { folderId: { in: subtree } } },
          });
        if (videoId)
          return tx.video.update({ where: { id: videoId }, data: { accessMode: body.accessMode } });
        return tx.projectFolder.update({
          where: { id: folderId! },
          data: action === 'access' ? { accessMode: body.accessMode } : { parentId },
        });
      }
      throw new ContentError(400, 'Unknown folder operation');
    });
    if ('invitation' in result && result.invitation && result.targetName !== undefined) {
      const invitationUrl = buildInvitationUrl(result.invitation.token);
      const emailSent = await sendInvitationEmail({
        to: result.invitation.email,
        inviterName: session.user.name || 'A team member',
        role: result.invitation.role,
        scope: result.invitation.scope,
        targetName: result.targetName,
        invitationUrl,
      });
      return withCacheControl(successResponse({ invitationUrl, emailSent }), 'private, no-store');
    }
    revalidatePath(`/projects/${projectId}`);
    revalidatePath('/shared');
    return withCacheControl(successResponse(result), 'private, no-store');
  } catch (error) {
    return failure(error);
  }
}

export const GET = withApiToken('read', handleGet);
export const POST = withApiToken(['manage', 'share', 'delete'], handlePost);
