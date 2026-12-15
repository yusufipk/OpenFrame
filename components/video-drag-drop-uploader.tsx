'use client';

import { LocalUploadPreview } from '@/components/local-upload-preview';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { CheckCircle2, Loader2, UploadCloud, XCircle } from 'lucide-react';
import { toast } from 'sonner';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { isPaidStorageError, isTrialStorageError, toastApiError } from '@/lib/client/api-error';
import {
  isImageFile,
  isUploadableMediaFile,
  uploadProjectImage,
} from '@/lib/client/project-image-upload';
import {
  cleanupPendingProjectUpload,
  getDefaultTitleFromFile,
  isVideoFile,
  uploadProjectVideo,
  type ActiveTusUpload,
  type PendingProjectUploadCleanup,
} from '@/lib/client/project-video-upload';
import type { DirectUploadProvider } from '@/components/video-page/types';
import {
  findVersionDropTarget,
  VERSION_DROP_OVER_ATTR,
  VERSION_DROP_TARGET_ATTR,
  VERSION_STACK_DRAG_TYPE,
  type VersionDropTarget,
} from '@/lib/client/version-stack-drag';

type ProjectOption = {
  id: string;
  name: string;
  description?: string | null;
};

type QueueItemStatus = 'pending' | 'uploading' | 'done' | 'error' | 'cancelled';

type QueueItem = {
  id: string;
  file: File;
  status: QueueItemStatus;
  progress: number;
  error?: string;
  /** The failure was the trial ceiling, so the row shows the way out. */
  errorIsTrialLimit?: boolean;
  /** The failure was a full paid plan, so the row links to the storage settings. */
  errorIsStorageLimit?: boolean;
};

interface VideoDragDropUploaderProps {
  folderId?: string | null;
  fixedProjectId?: string;
  fixedProjectName?: string;
  workspaceId?: string;
  projectOptions?: ProjectOption[];
  canUpload?: boolean;
  directUploadsEnabled?: boolean;
  imageUploadsEnabled?: boolean;
  directUploadProvider?: DirectUploadProvider;
}

function hasFileData(event: DragEvent): boolean {
  const { dataTransfer, target } = event;
  if (!dataTransfer) return false;
  // An open dialog's own file input takes its drop; catching it here would
  // upload the file as a new project file instead.
  if (target instanceof Element && target.closest('[role="dialog"], [role="alertdialog"]'))
    return false;
  const types = Array.from(dataTransfer.types || []);
  return types.includes('Files') && !types.includes(VERSION_STACK_DRAG_TYPE);
}

function createQueueItem(file: File): QueueItem {
  return {
    id: `${file.name}-${file.size}-${file.lastModified}-${Math.random().toString(36).slice(2)}`,
    file,
    status: 'pending',
    progress: 0,
  };
}

