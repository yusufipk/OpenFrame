// What a person keeps after they are removed or demoted.
//
// A folder or video grant is its own row, and so is an invitation somebody
// sent. Deleting the membership alone used to leave both in place: the person
// kept opening what the grant covered, and a link they had mailed to another
// address of theirs still let them back in.

import { describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import {
  DELETE as removeWorkspaceMember,
  PATCH as changeWorkspaceRole,
} from '@/app/api/workspaces/[workspaceId]/members/[memberId]/route';
import {
  DELETE as removeProjectMember,
  PATCH as changeProjectRole,
} from '@/app/api/projects/[projectId]/members/[memberId]/route';
import { POST as folderAction } from '@/app/api/projects/[projectId]/folders/route';
import { POST as createWorkspace } from '@/app/api/workspaces/route';
import { POST as createProject } from '@/app/api/projects/route';
import { POST as createVideo } from '@/app/api/projects/[projectId]/videos/route';
import { sendInvitationEmail } from '@/lib/invitations';
import { apiRequest, callRoute } from '../helpers/request';
import { mailTo } from '../helpers/mail';
import { signedInAs } from '../helpers/session';
import {
  addProjectMember,
  addWorkspaceMember,
  createInvitation,
  createProject as seedExtraProject,
  createSubscribedUser,
  createUser,
  seedProject,
} from '../factories';

async function fixture() {
  const scenario = await seedProject();
  const member = await createUser();
  const folder = await db.projectFolder.create({
    data: { projectId: scenario.project.id, name: 'Restricted', accessMode: 'RESTRICTED' },
  });
  const video = await db.video.create({
    data: { projectId: scenario.project.id, title: 'Restricted cut', accessMode: 'RESTRICTED' },
  });
  // The same person holds grants in a workspace this test never touches.
  const elsewhere = await seedProject();
  const otherFolder = await db.projectFolder.create({
    data: { projectId: elsewhere.project.id, name: 'Elsewhere' },
  });
  await db.projectFolderMember.create({ data: { folderId: otherFolder.id, userId: member.id } });
  await createInvitation({
    invitedById: member.id,
    scope: 'PROJECT',
    projectId: elsewhere.project.id,
  });
  return { ...scenario, member, folder, video, elsewhere };
}

async function grant(f: Awaited<ReturnType<typeof fixture>>, role: 'ADMIN' | 'COMMENTATOR') {
  await db.projectFolderMember.create({
    data: { folderId: f.folder.id, userId: f.member.id, role },
  });
  await db.videoMember.create({ data: { videoId: f.video.id, userId: f.member.id, role } });
}

function invitationsSentBy(userId: string, status: 'PENDING' | 'CANCELED') {
  return db.invitation.count({ where: { invitedById: userId, status } });
}

describe('removing a workspace member', () => {
  it('takes their folder and video grants and withdraws the invitations they sent', async () => {
    const f = await fixture();
    const membership = await addWorkspaceMember({
      workspaceId: f.workspace.id,
      userId: f.member.id,
      role: 'ADMIN',
    });
    await grant(f, 'ADMIN');
    await createInvitation({
      invitedById: f.member.id,
      scope: 'WORKSPACE',
      workspaceId: f.workspace.id,
    });
    await createInvitation({ invitedById: f.member.id, scope: 'PROJECT', projectId: f.project.id });
    const ownersInvitation = await createInvitation({
      invitedById: f.owner.id,
      scope: 'WORKSPACE',
      workspaceId: f.workspace.id,
    });
    signedInAs(f.owner);

    const response = await callRoute(
      removeWorkspaceMember,
      apiRequest(`/api/workspaces/${f.workspace.id}/members/${membership.id}`, {
        method: 'DELETE',
      }),
      { workspaceId: f.workspace.id, memberId: membership.id }
    );

    expect(response.status).toBe(200);
    expect(await db.projectFolderMember.count({ where: { folderId: f.folder.id } })).toBe(0);
    expect(await db.videoMember.count({ where: { videoId: f.video.id } })).toBe(0);
    expect(await invitationsSentBy(f.member.id, 'CANCELED')).toBe(2);
    // Nothing outside this workspace moves, and nobody else's invitations do.
    expect(await db.projectFolderMember.count({ where: { userId: f.member.id } })).toBe(1);
    expect(await invitationsSentBy(f.member.id, 'PENDING')).toBe(1);
    expect(
      (await db.invitation.findUniqueOrThrow({ where: { id: ownersInvitation.id } })).status
    ).toBe('PENDING');
  });

  it('brings their grants down to commenting when they are demoted', async () => {
    const f = await fixture();
    const membership = await addWorkspaceMember({
      workspaceId: f.workspace.id,
      userId: f.member.id,
      role: 'ADMIN',
    });
    await grant(f, 'ADMIN');
    await addProjectMember({ projectId: f.project.id, userId: f.member.id, role: 'ADMIN' });
    await createInvitation({ invitedById: f.member.id, scope: 'PROJECT', projectId: f.project.id });
    signedInAs(f.owner);

    const response = await callRoute(
      changeWorkspaceRole,
      apiRequest(`/api/workspaces/${f.workspace.id}/members/${membership.id}`, {
        method: 'PATCH',
        body: { role: 'COMMENTATOR' },
      }),
      { workspaceId: f.workspace.id, memberId: membership.id }
    );

    expect(response.status).toBe(200);
    expect(
      (await db.projectFolderMember.findFirstOrThrow({ where: { folderId: f.folder.id } })).role
    ).toBe('COMMENTATOR');
    expect((await db.videoMember.findFirstOrThrow({ where: { videoId: f.video.id } })).role).toBe(
      'COMMENTATOR'
    );
    expect(
      (await db.projectMember.findFirstOrThrow({ where: { projectId: f.project.id } })).role
    ).toBe('COMMENTATOR');
    expect(await invitationsSentBy(f.member.id, 'CANCELED')).toBe(1);
  });
});

describe('removing a project member', () => {
  it('takes their grants inside the project and withdraws their invitations', async () => {
    const f = await fixture();
    const membership = await addProjectMember({
      projectId: f.project.id,
      userId: f.member.id,
      role: 'ADMIN',
    });
    await grant(f, 'COMMENTATOR');
    const sibling = await seedExtraProject({ ownerId: f.owner.id, workspaceId: f.workspace.id });
    const siblingFolder = await db.projectFolder.create({
      data: { projectId: sibling.id, name: 'Sibling' },
    });
    await db.projectFolderMember.create({
      data: { folderId: siblingFolder.id, userId: f.member.id },
    });
    await createInvitation({ invitedById: f.member.id, scope: 'PROJECT', projectId: f.project.id });
    signedInAs(f.owner);

    const response = await callRoute(
      removeProjectMember,
      apiRequest(`/api/projects/${f.project.id}/members/${membership.id}`, { method: 'DELETE' }),
      { projectId: f.project.id, memberId: membership.id }
    );

    expect(response.status).toBe(200);
    expect(await db.projectFolderMember.count({ where: { folderId: f.folder.id } })).toBe(0);
    expect(await db.videoMember.count({ where: { videoId: f.video.id } })).toBe(0);
    expect(await db.projectFolderMember.count({ where: { folderId: siblingFolder.id } })).toBe(1);
    expect(await invitationsSentBy(f.member.id, 'CANCELED')).toBe(1);
  });

  it('leaves a workspace admin what the workspace still entitles them to', async () => {
    const f = await fixture();
    await addWorkspaceMember({ workspaceId: f.workspace.id, userId: f.member.id, role: 'ADMIN' });
    const membership = await addProjectMember({ projectId: f.project.id, userId: f.member.id });
    await grant(f, 'ADMIN');
    await createInvitation({ invitedById: f.member.id, scope: 'PROJECT', projectId: f.project.id });
    signedInAs(f.owner);

    await callRoute(
      removeProjectMember,
      apiRequest(`/api/projects/${f.project.id}/members/${membership.id}`, { method: 'DELETE' }),
      { projectId: f.project.id, memberId: membership.id }
    );

    expect(await db.projectFolderMember.count({ where: { folderId: f.folder.id } })).toBe(1);
    expect(await invitationsSentBy(f.member.id, 'CANCELED')).toBe(0);
  });

  it('brings their grants down when a project admin is made a commenter', async () => {
    const f = await fixture();
    const membership = await addProjectMember({
      projectId: f.project.id,
      userId: f.member.id,
      role: 'ADMIN',
    });
    await grant(f, 'ADMIN');
    signedInAs(f.owner);

    const response = await callRoute(
      changeProjectRole,
      apiRequest(`/api/projects/${f.project.id}/members/${membership.id}`, {
        method: 'PATCH',
        body: { role: 'COMMENTATOR' },
      }),
      { projectId: f.project.id, memberId: membership.id }
    );

    expect(response.status).toBe(200);
    expect(
      (await db.projectFolderMember.findFirstOrThrow({ where: { folderId: f.folder.id } })).role
    ).toBe('COMMENTATOR');
    expect((await db.videoMember.findFirstOrThrow({ where: { videoId: f.video.id } })).role).toBe(
      'COMMENTATOR'
    );
  });
});

describe('what the workspace still gives a removed project member', () => {
  // Removed from the project but still a commenter in the workspace: the person
  // keeps seeing the project, so the grants stay, but not as an editor.
  it('brings their grants down to commenting when the workspace only lets them comment', async () => {
    const f = await fixture();
    await addWorkspaceMember({ workspaceId: f.workspace.id, userId: f.member.id });
    const membership = await addProjectMember({
      projectId: f.project.id,
      userId: f.member.id,
      role: 'ADMIN',
    });
    await grant(f, 'ADMIN');
    await createInvitation({ invitedById: f.member.id, scope: 'PROJECT', projectId: f.project.id });
    signedInAs(f.owner);

    const response = await callRoute(
      removeProjectMember,
      apiRequest(`/api/projects/${f.project.id}/members/${membership.id}`, { method: 'DELETE' }),
      { projectId: f.project.id, memberId: membership.id }
    );

    expect(response.status).toBe(200);
    expect(
      (await db.projectFolderMember.findFirstOrThrow({ where: { folderId: f.folder.id } })).role
    ).toBe('COMMENTATOR');
    expect((await db.videoMember.findFirstOrThrow({ where: { videoId: f.video.id } })).role).toBe(
      'COMMENTATOR'
    );
    expect(await invitationsSentBy(f.member.id, 'CANCELED')).toBe(1);
  });
});

// An invitation waiting for someone is a membership they have not picked up yet.
// Left in place, it undoes the removal or the demotion the next time they open it.
describe('invitations waiting for the person', () => {
  async function waitingFor(
    f: Awaited<ReturnType<typeof fixture>>,
    input: Partial<Parameters<typeof createInvitation>[0]>
  ) {
    return createInvitation({
      invitedById: f.owner.id,
      email: f.member.email!.toUpperCase(),
      scope: 'PROJECT',
      projectId: f.project.id,
      ...input,
    });
  }

  async function statusOf(invitation: { id: string }) {
    return (await db.invitation.findUniqueOrThrow({ where: { id: invitation.id } })).status;
  }

  it('are withdrawn across the workspace when they are removed from it', async () => {
    const f = await fixture();
    const membership = await addWorkspaceMember({
      workspaceId: f.workspace.id,
      userId: f.member.id,
    });
    const toWorkspace = await waitingFor(f, {
      scope: 'WORKSPACE',
      workspaceId: f.workspace.id,
      projectId: null,
      role: 'ADMIN',
    });
    const toProject = await waitingFor(f, {});
    const toFolder = await waitingFor(f, { scope: 'FOLDER', folderId: f.folder.id });
    const elsewhere = await waitingFor(f, { projectId: f.elsewhere.project.id });
    const somebodyElse = await createInvitation({
      invitedById: f.owner.id,
      scope: 'PROJECT',
      projectId: f.project.id,
    });
    signedInAs(f.owner);

    await callRoute(
      removeWorkspaceMember,
      apiRequest(`/api/workspaces/${f.workspace.id}/members/${membership.id}`, {
        method: 'DELETE',
      }),
      { workspaceId: f.workspace.id, memberId: membership.id }
    );

    expect(await statusOf(toWorkspace)).toBe('CANCELED');
    expect(await statusOf(toProject)).toBe('CANCELED');
    expect(await statusOf(toFolder)).toBe('CANCELED');
    expect(await statusOf(elsewhere)).toBe('PENDING');
    expect(await statusOf(somebodyElse)).toBe('PENDING');
  });

  it('lose only the editor ones when they are demoted', async () => {
    const f = await fixture();
    const membership = await addWorkspaceMember({
      workspaceId: f.workspace.id,
      userId: f.member.id,
      role: 'ADMIN',
    });
    const asEditor = await waitingFor(f, { role: 'ADMIN' });
    const asCommenter = await waitingFor(f, {
      scope: 'FOLDER',
      folderId: f.folder.id,
      role: 'COMMENTATOR',
    });
    signedInAs(f.owner);

    await callRoute(
      changeWorkspaceRole,
      apiRequest(`/api/workspaces/${f.workspace.id}/members/${membership.id}`, {
        method: 'PATCH',
        body: { role: 'COMMENTATOR' },
      }),
      { workspaceId: f.workspace.id, memberId: membership.id }
    );

    expect(await statusOf(asEditor)).toBe('CANCELED');
    expect(await statusOf(asCommenter)).toBe('PENDING');
  });

  it('are withdrawn inside the project when they are removed from it', async () => {
    const f = await fixture();
    const membership = await addProjectMember({ projectId: f.project.id, userId: f.member.id });
    const toVideo = await waitingFor(f, { scope: 'VIDEO', videoId: f.video.id, role: 'ADMIN' });
    const elsewhere = await waitingFor(f, { projectId: f.elsewhere.project.id });
    signedInAs(f.owner);

    await callRoute(
      removeProjectMember,
      apiRequest(`/api/projects/${f.project.id}/members/${membership.id}`, { method: 'DELETE' }),
      { projectId: f.project.id, memberId: membership.id }
    );

    expect(await statusOf(toVideo)).toBe('CANCELED');
    expect(await statusOf(elsewhere)).toBe('PENDING');
  });
});

describe('taking a folder or video grant away', () => {
  function revoke(f: Awaited<ReturnType<typeof fixture>>, body: Record<string, unknown>) {
    return callRoute(
      folderAction,
      apiRequest(`/api/projects/${f.project.id}/folders`, {
        body: { action: 'revokeMember', ...body },
      }),
      { projectId: f.project.id }
    );
  }

  async function folderAdmin(f: Awaited<ReturnType<typeof fixture>>) {
    const inner = await db.projectFolder.create({
      data: { projectId: f.project.id, name: 'Inner', parentId: f.folder.id },
    });
    const clip = await db.video.create({
      data: { projectId: f.project.id, title: 'Clip in the folder', folderId: inner.id },
    });
    const grantRow = await db.projectFolderMember.create({
      data: { folderId: f.folder.id, userId: f.member.id, role: 'ADMIN' },
    });
    const sent = {
      onFolder: await createInvitation({
        invitedById: f.member.id,
        scope: 'FOLDER',
        projectId: f.project.id,
        folderId: f.folder.id,
        role: 'ADMIN',
      }),
      below: await createInvitation({
        invitedById: f.member.id,
        scope: 'FOLDER',
        projectId: f.project.id,
        folderId: inner.id,
      }),
      onClip: await createInvitation({
        invitedById: f.member.id,
        scope: 'VIDEO',
        projectId: f.project.id,
        videoId: clip.id,
      }),
    };
    const waiting = await createInvitation({
      invitedById: f.owner.id,
      email: f.member.email!,
      scope: 'FOLDER',
      projectId: f.project.id,
      folderId: f.folder.id,
      role: 'ADMIN',
    });
    const untouched = {
      ownersOnFolder: await createInvitation({
        invitedById: f.owner.id,
        scope: 'FOLDER',
        projectId: f.project.id,
        folderId: f.folder.id,
      }),
      membersOnOtherVideo: await createInvitation({
        invitedById: f.member.id,
        scope: 'VIDEO',
        projectId: f.project.id,
        videoId: f.video.id,
      }),
    };
    return { grantRow, sent, waiting, untouched };
  }

  async function statuses(rows: Record<string, { id: string }>) {
    const result: Record<string, string> = {};
    for (const [name, row] of Object.entries(rows)) {
      result[name] = (await db.invitation.findUniqueOrThrow({ where: { id: row.id } })).status;
    }
    return result;
  }

  it('withdraws what the person sent for that folder and below, and what was waiting for them', async () => {
    const f = await fixture();
    const admin = await folderAdmin(f);
    signedInAs(f.owner);

    const response = await revoke(f, { folderId: f.folder.id, memberId: admin.grantRow.id });

    expect(response.status).toBe(200);
    expect(await db.projectFolderMember.count({ where: { folderId: f.folder.id } })).toBe(0);
    expect(await statuses(admin.sent)).toEqual({
      onFolder: 'CANCELED',
      below: 'CANCELED',
      onClip: 'CANCELED',
    });
    expect(await statuses({ waiting: admin.waiting })).toEqual({ waiting: 'CANCELED' });
    expect(await statuses(admin.untouched)).toEqual({
      ownersOnFolder: 'PENDING',
      membersOnOtherVideo: 'PENDING',
    });
  });

  it('keeps what belongs to a folder or video further down that the person still manages', async () => {
    const f = await fixture();
    const admin = await folderAdmin(f);
    const inner = await db.projectFolder.findFirstOrThrow({ where: { parentId: f.folder.id } });
    const deeper = await db.projectFolder.create({
      data: { projectId: f.project.id, name: 'Deeper', parentId: inner.id },
    });
    const looseClip = await db.video.create({
      data: { projectId: f.project.id, title: 'Clip beside Inner', folderId: f.folder.id },
    });
    const ownClip = await db.video.create({
      data: { projectId: f.project.id, title: 'Their own clip', folderId: f.folder.id },
    });
    // Grants of the person's own, under the folder they are being taken off.
    await db.projectFolderMember.create({
      data: { folderId: inner.id, userId: f.member.id, role: 'ADMIN' },
    });
    await db.videoMember.create({
      data: { videoId: ownClip.id, userId: f.member.id, role: 'ADMIN' },
    });
    const sentFrom = (target: { folderId?: string; videoId?: string }) =>
      createInvitation({
        invitedById: f.member.id,
        scope: target.videoId ? 'VIDEO' : 'FOLDER',
        projectId: f.project.id,
        ...target,
      });
    const further = {
      onDeeper: await sentFrom({ folderId: deeper.id }),
      onLooseClip: await sentFrom({ videoId: looseClip.id }),
      onOwnClip: await sentFrom({ videoId: ownClip.id }),
      waitingOnInner: await createInvitation({
        invitedById: f.owner.id,
        email: f.member.email!,
        scope: 'FOLDER',
        projectId: f.project.id,
        folderId: inner.id,
        role: 'ADMIN',
      }),
    };
    signedInAs(f.owner);

    const response = await revoke(f, { folderId: f.folder.id, memberId: admin.grantRow.id });

    expect(response.status).toBe(200);
    expect(await statuses(admin.sent)).toEqual({
      onFolder: 'CANCELED',
      below: 'PENDING',
      onClip: 'PENDING',
    });
    expect(await statuses(further)).toEqual({
      onDeeper: 'PENDING',
      onLooseClip: 'CANCELED',
      onOwnClip: 'PENDING',
      waitingOnInner: 'PENDING',
    });
    expect(await statuses({ waiting: admin.waiting })).toEqual({ waiting: 'CANCELED' });
  });

  // A restricted folder or video admits only the people named on it, so a grant
  // on the folder above never reached it and taking that grant away changes
  // nothing there.
  it('leaves a restricted folder or video below alone', async () => {
    const f = await fixture();
    const admin = await folderAdmin(f);
    const restricted = await db.projectFolder.create({
      data: {
        projectId: f.project.id,
        name: 'Restricted',
        parentId: f.folder.id,
        accessMode: 'RESTRICTED',
      },
    });
    const restrictedClip = await db.video.create({
      data: {
        projectId: f.project.id,
        title: 'Restricted clip',
        folderId: f.folder.id,
        accessMode: 'RESTRICTED',
      },
    });
    const waitingOn = (target: { folderId?: string; videoId?: string }) =>
      createInvitation({
        invitedById: f.owner.id,
        email: f.member.email!,
        scope: target.videoId ? 'VIDEO' : 'FOLDER',
        projectId: f.project.id,
        role: 'ADMIN',
        ...target,
      });
    const apart = {
      onRestrictedFolder: await waitingOn({ folderId: restricted.id }),
      onRestrictedClip: await waitingOn({ videoId: restrictedClip.id }),
    };
    signedInAs(f.owner);

    const response = await revoke(f, { folderId: f.folder.id, memberId: admin.grantRow.id });

    expect(response.status).toBe(200);
    expect(await statuses(admin.sent)).toEqual({
      onFolder: 'CANCELED',
      below: 'CANCELED',
      onClip: 'CANCELED',
    });
    expect(await statuses(apart)).toEqual({
      onRestrictedFolder: 'PENDING',
      onRestrictedClip: 'PENDING',
    });
  });

  it('leaves the invitations of someone who still manages the project', async () => {
    const f = await fixture();
    const admin = await folderAdmin(f);
    await addProjectMember({ projectId: f.project.id, userId: f.member.id, role: 'ADMIN' });
    signedInAs(f.owner);

    await revoke(f, { folderId: f.folder.id, memberId: admin.grantRow.id });

    expect(await statuses(admin.sent)).toEqual({
      onFolder: 'PENDING',
      below: 'PENDING',
      onClip: 'PENDING',
    });
  });

  it('does the same for a grant on one video', async () => {
    const f = await fixture();
    const grantRow = await db.videoMember.create({
      data: { videoId: f.video.id, userId: f.member.id, role: 'ADMIN' },
    });
    const sent = await createInvitation({
      invitedById: f.member.id,
      scope: 'VIDEO',
      projectId: f.project.id,
      videoId: f.video.id,
    });
    const elsewhere = await createInvitation({
      invitedById: f.member.id,
      scope: 'FOLDER',
      projectId: f.project.id,
      folderId: f.folder.id,
    });
    signedInAs(f.owner);

    const response = await revoke(f, { videoId: f.video.id, memberId: grantRow.id });

    expect(response.status).toBe(200);
    expect(await statuses({ sent, elsewhere })).toEqual({
      sent: 'CANCELED',
      elsewhere: 'PENDING',
    });
  });
});

describe('invitation and naming limits', () => {
  // A folder or video invitation mails an address the caller chose, the same
  // as a workspace invitation, so it shares that hourly ceiling.
  it('holds folder invitations to the hourly invitation ceiling', async () => {
    vi.stubEnv('DISABLE_RATE_LIMIT', 'false');
    const f = await fixture();
    signedInAs(f.owner);
    const invite = (n: number) =>
      callRoute(
        folderAction,
        apiRequest(`/api/projects/${f.project.id}/folders`, {
          body: {
            action: 'invite',
            folderId: f.folder.id,
            email: `guest-${n}@example.com`,
            role: 'COMMENTATOR',
          },
          headers: { 'cf-connecting-ip': '203.0.113.9' },
        }),
        { projectId: f.project.id }
      );

    const statuses: number[] = [];
    for (let n = 0; n < 31; n++) statuses.push((await invite(n)).status);

    expect(statuses.slice(0, 30).every((status) => status === 200)).toBe(true);
    expect(statuses[30]).toBe(429);
    expect(await db.invitation.count({ where: { folderId: f.folder.id } })).toBe(30);
  });

  it('stops mailing one address after a few invitations in an hour', async () => {
    vi.stubEnv('DISABLE_RATE_LIMIT', 'false');
    const send = () =>
      sendInvitationEmail({
        to: 'Flooded@Example.com',
        inviterName: 'Ada',
        role: 'COMMENTATOR',
        scope: 'FOLDER',
        targetName: 'Rough cuts',
        invitationUrl: 'https://app.example.test/invitations/accept?token=x',
      });

    const results: boolean[] = [];
    for (let n = 0; n < 7; n++) results.push(await send());

    expect(results).toEqual([true, true, true, true, true, false, false]);
    expect(mailTo('flooded@example.com')).toHaveLength(5);
  });

  it('refuses a workspace, project or video name long enough to be a payload', async () => {
    // A paying owner, so the workspace route gets as far as reading the name.
    const { owner, workspace, project } = await seedProject({
      ownerUser: await createSubscribedUser(),
    });
    signedInAs(owner);
    const long = 'x'.repeat(101);

    const workspaceResponse = await callRoute(
      createWorkspace,
      apiRequest('/api/workspaces', { body: { name: long } })
    );
    const projectResponse = await callRoute(
      createProject,
      apiRequest('/api/projects', { body: { name: long, workspaceId: workspace.id } })
    );
    const videoResponse = await callRoute(
      createVideo,
      apiRequest(`/api/projects/${project.id}/videos`, {
        body: {
          title: 'x'.repeat(201),
          videoUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
          providerId: 'youtube',
          videoId: 'dQw4w9WgXcQ',
        },
      }),
      { projectId: project.id }
    );

    expect([workspaceResponse.status, projectResponse.status, videoResponse.status]).toEqual([
      400, 400, 400,
    ]);
    expect(await db.workspace.count()).toBe(1);
    expect(await db.project.count()).toBe(1);
    expect(await db.video.count()).toBe(0);
  });
});
