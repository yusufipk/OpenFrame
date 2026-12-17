import NextAuth from 'next-auth';
import Credentials from 'next-auth/providers/credentials';
import Google from 'next-auth/providers/google';
import GitHub from 'next-auth/providers/github';
import { PrismaAdapter } from '@auth/prisma-adapter';
import bcrypt from 'bcryptjs';
import { db } from '@/lib/db';
import { ProjectMemberRole, WorkspaceMemberRole } from '@prisma/client';
import { hasBillingAccess, startCardlessTrialOnSignup } from '@/lib/billing';
import { cookies, headers } from 'next/headers';
import { isEmailVerificationEnabled } from '@/lib/email-verification';
import {
  decideOAuthSignIn,
  type OAuthProfileInput,
  type SessionCookieState,
} from '@/lib/oauth-sign-in';

// Compared against when no account matches, so a sign-in attempt costs the same
// bcrypt work whether or not the address exists. It has to be a well-formed
// 60-character hash at the same cost as real ones: bcryptjs returns at once,
// without hashing, for anything shorter. The password behind it was random and
// was not kept.
export const DUMMY_PASSWORD_HASH = '$2b$12$h.iSsBkW04whrZGUoVNVnuz4fKaUnfbdwjudgjhMcs3I5r7i6kTqq';

const SESSION_COOKIE_NAME = 'authjs.session-token';

/**
 * The names in a Cookie header that Auth.js could read a session from.
 *
 * Auth.js parses the raw header itself, and joins every non-empty cookie whose
 * name starts with its session cookie name, with or without the `__Secure-`
 * prefix. Its parser and the framework's do not agree on a header written to
 * confuse them: for a name sent twice one keeps the first value and the other
 * the last, and only one of them trims a tab in front of a name. So the cookies
 * are not read through the framework here. A name is taken the way Auth.js takes
 * it, from in front of the first `=` of a `;`-separated piece with the blanks
 * around it dropped, and every such name counts whatever its value is and
 * however often it is sent. That can only err towards treating a browser as
 * signed in. Values are not looked at, so a link cannot plant the name in
 * another cookie and make a signed-out browser look signed in.
 */
export function sessionCookieNames(cookieHeader: string): string[] {
  const names = new Set<string>();
  for (const piece of cookieHeader.split(';')) {
    const equals = piece.indexOf('=');
    if (equals === -1) continue;
    const name = piece.slice(0, equals).trim();
    if (
      name.startsWith(SESSION_COOKIE_NAME) ||
      name.startsWith(`__Secure-${SESSION_COOKIE_NAME}`)
    ) {
      names.add(name);
    }
  }
  return [...names];
}

/** Whether a Cookie header carries anything Auth.js could read as a session. */
export function mentionsSessionCookie(cookieHeader: string): boolean {
  return sessionCookieNames(cookieHeader).length > 0;
}

/**
 * What the request's cookies amount to at an OAuth callback, with the names to
 * expire if the session turns out to be stale. Null when the Cookie header
 * cannot be read: there is then no telling what Auth.js is about to read as the
 * session, and the caller lets nothing through on a guess.
 */
export async function readSessionCookieState(
  isLive: () => Promise<boolean>
): Promise<{ state: SessionCookieState; names: string[] } | null> {
  let cookieHeader: string;
  try {
    cookieHeader = (await headers()).get('cookie') ?? '';
  } catch {
    return null;
  }
  const names = sessionCookieNames(cookieHeader);
  if (names.length === 0) return { state: 'none', names };
  return { state: (await isLive()) ? 'live' : 'stale', names };
}

export async function clearSessionCookies(names: string[]): Promise<void> {
  try {
    const store = await cookies();
    for (const name of names) {
      store.set(name, '', {
        maxAge: 0,
        path: '/',
        httpOnly: true,
        sameSite: 'lax',
        secure: name.startsWith('__Secure-'),
      });
    }
  } catch {
    // Outside a request that can write cookies there is nothing to clear.
  }
}

export function isCurrentSession(account: { sessionVersion: number } | null, version: unknown) {
  // Sessions issued before versioning remain valid until the first change.
  return account !== null && account.sessionVersion === (version ?? 0);
}