export function VideoDragDropUploader({
  folderId = null,
  fixedProjectId,
  fixedProjectName,
  workspaceId,
  projectOptions,
  canUpload = false,
  directUploadsEnabled = true,
  imageUploadsEnabled = false,
  directUploadProvider = 'bunny',
}: VideoDragDropUploaderProps) {
  const router = useRouter();

  const [projects, setProjects] = useState<ProjectOption[]>(projectOptions ?? []);
  const [isLoadingProjects, setIsLoadingProjects] = useState(false);
  const [isDragActive, setIsDragActive] = useState(false);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [isUploading, setIsUploading] = useState(false);
  const [uploadStatus, setUploadStatus] = useState('');
  const [uploadProgress, setUploadProgress] = useState(0);
  const [showCancelUploadDialog, setShowCancelUploadDialog] = useState(false);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(fixedProjectId ?? null);
  const [selectedProjectName, setSelectedProjectName] = useState<string | null>(
    fixedProjectName ?? null
  );
  /** The file under the pointer during a desktop drag, when the drop would add a version. */
  const [hoveredVersionTarget, setHoveredVersionTarget] = useState<VersionDropTarget | null>(null);
  /** The file the running upload adds a version to, or null for new files. */
  const [uploadVersionTarget, setUploadVersionTarget] = useState<VersionDropTarget | null>(null);
  const hoveredVersionElementRef = useRef<HTMLElement | null>(null);
  /** The page has files that take a version drop, so the overlay must not hide them. */
  const [pageHasVersionTargets, setPageHasVersionTargets] = useState(false);

  const activeTusUploadRef = useRef<ActiveTusUpload | null>(null);
  const activeImageUploadRef = useRef<AbortController | null>(null);
  const pendingUploadRef = useRef<(PendingProjectUploadCleanup & { projectId: string }) | null>(
    null
  );
  const cancelRequestedRef = useRef(false);
  const dragDepthRef = useRef(0);
  const hasLoadedProjectsRef = useRef(false);

  const needsProjectSelection = !fixedProjectId;

  const projectsById = useMemo(() => {
    return new Map(projects.map((project) => [project.id, project.name]));
  }, [projects]);

  const pendingCount = queue.filter((item) => item.status === 'pending').length;
  const doneCount = queue.filter((item) => item.status === 'done').length;
  const errorCount = queue.filter((item) => item.status === 'error').length;
  const totalCount = queue.length;
  const hasQueue = totalCount > 0;

  const ensureProjectsLoaded = useCallback(async () => {
    if (!canUpload) return;
    if (!needsProjectSelection) return;
    if (hasLoadedProjectsRef.current) return;
    if (projectOptions && projectOptions.length > 0) {
      setProjects(projectOptions);
      hasLoadedProjectsRef.current = true;
      return;
    }

    setIsLoadingProjects(true);
    try {
      const pageSize = 100;
      let page = 1;
      let totalPages = 1;
      const collected = new Map<string, ProjectOption>();

      while (page <= totalPages) {
        const query = new URLSearchParams({
          limit: pageSize.toString(),
          page: page.toString(),
        });
        if (workspaceId) {
          query.set('workspaceId', workspaceId);
        }

        const response = await fetch(`/api/projects?${query.toString()}`, {
          cache: 'no-store',
        });
        const payload = (await response.json().catch(() => null)) as {
          data?: { projects?: Array<{ id: string; name: string; description?: string | null }> };
          meta?: { totalPages?: number };
          error?: string;
        } | null;

        if (!response.ok) {
          throw new Error(payload?.error || 'Failed to load projects');
        }

        const pageProjects = payload?.data?.projects || [];
        for (const project of pageProjects) {
          collected.set(project.id, {
            id: project.id,
            name: project.name,
            description: project.description ?? null,
          });
        }

        totalPages = Math.max(payload?.meta?.totalPages ?? page, page);
        page += 1;
      }

      setProjects(Array.from(collected.values()));
      hasLoadedProjectsRef.current = true;
    } catch (error) {
      console.error('Failed to load projects for upload:', error);
      toast.error('Failed to load projects for upload');
    } finally {
      setIsLoadingProjects(false);
    }
  }, [canUpload, needsProjectSelection, projectOptions, workspaceId]);

  useEffect(() => {
    if (!canUpload) {
      setDialogOpen(false);
      setQueue([]);
    }
  }, [canUpload]);

  useEffect(() => {
    hasLoadedProjectsRef.current = false;
    if (projectOptions && projectOptions.length > 0) {
      setProjects(projectOptions);
    } else if (needsProjectSelection) {
      setProjects([]);
    }
  }, [needsProjectSelection, projectOptions, workspaceId]);

  const resetUploadState = useCallback(() => {
    activeTusUploadRef.current = null;
    pendingUploadRef.current = null;
    setIsUploading(false);
    setUploadStatus('');
    setUploadProgress(0);
  }, []);

  const cancelPendingUpload = useCallback(async () => {
    if (!isUploading) return;
    cancelRequestedRef.current = true;
    activeImageUploadRef.current?.abort();
    activeImageUploadRef.current = null;

    if (activeTusUploadRef.current) {
      try {
        await Promise.resolve(activeTusUploadRef.current.abort(false));
      } catch {
        // Ignore abort failures and continue cleanup.
      } finally {
        activeTusUploadRef.current = null;
      }
    }

    const pending = pendingUploadRef.current;
    if (pending) {
      await cleanupPendingProjectUpload(pending.projectId, pending);
    }

    setQueue((prev) =>
      prev.map((item) =>
        item.status === 'uploading' || item.status === 'pending'
          ? { ...item, status: 'cancelled' as const }
          : item
      )
    );

    resetUploadState();
    setShowCancelUploadDialog(false);
    toast.info('Upload cancelled');
  }, [isUploading, resetUploadState]);

  // Same-document history traversal does not fire beforeunload. Guard it
  // before the router tears down the queue, with popstate for older browsers.
  useEffect(() => {
    if (!isUploading) return;
    const navigation = (window as Window & { navigation?: EventTarget }).navigation;
    let url = new URL(window.location.href);
    let state = window.history.state;
    const leavesQueue = (next: URL) =>
      next.pathname !== url.pathname ||
      next.searchParams.get('folderId') !== url.searchParams.get('folderId') ||
      (next.searchParams.get('view') === 'all') !== (url.searchParams.get('view') === 'all');
    const confirmExit = () => {
      if (
        !window.confirm('Leaving this page will cancel the upload. Are you sure you want to leave?')
      )
        return false;
      void cancelPendingUpload();
      return true;
    };
    const onNavigate = (event: Event) => {
      const { navigationType, destination } = event as Event & {
        navigationType: string;
        destination: { sameDocument: boolean; url: string };
      };
      if (navigationType !== 'traverse' || !event.cancelable || !destination.sameDocument) return;
      if (leavesQueue(new URL(destination.url)) && !confirmExit()) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };
    const onHistoryChange = (event: PopStateEvent) => {
      if (cancelRequestedRef.current) return;
      const next = new URL(window.location.href);
      if (!leavesQueue(next)) {
        url = next;
        state = event.state;
        return;
      }
      if (confirmExit()) return;
      event.stopImmediatePropagation();
      window.history.pushState(state, '', url.href);
    };
    navigation?.addEventListener('navigate', onNavigate, true);
    window.addEventListener('popstate', onHistoryChange, true);
    return () => {
      navigation?.removeEventListener('navigate', onNavigate, true);
      window.removeEventListener('popstate', onHistoryChange, true);
    };
  }, [isUploading, cancelPendingUpload]);

  const uploadQueueToProject = useCallback(
    async (
      files: File[],
      projectId: string,
      projectName?: string,
      versionTarget: VersionDropTarget | null = null
    ) => {
      if (files.length === 0) return;

      setUploadVersionTarget(versionTarget);
      setDialogOpen(true);
      cancelRequestedRef.current = false;
      setIsUploading(true);
      setSelectedProjectId(projectId);
      setSelectedProjectName(projectName ?? projectsById.get(projectId) ?? null);

      const initialQueue = files.map(createQueueItem);
      setQueue(initialQueue);

      let savedVideoId: string | undefined;
      let successCount = 0;
      let failCount = 0;

      for (let index = 0; index < initialQueue.length; index++) {
        if (cancelRequestedRef.current) break;

        const item = initialQueue[index];
        setUploadProgress(0);
        setUploadStatus(`Uploading ${index + 1} of ${initialQueue.length}: ${item.file.name}`);

        setQueue((prev) =>
          prev.map((entry) =>
            entry.id === item.id
              ? { ...entry, status: 'uploading', progress: 0, error: undefined }
              : entry
          )
        );

        try {
          if (isImageFile(item.file)) {
            const controller = new AbortController();
            activeImageUploadRef.current = controller;
            try {
              await uploadProjectImage(projectId, item.file, {
                folderId,
                targetVideoId: versionTarget?.videoId,
                signal: controller.signal,
                onProgress: (progress) => {
                  setUploadProgress(progress);
                  setQueue((prev) =>
                    prev.map((entry) => (entry.id === item.id ? { ...entry, progress } : entry))
                  );
                  setUploadStatus(
                    `Uploading ${index + 1} of ${initialQueue.length}: ${item.file.name} (${progress}%)`
                  );
                },
              });
            } finally {
              activeImageUploadRef.current = null;
            }
          } else
            savedVideoId = await uploadProjectVideo(projectId, item.file, {
              provider: directUploadProvider,
              folderId,
              targetVideoId: versionTarget?.videoId ?? null,
              onProgress: (progress) => {
                setUploadProgress(progress);
                setQueue((prev) =>
                  prev.map((entry) => (entry.id === item.id ? { ...entry, progress } : entry))
                );
              },
              onStatus: (status) => {
                setUploadStatus(`Uploading ${index + 1} of ${initialQueue.length}: ${status}`);
              },
              onTusUploadReady: (upload) => {
                activeTusUploadRef.current = upload;
              },
              onPendingUpload: (pending) => {
                pendingUploadRef.current = { ...pending, projectId };
              },
              isCancelled: () => cancelRequestedRef.current,
            });

          if (cancelRequestedRef.current) break;

          pendingUploadRef.current = null;
          activeTusUploadRef.current = null;
          successCount += 1;

          setQueue((prev) =>
            prev.map((entry) =>
              entry.id === item.id ? { ...entry, status: 'done', progress: 100 } : entry
            )
          );
        } catch (error) {
          if (cancelRequestedRef.current) break;

          pendingUploadRef.current = null;
          activeTusUploadRef.current = null;
          failCount += 1;

          const message = error instanceof Error ? error.message : 'Failed to upload file';
          const isTrialLimit = isTrialStorageError(error);
          const isStorageLimit = isPaidStorageError(error);
          setQueue((prev) =>
            prev.map((entry) =>
              entry.id === item.id
                ? {
                    ...entry,
                    status: 'error',
                    error: message,
                    errorIsTrialLimit: isTrialLimit,
                    errorIsStorageLimit: isStorageLimit,
                  }
                : entry
            )
          );
          // Keeps the error code alive to the toast: a trial account that has run
          // out of room is shown the plan rather than just told the upload failed.
          toastApiError(error, 'Failed to upload file', { prefix: item.file.name });
        }
      }

      resetUploadState();

      if (cancelRequestedRef.current) {
        return;
      }

      if (initialQueue.length === 1 && savedVideoId && successCount === 1) {
        setDialogOpen(false);
        setQueue([]);
        toast.success('Video saved. Opening review…');
        router.push(`/projects/${projectId}/videos/${savedVideoId}`);
        return;
      }
      if (successCount > 0) {
        router.refresh();
      }

      if (successCount > 0 && failCount === 0) {
        toast.success(
          versionTarget
            ? `Added as a new version of “${versionTarget.title}”`
            : successCount === 1
              ? `File uploaded to ${projectName ?? projectsById.get(projectId) ?? 'project'}`
              : `${successCount} files uploaded to ${projectName ?? projectsById.get(projectId) ?? 'project'}`
        );
        if (fixedProjectId) {
          setDialogOpen(false);
          setQueue([]);
        }
      } else if (successCount > 0 && failCount > 0) {
        toast.warning(`${successCount} uploaded, ${failCount} failed`);
      } else if (failCount > 0) {
        toast.error('All uploads failed');
      }
    },
    [directUploadProvider, folderId, fixedProjectId, projectsById, resetUploadState, router]
  );

  const handleDropOnVersionTarget = useCallback(
    (files: File[], target: VersionDropTarget) => {
      if (!canUpload || !fixedProjectId) {
        toast.error('You do not have permission to upload files here');
        return;
      }
      if (files.length !== 1) {
        toast.error('Drop a single file onto a file to add it as a new version');
        return;
      }
      const [file] = files;
      const matches =
        target.mediaType === 'IMAGE'
          ? isImageFile(file) && imageUploadsEnabled
          : isVideoFile(file) && directUploadsEnabled;
      if (!matches) {
        toast.error(
          target.mediaType === 'IMAGE'
            ? 'Drop a PNG, JPEG, or WebP image to add a new version of an image'
            : 'Drop a video file to add a new version of a video'
        );
        return;
      }
      void uploadQueueToProject([file], fixedProjectId, fixedProjectName, target);
    },
    [
      canUpload,
      directUploadsEnabled,
      fixedProjectId,
      fixedProjectName,
      imageUploadsEnabled,
      uploadQueueToProject,
    ]
  );

  const handleDropFiles = useCallback(
    (files: File[]) => {
      if (!canUpload) {
        toast.error('You do not have permission to upload files here');
        return;
      }

      const mediaFiles = files.filter(
        (file) =>
          isUploadableMediaFile(file) &&
          (isImageFile(file) ? imageUploadsEnabled : directUploadsEnabled)
      );
      const invalidCount = files.length - mediaFiles.length;

      if (mediaFiles.length === 0) {
        toast.error('Please drop PNG, JPEG, or WebP images or supported video files');
        return;
      }

      if (invalidCount > 0) {
        toast.error(`${invalidCount} unsupported file${invalidCount === 1 ? '' : 's'} skipped`);
      }

      if (fixedProjectId) {
        void uploadQueueToProject(mediaFiles, fixedProjectId, fixedProjectName);
        return;
      }

      setQueue(mediaFiles.map(createQueueItem));
      setDialogOpen(true);
      void ensureProjectsLoaded();
    },
    [
      canUpload,
      directUploadsEnabled,
      imageUploadsEnabled,
      ensureProjectsLoaded,
      fixedProjectId,
      fixedProjectName,
      uploadQueueToProject,
    ]
  );

  useEffect(() => {
    const setHoveredVersionElement = (element: HTMLElement | null) => {
      if (hoveredVersionElementRef.current === element) return;
      hoveredVersionElementRef.current?.removeAttribute(VERSION_DROP_OVER_ATTR);
      element?.setAttribute(VERSION_DROP_OVER_ATTR, '');
      hoveredVersionElementRef.current = element;
    };

    const handleDragEnter = (event: DragEvent) => {
      if (!hasFileData(event)) return;
      event.preventDefault();
      dragDepthRef.current += 1;
      if (dragDepthRef.current === 1) {
        setPageHasVersionTargets(
          canUpload && document.querySelector(`[${VERSION_DROP_TARGET_ATTR}]`) !== null
        );
      }
      setIsDragActive(true);
    };

    const handleDragOver = (event: DragEvent) => {
      if (!hasFileData(event)) return;
      event.preventDefault();
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = 'copy';
      }
      const found = canUpload ? findVersionDropTarget(event.target) : null;
      setHoveredVersionElement(found?.element ?? null);
      setHoveredVersionTarget((current) =>
        current?.videoId === found?.target.videoId ? current : (found?.target ?? null)
      );
    };

    const handleDragLeave = (event: DragEvent) => {
      if (!hasFileData(event)) return;
      event.preventDefault();
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) {
        setIsDragActive(false);
        setHoveredVersionElement(null);
        setHoveredVersionTarget(null);
      }
    };

    const handleDrop = (event: DragEvent) => {
      if (!hasFileData(event)) return;
      event.preventDefault();
      dragDepthRef.current = 0;
      setIsDragActive(false);
      setHoveredVersionElement(null);
      setHoveredVersionTarget(null);

      const allFiles = Array.from(event.dataTransfer?.files ?? []);
      if (allFiles.length === 0) return;

      const found = canUpload ? findVersionDropTarget(event.target) : null;
      if (found) handleDropOnVersionTarget(allFiles, found.target);
      else handleDropFiles(allFiles);
    };

    window.addEventListener('dragenter', handleDragEnter);
    window.addEventListener('dragover', handleDragOver);
    window.addEventListener('dragleave', handleDragLeave);
    window.addEventListener('drop', handleDrop);

    return () => {
      window.removeEventListener('dragenter', handleDragEnter);
      window.removeEventListener('dragover', handleDragOver);
      window.removeEventListener('dragleave', handleDragLeave);
      window.removeEventListener('drop', handleDrop);
      setHoveredVersionElement(null);
    };
  }, [canUpload, handleDropFiles, handleDropOnVersionTarget]);

  const closeDialog = useCallback(() => {
    setQueue([]);
    setUploadStatus('');
    setUploadProgress(0);
    setSelectedProjectId(fixedProjectId ?? null);
    setSelectedProjectName(fixedProjectName ?? null);
  }, [fixedProjectId, fixedProjectName]);

  return (
    <>
      {isDragActive && hoveredVersionTarget && (
        // The file under the pointer highlights itself; covering the page would hide it.
        <div className="pointer-events-none fixed inset-x-0 bottom-8 z-[100] flex justify-center px-4">
          <div className="flex max-w-xl items-center gap-2 rounded-full bg-primary px-4 py-2 text-sm font-medium text-primary-foreground shadow-lg">
            <UploadCloud className="h-4 w-4 shrink-0" />
            <span className="truncate">
              Drop to add a new version of “{hoveredVersionTarget.title}”
            </span>
          </div>
        </div>
      )}

      {isDragActive && !hoveredVersionTarget && pageHasVersionTargets && (
        // The files stay visible so the user can aim at one of them.
        <div className="pointer-events-none fixed inset-0 z-[100] border-4 border-dashed border-primary/60">
          <div className="flex justify-center px-4 pt-6">
            <div className="flex max-w-xl items-center gap-2 rounded-full bg-background px-4 py-2 text-sm font-medium shadow-lg ring-1 ring-border">
              <UploadCloud className="h-4 w-4 shrink-0 text-primary" />
              <span>Drop onto a file to add a new version, or anywhere else to upload</span>
            </div>
          </div>
        </div>
      )}

      {isDragActive && !hoveredVersionTarget && !pageHasVersionTargets && (
        <div className="pointer-events-none fixed inset-0 z-[100] bg-background/80 backdrop-blur-sm">
          <div className="flex h-full items-center justify-center px-4">
            <div className="w-full max-w-2xl rounded-2xl border-2 border-dashed border-primary bg-background p-10 text-center shadow-2xl">
              <UploadCloud className="mx-auto mb-4 h-10 w-10 text-primary" />
              <p className="text-lg font-semibold">Drop files to upload</p>
              <p className="mt-2 text-sm text-muted-foreground">
                {fixedProjectId
                  ? `Upload files to ${fixedProjectName ?? 'current project'}`
                  : 'Drop files, then choose a project.'}
              </p>
            </div>
          </div>
        </div>
      )}

      <Dialog
        open={dialogOpen}
        onOpenChange={(open) => {
          if (!open) {
            if (isUploading) {
              setShowCancelUploadDialog(true);
              return;
            }
            closeDialog();
          }
          setDialogOpen(open);
        }}
      >
        <DialogContent className="max-h-[90dvh] overflow-y-auto border-2 border-border bg-background text-foreground sm:max-w-xl">
          <DialogHeader className="space-y-1">
            <DialogTitle className="text-2xl font-bold">
              {needsProjectSelection
                ? 'Choose a project'
                : uploadVersionTarget
                  ? 'Uploading new version'
                  : 'Uploading files'}
            </DialogTitle>
            <DialogDescription>
              {hasQueue
                ? totalCount === 1
                  ? `Upload 1 file${needsProjectSelection ? ' to:' : ''}`
                  : `Upload ${totalCount} files${needsProjectSelection ? ' to:' : ''}`
                : 'Drop video or image files anywhere on this page to start.'}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            {hasQueue && (
              <div className="max-h-40 overflow-y-auto rounded-md border border-border">
                {queue.map((item) => (
                  <div
                    key={item.id}
                    className="flex items-center gap-2 border-b border-border px-3 py-2 text-sm last:border-b-0"
                  >
                    {item.status === 'done' ? (
                      <CheckCircle2 className="h-4 w-4 shrink-0 text-green-600" />
                    ) : item.status === 'error' ? (
                      <XCircle className="h-4 w-4 shrink-0 text-destructive" />
                    ) : item.status === 'uploading' ? (
                      <Loader2 className="h-4 w-4 shrink-0 animate-spin text-primary" />
                    ) : item.status === 'cancelled' ? (
                      <XCircle className="h-4 w-4 shrink-0 text-muted-foreground" />
                    ) : (
                      <div className="h-4 w-4 shrink-0 rounded-full border border-muted-foreground/40" />
                    )}
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-medium">{item.file.name}</p>
                      {item.error ? (
                        <p className="text-xs text-destructive">
                          <span className="align-middle">{item.error}</span>
                          {item.errorIsTrialLimit && (
                            <Link
                              href="/settings"
                              className="ml-1 align-middle font-medium underline underline-offset-2"
                            >
                              Upgrade
                            </Link>
                          )}
                          {/* The upload dialog is modal, so the toast's own button cannot be
                              reached while it is open; the way out sits in the row too. */}
                          {item.errorIsStorageLimit && (
                            <Link
                              href="/settings#storage"
                              className="ml-1 align-middle font-medium underline underline-offset-2"
                            >
                              Storage settings
                            </Link>
                          )}
                        </p>
                      ) : (
                        <p className="truncate text-xs text-muted-foreground">
                          {getDefaultTitleFromFile(item.file)}
                          {item.status === 'uploading' && item.progress > 0
                            ? ` · ${item.progress}%`
                            : ''}
                        </p>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}

            {!fixedProjectId && (
              <div className="space-y-2">
                {isLoadingProjects ? (
                  <p className="text-sm text-muted-foreground">Loading projects...</p>
                ) : projects.length > 0 ? (
                  <div className="max-h-80 overflow-y-auto border border-border">
                    {projects.map((project) => (
                      <button
                        key={project.id}
                        tabIndex={hasQueue && !isUploading ? 0 : -1}
                        disabled={!hasQueue || isUploading || pendingCount === 0}
                        aria-disabled={!hasQueue || isUploading || pendingCount === 0}
                        className={`block w-full border-b border-border p-4 text-left transition-colors last:border-b-0 ${selectedProjectId === project.id ? 'bg-accent' : 'bg-background'} ${!hasQueue || isUploading ? 'opacity-60' : 'hover:bg-accent/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset'}`}
                        onClick={() => {
                          if (!hasQueue || isUploading) return;
                          const pendingFiles = queue
                            .filter((item) => item.status === 'pending')
                            .map((item) => item.file);
                          if (pendingFiles.length === 0) return;
                          setSelectedProjectId(project.id);
                          setSelectedProjectName(project.name);
                          void uploadQueueToProject(pendingFiles, project.id, project.name);
                        }}
                        onKeyDown={(event) => {
                          if (event.key !== 'Enter' && event.key !== ' ') return;
                          if (!hasQueue || isUploading) return;
                          event.preventDefault();
                          const pendingFiles = queue
                            .filter((item) => item.status === 'pending')
                            .map((item) => item.file);
                          if (pendingFiles.length === 0) return;
                          setSelectedProjectId(project.id);
                          setSelectedProjectName(project.name);
                          void uploadQueueToProject(pendingFiles, project.id, project.name);
                        }}
                      >
                        <p className="text-2xl font-semibold leading-tight text-foreground">
                          {project.name}
                        </p>
                        <p className="mt-1 text-sm text-muted-foreground">
                          {project.description || 'Project'}
                        </p>
                      </button>
                    ))}
                  </div>
                ) : (
                  <p className="text-sm text-muted-foreground">No projects available</p>
                )}
              </div>
            )}

            {(selectedProjectId || fixedProjectId) && (
              <p className="text-sm text-muted-foreground">
                Target:{' '}
                <span className="font-medium text-foreground">
                  {uploadVersionTarget
                    ? `New version of “${uploadVersionTarget.title}”`
                    : (selectedProjectName ??
                      fixedProjectName ??
                      projectsById.get(selectedProjectId ?? ''))}
                </span>
              </p>
            )}

            {isUploading && (
              <div className="space-y-2">
                <p className="flex items-center gap-2 text-sm text-muted-foreground">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  {uploadStatus || 'Uploading...'}
                </p>
                <LocalUploadPreview
                  projectId={selectedProjectId ?? fixedProjectId ?? undefined}
                  progress={uploadProgress}
                  file={
                    queue.find((item) => item.status === 'uploading' && !isImageFile(item.file))
                      ?.file
                  }
                />
                {uploadProgress > 0 && uploadProgress < 100 && (
                  <div className="h-2 w-full rounded-full bg-secondary">
                    <div
                      className="h-2 rounded-full bg-primary transition-all"
                      style={{ width: `${uploadProgress}%` }}
                    />
                  </div>
                )}
                {totalCount > 1 && (
                  <p className="text-xs text-muted-foreground">
                    {doneCount} of {totalCount} complete
                    {errorCount > 0 ? ` · ${errorCount} failed` : ''}
                  </p>
                )}
              </div>
            )}

            {!fixedProjectId && !isUploading && hasQueue && pendingCount > 0 && (
              <p className="text-xs text-muted-foreground">
                Click a project card to start uploading {pendingCount} file
                {pendingCount === 1 ? '' : 's'}.
              </p>
            )}

            {!isUploading && hasQueue && (doneCount > 0 || errorCount > 0) && (
              <p className="text-xs text-muted-foreground">
                {doneCount > 0 ? `${doneCount} uploaded` : ''}
                {doneCount > 0 && errorCount > 0 ? ', ' : ''}
                {errorCount > 0 ? `${errorCount} failed` : ''}
              </p>
            )}
          </div>
        </DialogContent>
      </Dialog>

      <AlertDialog open={showCancelUploadDialog} onOpenChange={setShowCancelUploadDialog}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Cancel upload?</AlertDialogTitle>
            <AlertDialogDescription>
              {totalCount > 1
                ? 'File uploads are in progress. If you cancel now, the current upload and any remaining queued files will be discarded.'
                : 'A file upload is in progress. If you cancel now, the current upload will be discarded.'}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={!isUploading}>Keep uploading</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={!isUploading}
              onClick={() => {
                void cancelPendingUpload();
              }}
            >
              Cancel upload
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
