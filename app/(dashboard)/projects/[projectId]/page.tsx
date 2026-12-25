import { checkFolderAccess, publicListingRoot } from '@/lib/content-access';
import { folderSubtree } from '@/lib/content-mutations';
import { projectContentReach } from '@/lib/project-content-reach';
import Link from 'next/link';
import { Suspense } from 'react';
import { notFound, redirect } from 'next/navigation';
import { ArrowLeft } from 'lucide-react';
import { GuestGate } from '@/components/guest-gate';
import { auth, checkProjectAccess } from '@/lib/auth';
import { db } from '@/lib/db';
import { ProjectContentClient } from './project-content-client';
import ProjectLoading from './loading';
import {
  hasR2Config,
  isDirectFileUploadEnabled,
  isS3VideoUploadsEnabled,
} from '@/lib/feature-flags';
import { canDownloadProjectMedia } from '@/lib/project-download';
import {
  parseProjectContentSort,
  projectFolderOrderBy,
  projectVideoOrderBy,
} from '@/lib/project-content-sort';
import { brandStyle, toProjectBranding } from '@/lib/project-branding';
import { signBunnyThumbnail } from '@/lib/bunny-cdn-token';
import { PoweredByOpenFrame, ProjectBrandBanner } from '@/components/project-branding';