export const { handlers, signIn, signOut, auth } = NextAuth({
  // PrismaAdapter handles OAuth account linking and user creation in DB.
  // JWT strategy is still used for sessions (no DB sessions table needed).
  adapter: PrismaAdapter(db),
  providers: [
    Credentials({
      name: 'credentials',
      credentials: {
        email: { label: 'Email', type: 'email' },
        password: { label: 'Password', type: 'password' },
      },
      async authorize(credentials) {
        if (!credentials?.email || !credentials?.password) {
          return null;
        }

        const email = credentials.email as string;
        const password = credentials.password as string;

        // Find user by email
        const user = await db.user.findUnique({
          where: { email: email.toLowerCase() },
        });

        // Always perform bcrypt comparison to prevent timing attacks
        // If user doesn't exist, compare against dummy hash
        const hashToCompare = user?.password || DUMMY_PASSWORD_HASH;
        const isValidPassword = await bcrypt.compare(password, hashToCompare);

        // Only return user if they exist AND password is valid
        if (!user || !user.password || !isValidPassword) {
          return null;
        }

        // Block sign-in when email verification is required but not yet completed
        if (isEmailVerificationEnabled() && !user.emailVerified) {
          return null;
        }

        return {
          id: user.id,
          name: user.name,
          email: user.email,
          image: user.image,
          sessionVersion: user.sessionVersion,
        };
      },
    }),
    ...(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET
      ? [
          Google({
            clientId: process.env.GOOGLE_CLIENT_ID,
            clientSecret: process.env.GOOGLE_CLIENT_SECRET,
          }),
        ]
      : []),
    ...(process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET
      ? [
          {
            ...GitHub({
              clientId: process.env.GITHUB_CLIENT_ID,
              clientSecret: process.env.GITHUB_CLIENT_SECRET,
            }),
            // GitHub sends iss=https://github.com/login/oauth in callbacks (RFC 9207).
            // Auth.js v5 beta defaults to "https://authjs.dev" for OAuth providers, causing
            // a mismatch. Setting the correct issuer here fixes the CallbackRouteError.
            issuer: 'https://github.com/login/oauth',
          },
        ]
      : []),
  ],
  session: {
    strategy: 'jwt',
    maxAge: 30 * 24 * 60 * 60, // 30 days
  },
  pages: {
    signIn: '/login',
    signOut: '/signout',
    // Auth.js reports every error it does not consider client-safe as
    // `Configuration`, including an OAuth callback whose PKCE or state cookie the
    // browser did not send back. Its built-in page then blames the server, so
    // errors land on the login form, which explains what the user can do.
    error: '/login',
  },
  callbacks: {
    async signIn({ account, profile }) {
      // Credentials sign-in is handled by the authorize() function above
      if (account?.provider === 'credentials') return true;

      const cookieState = await readSessionCookieState(async () =>
        Boolean((await auth())?.user?.id)
      );
      if (cookieState === null) return '/login?error=Default';

      const decision = await decideOAuthSignIn({
        account,
        profile: profile as OAuthProfileInput | undefined,
        session: cookieState.state,
      });
      // A cookie that no longer passes the jwt callback is dropped here, so the
      // next attempt from this browser starts signed out.
      if (decision !== true && cookieState.state === 'stale') {
        await clearSessionCookies(cookieState.names);
      }
      return decision;
    },
    async session({ session, token }) {
      if (token.sub && session.user) {
        session.user.id = token.sub;
        session.user.name = token.name || null;
        session.user.isAdmin = token.isAdmin as boolean;
      }
      return session;
    },
    async jwt({ token, user }) {
      if (user) {
        token.sub = user.id;
        token.name = user.name;
        token.email = user.email; // explicitly ensure email is in the token
        // Use the version read alongside the password, even if it changed during bcrypt.
        token.sessionVersion = user.sessionVersion ?? 0;
      } else if (token.sub) {
        const account = await db.user.findUnique({
          where: { id: token.sub },
          select: { sessionVersion: true },
        });
        if (!isCurrentSession(account, token.sessionVersion)) return null;
      }

      // Check if user is admin based on emails list on EVERY request to ensure env changes are picked up
      if (token.email) {
        const adminEmails = process.env.ADMIN_EMAILS
          ? process.env.ADMIN_EMAILS.split(',').map((e: string) => e.trim().toLowerCase())
          : [];
        token.isAdmin = adminEmails.includes((token.email as string).toLowerCase());
      }

      return token;
    },
  },
  events: {
    // The OAuth half of signup. Accounts created by Google or GitHub are written
    // by the Prisma adapter and never reach app/api/auth/register, so recording
    // the event only there would have made every social signup invisible in the
    // funnel while looking like it worked.
    async createUser({ user }) {
      if (!user.id) return;
      const { recordSignupCompleted, readVisitorContextFromHeaders } =
        await import('@/lib/analytics/signup');
      await recordSignupCompleted({
        userId: user.id,
        visitor: await readVisitorContextFromHeaders(),
      });

      // And the trial with it, for the same reason: the two places that grant it
      // are the credentials signup route and the verification link, and a social
      // signup goes through neither. Without this a Google account reaches a
      // locked product and a checkout that no longer offers a trial, which is the
      // opposite of what the signup page promised it. The address is already
      // proven here: the signIn callback above turns away an OAuth profile that
      // reports its email as unverified.
      await startCardlessTrialOnSignup(user.id);
    },
  },
});

// ---------------------------------------------------------------------------
// Fast-path: pre-fetch access data alongside any existing DB query so that
// computeProjectAccess() can resolve the result with zero extra round-trips.
// ---------------------------------------------------------------------------

/** Prisma include fragment to attach to any project fetch. */
export function projectAccessInclude(userId: string | undefined) {
  return {
    workspace: {
      select: {
        id: true,
        ownerId: true,
        owner: {
          select: {
            subscriptionStatus: true,
            trialEndsAt: true,
            stripeCurrentPeriodEnd: true,
            billingAccessEndedAt: true,
          },
        },
        members: userId
          ? {
              where: { userId },
              take: 1,
              orderBy: { createdAt: 'asc' as const },
              select: { role: true },
            }
          : { take: 0, select: { role: true } },
      },
    },
    members: userId
      ? {
          where: { userId },
          take: 1,
          orderBy: { createdAt: 'asc' as const },
          select: { role: true },
        }
      : { take: 0, select: { role: true } },
  };
}

type ProjectAccessIncludes = ReturnType<typeof projectAccessInclude>;
type WorkspaceForAccess = ProjectAccessIncludes['workspace']['select'] extends object
  ? {
      id: string;
      ownerId: string;
      owner: Parameters<typeof hasBillingAccess>[0] | null;
      members: Array<{ role: WorkspaceMemberRole }>;
    }
  : never;

export type EnrichedProjectForAccess = {
  id: string;
  ownerId: string;
  workspaceId: string;
  visibility: string;
  workspace: WorkspaceForAccess;
  members: Array<{ role: ProjectMemberRole }>;
};

/**
 * The project permission formulas, in one place.
 *
 * Two functions resolve the same six inputs by different routes:
 * `computeProjectAccess` reads them off a project that was fetched with
 * `projectAccessInclude()`, and `checkProjectAccess` queries for each relation.
 * They then have to agree on what those inputs mean. Both used to carry a
 * verbatim copy of the three formulas below, which is a silent-divergence
 * hazard rather than a style complaint: change an authorization rule in one
 * copy and not the other and a page renders for somebody the API would refuse.
 */
function resolveProjectPermissions(input: {
  isOwner: boolean;
  isPublic: boolean;
  isProjectMember: boolean;
  isProjectAdmin: boolean;
  workspaceRole: WorkspaceMemberRole | 'OWNER' | null;
  ownerBillingActive: boolean;
}) {
  const { isOwner, isPublic, isProjectMember, isProjectAdmin, workspaceRole, ownerBillingActive } =
    input;

  const isWorkspaceMember = !!workspaceRole;
  const isWorkspaceAdmin = workspaceRole === WorkspaceMemberRole.ADMIN || workspaceRole === 'OWNER';

  return {
    isOwner,
    isProjectMember,
    isProjectAdmin,
    isWorkspaceMember,
    isWorkspaceAdmin,
    hasAccess: ownerBillingActive && (isOwner || isProjectMember || isPublic || isWorkspaceMember),
    canEdit: ownerBillingActive && (isOwner || isProjectAdmin || isWorkspaceAdmin),
    canDelete: ownerBillingActive && (isOwner || workspaceRole === 'OWNER'),
    ownerBillingActive,
  };
}

/**
 * The workspace permission formulas. Only one caller today, but it is kept
 * beside its project twin and exported so it can be tested directly rather
 * than only through whichever route happens to exercise it.
 */
export function resolveWorkspacePermissions(input: {
  isOwner: boolean;
  isMember: boolean;
  isAdmin: boolean;
  ownerBillingActive: boolean;
}) {
  const { isOwner, isMember, isAdmin, ownerBillingActive } = input;

  return {
    isOwner,
    isMember,
    isAdmin,
    hasAccess: ownerBillingActive && (isOwner || isMember),
    canEdit: ownerBillingActive && (isOwner || isAdmin),
    canDelete: ownerBillingActive && isOwner,
    ownerBillingActive,
  };
}

/**
 * Pure access computation, no DB queries.
 * Use after fetching a project with `projectAccessInclude(userId)`.
 */