function formatDuration(seconds: number | null): string {
  if (!seconds) return '0:00';
  const totalSeconds = Math.floor(seconds);
  const hrs = Math.floor(totalSeconds / 3600);
  const mins = Math.floor((totalSeconds % 3600) / 60);
  const secs = totalSeconds % 60;
  if (hrs > 0) {
    return `${hrs}:${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  }
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

function formatRelativeTime(date: Date): string {
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMins = Math.floor(diffMs / 60000);
  const diffHours = Math.floor(diffMs / 3600000);
  const diffDays = Math.floor(diffMs / 86400000);

  if (diffMins < 1) return 'just now';
  if (diffMins < 60) return `${diffMins}m ago`;
  if (diffHours < 24) return `${diffHours}h ago`;
  if (diffDays < 7) return `${diffDays}d ago`;
  return date.toLocaleDateString();
}

interface ProjectPageProps {
  params: Promise<{ projectId: string }>;
  searchParams: Promise<{ page?: string; sort?: string; folderId?: string; view?: string }>;
}

export default async function ProjectPage(props: ProjectPageProps) {
  const searchParams = await props.searchParams;
  // Query-only navigation stays in this route segment, so reset its loading boundary.
  const loadingKey = JSON.stringify([searchParams.folderId || null, searchParams.view === 'all']);

  return (
    <Suspense key={loadingKey} fallback={<ProjectLoading />}>
      <ProjectContent {...props} />
    </Suspense>
  );
}

async function ProjectContent({ params, searchParams }: ProjectPageProps) {
  const session = await auth();
  const { projectId } = await params;
  const resolvedSearchParams = await searchParams;

  const folderId = resolvedSearchParams.folderId || null;
  const all = resolvedSearchParams.view === 'all';
  const page = Math.max(1, Number(resolvedSearchParams?.page) || 1);
  const sortOrder = parseProjectContentSort(resolvedSearchParams.sort);
  const userId = session?.user?.id;
  const pageSize = 21;
  const skip = (page - 1) * pageSize;

  // Fetch project with videos
  const project = await db.project.findUnique({
    where: { id: projectId },
    include: {
      workspace: { select: { id: true, name: true } },
      owner: { select: { id: true, name: true } },
      members: {
        where: { userId: session?.user?.id || '' },
        select: { role: true },
      },
    },
  });

  if (!project) {
    notFound();
  }

  const [projectAccess, access] = await Promise.all([
    checkProjectAccess(project, userId),
    checkFolderAccess(projectId, folderId, userId),
  ]);
  if (!access) notFound();
  if (!access.hasAccess) {
    if (!session?.user?.id) {
      redirect('/login');
    }
    redirect('/dashboard');
  }

  // Public folder reach adds nothing for a viewer with project access, so only a viewer
  // without it pays for working out which public subtree they opened.
  const openedSubtree =
    folderId && !projectAccess.hasAccess
      ? await folderSubtree(db, projectId, await publicListingRoot(folderId))
      : [];

  const [folders, wsMember, ws] = await Promise.all([
    db.projectFolder.findMany({
      where: { projectId },
      orderBy: projectFolderOrderBy(sortOrder),
      select: {
        id: true,
        name: true,
        parentId: true,
        accessMode: true,
        members: { where: { userId: userId ?? '' }, select: { role: true } },
      },
    }),
    userId
      ? db.workspaceMember.findUnique({
          where: { workspaceId_userId: { workspaceId: project.workspaceId, userId } },
        })
      : null,
    userId
      ? db.workspace.findUnique({
          where: { id: project.workspaceId },
          select: { ownerId: true },
        })
      : null,
  ]);

  const reach = projectContentReach(folders, projectAccess, userId, openedSubtree);
  const videoWhere = {
    projectId,
    AND: reach.videoWhere,
    ...(!all ? { folderId } : {}),
  };

  // None of these needs another one's result, so the page waits for the slowest and not for
  // their sum.
  const [folderCounts, paginatedVideos, allVideoIds] = await Promise.all([
    // Count direct children using the same visibility rules as the video list.
    db.video.groupBy({
      by: ['folderId'],
      where: { projectId, folderId: { in: [...reach.listed] }, AND: reach.videoWhere },
      _count: { _all: true },
    }),
    db.video.findMany({
      where: videoWhere,
      skip,
      take: pageSize,
      orderBy: projectVideoOrderBy(sortOrder),
      include: { versions: { where: { isActive: true }, take: 1 } },
    }),
    db.video.findMany({
      where: videoWhere,
      select: { id: true },
      orderBy: [{ position: 'asc' }, { id: 'asc' }],
    }),
  ]);

  // Prisma answers a `_count` inside a list with an aggregate over the whole counted table,
  // every other account's rows included. Naming the listed rows reads only theirs.
  const [versionCounts, commentCounts] = await Promise.all([
    db.videoVersion.groupBy({
      by: ['videoParentId'],
      where: { videoParentId: { in: paginatedVideos.map((video) => video.id) } },
      _count: { _all: true },
    }),
    db.comment.groupBy({
      by: ['versionId'],
      where: {
        versionId: {
          in: paginatedVideos.flatMap((video) => video.versions.map((version) => version.id)),
        },
      },
      _count: { _all: true },
    }),
  ]);
  const videosInFolder = new Map(folderCounts.map((row) => [row.folderId, row._count._all]));
  const versionsOfVideo = new Map(versionCounts.map((row) => [row.videoParentId, row._count._all]));
  const commentsOnVersion = new Map(commentCounts.map((row) => [row.versionId, row._count._all]));

  const folderEntries = folders
    .filter((f) => reach.listed.has(f.id))
    .map((f) => ({
      id: f.id,
      name: f.name,
      accessMode: f.accessMode,
      parentId: f.parentId && reach.listed.has(f.parentId) ? f.parentId : null,
      canEdit: reach.editable.has(f.id),
      videoCount: videosInFolder.get(f.id) ?? 0,
    }));
  const isOwner = userId === project.ownerId;
  const workspaceRole = userId && ws?.ownerId === userId ? 'OWNER' : wsMember?.role || null;

  const totalPages = Math.ceil(allVideoIds.length / pageSize);

  // Transform videos for VideoCard component
  const videos = paginatedVideos.map((video) => {
    const activeVersion = video.versions[0];
    return {
      id: video.id,
      mediaType: video.mediaType,
      title: video.title,
      thumbnailUrl:
        signBunnyThumbnail(
          activeVersion?.thumbnailUrl,
          activeVersion?.providerId === 'bunny' ? activeVersion.videoId : null
        ) || 'https://via.placeholder.com/320x180?text=No+Thumbnail',
      currentVersion: versionsOfVideo.get(video.id) ?? 0,
      commentCount: (activeVersion && commentsOnVersion.get(activeVersion.id)) || 0,
      duration: formatDuration(activeVersion?.duration),
      lastUpdated: formatRelativeTime(video.updatedAt),
      updatedAt: video.updatedAt.toISOString(),
    };
  });

  const directUploadsEnabled = isDirectFileUploadEnabled();
  const imageUploadsEnabled = hasR2Config();
  const directUploadProvider = isS3VideoUploadsEnabled() ? 'r2' : 'bunny';

  const canEdit = access.canEdit;
  const isAuthenticated = !!session?.user?.id;

  const canDownloadProject = canDownloadProjectMedia(project, access);

  const projectData = {
    name: projectAccess.hasAccess ? project.name : (access.folder?.name ?? 'Shared content'),
    description: projectAccess.hasAccess ? project.description : null,
    visibility: project.visibility,
    allowDownloads: project.allowDownloads,
    workspace: projectAccess.hasAccess ? project.workspace : null,
    members: projectAccess.hasAccess ? project.members : [],
  };

  // A viewer who only reaches a folder has no project access, so the branding image
  // route needs the folder to authorize them.
  const branding = toProjectBranding(
    projectId,
    project,
    projectAccess.hasAccess ? {} : { folderId }
  );

  // Guest name gate. A signed-out visitor only gets this far through a public project or a
  // public folder, since anyone else was sent to the login page above.
  if (!isAuthenticated) {
    return (
      <GuestGate>
        <div className="px-6 lg:px-8 py-8 w-full" style={brandStyle(branding?.color)}>
          {/* A guest has no dashboard to go back to, so a branded page shows the banner
              in the back link's place. */}
          {branding?.bannerUrl ? (
            <ProjectBrandBanner src={branding.bannerUrl} className="mb-6" />
          ) : (
            <div className="mb-6">
              <Link
                href="/dashboard"
                className="inline-flex items-center text-sm text-muted-foreground hover:text-foreground transition-colors"
              >
                <ArrowLeft className="h-4 w-4 mr-1" />
                Back to Projects
              </Link>
            </div>
          )}
          <ProjectContentClient
            logoUrl={branding?.logoUrl ?? null}
            key={`${folderId ?? 'root'}-${all}`}
            folderId={folderId}
            folders={folderEntries}
            canSeeRoot={projectAccess.hasAccess}
            all={all}
            project={projectData}
            projectId={projectId}
            videos={videos}
            allVideoIds={allVideoIds.map((video) => video.id)}
            canEdit={false}
            canDownloadProject={canDownloadProject}
            isOwner={false}
            workspaceRole={null}
            totalPages={totalPages}
            currentPage={page}
            pageSize={pageSize}
            directUploadsEnabled={directUploadsEnabled}
            imageUploadsEnabled={imageUploadsEnabled}
            directUploadProvider={directUploadProvider}
          />
          {branding ? <PoweredByOpenFrame className="mt-10 border-t pt-4" /> : null}
        </div>
      </GuestGate>
    );
  }

  return (
    <div className="px-6 lg:px-8 py-8 w-full" style={brandStyle(branding?.color)}>
      {/* Back link */}
      <div className="mb-6">
        <Link
          href="/dashboard"
          className="inline-flex items-center text-sm text-muted-foreground hover:text-foreground transition-colors"
        >
          <ArrowLeft className="h-4 w-4 mr-1" />
          Back to Projects
        </Link>
      </div>
      {branding?.bannerUrl ? (
        <ProjectBrandBanner src={branding.bannerUrl} className="mb-6" />
      ) : null}
      <ProjectContentClient
        logoUrl={branding?.logoUrl ?? null}
        key={`${folderId ?? 'root'}-${all}`}
        folderId={folderId}
        folders={folderEntries}
        canSeeRoot={projectAccess.hasAccess}
        all={all}
        project={projectData}
        projectId={projectId}
        videos={videos}
        allVideoIds={allVideoIds.map((video) => video.id)}
        canEdit={canEdit}
        canDownloadProject={canDownloadProject}
        isOwner={isOwner}
        workspaceRole={workspaceRole}
        totalPages={totalPages}
        currentPage={page}
        pageSize={pageSize}
        directUploadsEnabled={directUploadsEnabled}
        imageUploadsEnabled={imageUploadsEnabled}
        directUploadProvider={directUploadProvider}
      />
      {branding ? <PoweredByOpenFrame className="mt-10 border-t pt-4" /> : null}
    </div>
  );
}