export function computeProjectAccess(
  project: EnrichedProjectForAccess,
  userId: string | undefined
) {
  const isOwner = userId === project.ownerId;
  const isPublic = project.visibility === 'PUBLIC';

  const projectMember = project.members[0] ?? null;
  const isProjectMember = !!projectMember;
  const isProjectAdmin = projectMember?.role === ProjectMemberRole.ADMIN;

  const workspaceOwnerBillingAccess = project.workspace.owner
    ? hasBillingAccess(project.workspace.owner)
    : false;

  let workspaceRole: WorkspaceMemberRole | 'OWNER' | null = null;
  if (userId === project.workspace.ownerId) {
    workspaceRole = 'OWNER';
  } else {
    const wsMember = project.workspace.members[0] ?? null;
    if (wsMember) workspaceRole = wsMember.role;
  }

  return resolveProjectPermissions({
    isOwner,
    isPublic,
    isProjectMember,
    isProjectAdmin,
    workspaceRole,
    ownerBillingActive: workspaceOwnerBillingAccess,
  });
}

/**
 * Helper to check project access including workspace membership.
 *
 * This used to take an `intent`, which skipped both workspace queries for an owner at
 * `view` intent. That made it report `isWorkspaceMember: false, isWorkspaceAdmin: false`
 * for the actor computeProjectAccess reports `true, true` for: the project owner who also
 * owns the workspace, which is the shape every real signup produces. The two are meant to
 * answer the same question, so they resolve their inputs the same way now and the option
 * is gone rather than kept as a parameter that changes nothing.
 */
export async function checkProjectAccess(
  project: { id: string; ownerId: string; workspaceId: string; visibility: string },
  userId: string | undefined,
  client: import('@prisma/client').Prisma.TransactionClient = db
) {
  const isOwner = userId === project.ownerId;
  const isPublic = project.visibility === 'PUBLIC';

  // Get project membership
  const projectMember = userId
    ? await client.projectMember.findUnique({
        where: { projectId_userId: { projectId: project.id, userId } },
      })
    : null;
  const isProjectMember = !!projectMember;
  const isProjectAdmin = projectMember?.role === ProjectMemberRole.ADMIN;

  // The workspace role decides `canEdit`/`isWorkspaceMember`, not just whether the viewer
  // gets in at all, so it is resolved for every signed-in caller, owners included. The two
  // queries run together, so this costs one extra indexed lookup and no extra latency.
  const [wsMember, wsOwner] = await Promise.all([
    userId
      ? client.workspaceMember.findUnique({
          where: { workspaceId_userId: { workspaceId: project.workspaceId, userId } },
        })
      : null,
    client.workspace.findUnique({
      where: { id: project.workspaceId },
      select: {
        ownerId: true,
        owner: {
          select: {
            subscriptionStatus: true,
            trialEndsAt: true,
            stripeCurrentPeriodEnd: true,
            billingAccessEndedAt: true,
          },
        },
      },
    }),
  ]);

  let workspaceRole: WorkspaceMemberRole | 'OWNER' | null = null;
  if (userId && wsOwner?.ownerId === userId) {
    workspaceRole = 'OWNER';
  } else if (wsMember) {
    workspaceRole = wsMember.role;
  }

  const workspaceOwnerBillingAccess = wsOwner?.owner ? hasBillingAccess(wsOwner.owner) : false;

  return resolveProjectPermissions({
    isOwner,
    isPublic,
    isProjectMember,
    isProjectAdmin,
    workspaceRole,
    ownerBillingActive: workspaceOwnerBillingAccess,
  });
}

// Helper to check workspace access
export async function checkWorkspaceAccess(
  workspace: { id: string; ownerId: string },
  userId: string | undefined
) {
  const isOwner = userId === workspace.ownerId;

  // Get workspace membership
  const workspaceMember = userId
    ? await db.workspaceMember.findUnique({
        where: { workspaceId_userId: { workspaceId: workspace.id, userId } },
      })
    : null;
  const isMember = !!workspaceMember;
  const isAdmin = workspaceMember?.role === WorkspaceMemberRole.ADMIN;

  const owner = await db.user.findUnique({
    where: { id: workspace.ownerId },
    select: {
      subscriptionStatus: true,
      trialEndsAt: true,
      stripeCurrentPeriodEnd: true,
      billingAccessEndedAt: true,
    },
  });
  const ownerBillingActive = owner ? hasBillingAccess(owner) : false;

  return resolveWorkspacePermissions({ isOwner, isMember, isAdmin, ownerBillingActive });
}
