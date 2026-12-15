'use client';

import {
  useState,
  useRef,
  useCallback,
  useEffect,
  useMemo,
  type DragEvent,
  type SetStateAction,
} from 'react';
import Hls from 'hls.js';
import { usePathname, useRouter } from 'next/navigation';
import { cn } from '@/lib/utils';
import { isImageFile } from '@/lib/client/project-image-upload';
import { isVideoFile } from '@/lib/client/project-video-upload';
import { brandStyle } from '@/lib/project-branding';
import { commentMarkerColor } from '@/lib/comment-tags';
import { type AnnotationStroke, type AnnotationCanvasHandle } from '@/components/annotation-canvas';
import { useLiveReview } from '@/components/video-page/hooks/use-live-review';
import { LiveReviewBar, LiveReviewEntryControl } from '@/components/video-page/live-review-bar';
import {
  LiveReviewCanvas,
  type LiveReviewCanvasHandle,
} from '@/components/video-page/live-review-canvas';
import type { LiveStroke } from '@/lib/live-review/protocol';
import { versionCommentsPath } from '@/lib/client/version-comments';
import { editorPluginTarget } from '@/components/video-page/editor-sync-dialog';
import { PlayerCore } from '@/components/video-page/player-core';
import { ImageReviewPlayer } from '@/components/video-page/image-review-player';
import { VideoPageHeader } from '@/components/video-page/video-page-header';
import { MediaPreviewDialog } from '@/components/video-page/media-preview-dialog';
import { useAttachmentCommentCounts } from '@/components/video-page/hooks/use-attachment-comment-counts';
import { CompareVersionsDialog } from '@/components/video-page/compare-versions-dialog';
import { VideoPageLoading } from '@/components/video-page/video-page-loading';
import { VideoPageError } from '@/components/video-page/video-page-error';
import { GuestNameGate } from '@/components/video-page/guest-name-gate';
import { useCommentMedia } from '@/components/video-page/hooks/use-comment-media';
import { validateAnnotationStrokes } from '@/lib/validation';
import { resolveR2PlaybackUrl } from '@/lib/video-upload-validation';
import { useVersionActions } from '@/components/video-page/hooks/use-version-actions';
import { useWatchProgress } from '@/components/video-page/hooks/use-watch-progress';
import { useVideoPlayer } from '@/components/video-page/hooks/use-video-player';
import { useVideoPresence } from '@/components/video-page/hooks/use-video-presence';
import { VideoPresence } from '@/components/video-page/video-presence';
import { readReview, takeUploadDraft, updateReview } from '@/lib/client/upload-review';
import { MAX_UPLOAD_COMMENTS, MAX_UPLOAD_COMMENT_LENGTH } from '@/lib/upload-comments';
import { useCommentActions } from '@/components/video-page/hooks/use-comment-actions';
import { useVideoPageData } from '@/components/video-page/hooks/use-video-page-data';
import { useCommentExport } from '@/components/video-page/hooks/use-comment-export';
import { useDownloadActions } from '@/components/video-page/hooks/use-download-actions';
import { useVersionDurationSync } from '@/components/video-page/hooks/use-version-duration-sync';
import { CommentComposer } from '@/components/video-page/comment-composer';
import { CommentsPane } from '@/components/video-page/comments-pane';
import { AssetsPane } from '@/components/video-page/assets-pane';
import { ApprovalRequestDialog } from '@/components/video-page/approval-request-dialog';
import { ApprovalRequestsPanel } from '@/components/video-page/approval-requests-panel';
import type {
  VideoData,
  CommentMarker,
  PlayerAdapter,
  VideoPageCommentsActions,
  VideoPageCompareActions,
  VideoPageComposerActions,
  VideoPageHeaderActions,
} from '@/components/video-page/types';
import { useApprovals } from '@/components/video-page/hooks/use-approvals';
import { useVideoAssets } from '@/components/video-page/hooks/use-video-assets';
import { useSubtitles } from '@/components/video-page/hooks/use-subtitles';
import { useYoutubeCaptions } from '@/components/video-page/hooks/use-youtube-captions';
import {
  pickCaptionToggleLanguage,
  useSubtitleAppearance,
} from '@/components/video-page/hooks/subtitle-appearance';
import { readStoredSubtitleLanguage } from '@/components/video-page/hooks/subtitle-preference';
import {
  useBunnyPlaybackSource,
  versionPlaybackEndpoint,
} from '@/components/video-page/hooks/use-bunny-playback-source';
import { getSpeedOptionsForProvider } from '@/components/video-page/hooks/video-player-utils';
import type { AttachmentCommentTarget } from '@/lib/attachment-comment-target';
import type { CommentImage } from '@/components/video-page/types';
import { Download, UploadCloud } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { toast } from 'sonner';

function formatTime(seconds: number): string {
  const totalSeconds = Math.floor(seconds);
  const hrs = Math.floor(totalSeconds / 3600);
  const mins = Math.floor((totalSeconds % 3600) / 60);
  const secs = totalSeconds % 60;
  if (hrs > 0) {
    return `${hrs}:${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  }
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

function formatBunnyQualityLabel(
  level: { height?: number; bitrate?: number },
  index: number
): string {
  if (typeof level.height === 'number' && level.height > 0) {
    return `${level.height}p`;
  }
  if (typeof level.bitrate === 'number' && level.bitrate > 0) {
    return `${Math.round(level.bitrate / 1000)} kbps`;
  }
  return `Level ${index + 1}`;
}

export type VideoPageMode = 'dashboard' | 'watch';

interface VideoPageContentProps {
  upload?: {
    video: VideoData;
    file: File;
    copy?: File;
    header: React.ReactNode;
    saving: boolean;
    remove: (id: string) => void;
  };
  mode: VideoPageMode;
  videoId: string;
  projectId?: string;
  directUploadsEnabled?: boolean;
  imageUploadsEnabled?: boolean;
  directUploadProvider?: import('@/components/video-page/types').DirectUploadProvider;
}

export function VideoPageContent({
  upload,
  mode,
  videoId,
  projectId: propProjectId,
  directUploadsEnabled = false,
  imageUploadsEnabled = false,
  directUploadProvider = 'bunny',
}: VideoPageContentProps) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const bunnyViewportRef = useRef<HTMLDivElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  const playerRef = useRef<YT.Player | PlayerAdapter | null>(null);
  const timelineRef = useRef<HTMLDivElement>(null);
  const progressRef = useRef<HTMLDivElement>(null);
  const playheadRef = useRef<HTMLDivElement>(null);
  const scrubReadoutRef = useRef<HTMLDivElement>(null);
  const videoContainerRef = useRef<HTMLDivElement>(null);
  const pathname = usePathname();
  const scheduleWatchProgressSaveRef = useRef<
    (input: { progress: number; duration?: number; immediate?: boolean; force?: boolean }) => void
  >(() => {});
  const toggleCaptionsRef = useRef<() => void>(() => {});

  const {
    playingVoiceId,
    voiceProgress,
    voiceCurrentTime,
    voicePlaybackRate,
    downloadingVoiceIds,
    playVoice,
    stopVoice,
    toggleVoiceSpeed,
    downloadVoice,
  } = useCommentMedia();
  const [showResolved, setShowResolved] = useState(false);
  const [activeSidePane, setActiveSidePane] = useState<'comments' | 'assets'>('comments');
  const [highlightedAssetId, setHighlightedAssetId] = useState<string | null>(null);
  const [assetToOpenId, setAssetToOpenId] = useState<string | null>(null);
  const [attachmentPreview, setAttachmentPreview] = useState<{
    kind: 'IMAGE' | 'AUDIO';
    src: string;
    title: string;
    target: AttachmentCommentTarget;
  } | null>(null);

  const editAnnotationCanvasRef = useRef<AnnotationCanvasHandle>(null);

  // Annotation state
  const [isAnnotating, setIsAnnotating] = useState(false);
  const [annotationStrokes, setAnnotationStrokes] = useState<AnnotationStroke[] | null>(null);
  const [viewingAnnotation, setViewingAnnotation] = useState<AnnotationStroke[] | null>(null);
  const annotationCanvasRef = useRef<AnnotationCanvasHandle>(null);

  const [guestName, setGuestName] = useState(() => {
    if (typeof window === 'undefined') return '';
    return localStorage.getItem('openframe_guest_name') || '';
  });
  const [guestNameConfirmed, setGuestNameConfirmed] = useState(() => {
    if (mode === 'dashboard') return true;
    if (typeof window === 'undefined') return false;
    return !!localStorage.getItem('openframe_guest_name');
  });

  // Compare dialog state
  const [showCompareDialog, setShowCompareDialog] = useState(false);
  const [selectedCompareVersions, setSelectedCompareVersions] = useState<Set<string>>(new Set());
  const [showApprovalRequestDialog, setShowApprovalRequestDialog] = useState(false);
  const [showApprovalsPanel, setShowApprovalsPanel] = useState(false);
  const router = useRouter();

  const {
    video: savedVideo,
    setVideo,
    loading,
    error,
    activeVersionId,
    setActiveVersionId,
    availableTags,
    selectedTagId,
    setSelectedTagId,
    projectId,
    fetchVersionComments,
  } = useVideoPageData({
    mode,
    videoId,
    propProjectId,
  });

  const video = upload?.video ?? savedVideo;
  const isGuest = video ? !video.isAuthenticated : false;
  const canInitializePlayer = mode !== 'watch' || !isGuest || guestNameConfirmed;
  const normalizedGuestName = guestName.trim();
  const canUploadAssets = !!video?.canUploadAssets;
  const canDownloadAssets = !!video?.canDownloadAssets;
  const isImage =
    video?.mediaType === 'IMAGE' ||
    video?.versions?.some((version) => version.providerId === 'r2-image');
  const { counts: attachmentCommentCounts, refresh: refreshAttachmentCommentCounts } =
    useAttachmentCommentCounts(videoId, activeVersionId);
  const openCommentImage = useCallback(
    (commentId: string, image: CommentImage) => {
      stopVoice();
      setAttachmentPreview({
        kind: 'IMAGE',
        src: image.url,
        title: 'Image attachment',
        target: { type: 'comment-image', id: commentId, url: image.url },
      });
      void refreshAttachmentCommentCounts();
    },
    [stopVoice, refreshAttachmentCommentCounts]
  );
  const openCommentAudio = useCallback(
    (commentId: string, url: string) => {
      stopVoice();
      setAttachmentPreview({
        kind: 'AUDIO',
        src: url,
        title: 'Voice note',
        target: { type: 'comment-audio', id: commentId },
      });
      void refreshAttachmentCommentCounts();
    },
    [stopVoice, refreshAttachmentCommentCounts]
  );
  const downloadAttachmentImage = useCallback(async (src: string) => {
    try {
      const response = await fetch(src);
      if (!response.ok) throw new Error('Download unavailable');
      const objectUrl = URL.createObjectURL(await response.blob());
      const anchor = document.createElement('a');
      anchor.href = objectUrl;
      anchor.download =
        new URL(src, window.location.origin).pathname.split('/').pop() || 'attachment.png';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(objectUrl);
    } catch {
      toast.error('Failed to download image');
    }
  }, []);

  const {
    assets,
    isLoadingAssets,
    isCreatingAsset,
    deletingAssetIds,
    activeDownloadAssetId,
    isDownloadingAll,
    hasMoreAssets,
    isLoadingMoreAssets,
    fetchAssets,
    loadMoreAssets,
    createAsset,
    deleteAsset,
    downloadAsset,
    downloadAllAssets,
    getGuestUploadToken,
  } = useVideoAssets({
    videoId,
    isAuthenticated: !!video?.isAuthenticated,
    canUploadAssets,
    canDownloadAssets,
    guestName: normalizedGuestName,
  });

  // Memoize toggle show resolved handler
  const handleToggleShowResolved = useCallback(() => {
    setShowResolved((prev) => !prev);
  }, []);

  // A mention opens the asset's preview in place, so the comment list keeps its scroll
  // position. An asset that is not loaded yet (a later page) falls back to the Assets pane.
  const handleAssetMentionClick = useCallback(
    (assetId: string) => {
      if (assets.some((asset) => asset.id === assetId)) {
        setAssetToOpenId(assetId);
        return;
      }
      setActiveSidePane('assets');
      setHighlightedAssetId(assetId);
    },
    [assets]
  );

  const { isExportingCsv, isExportingPdf, isExportingNle, exportComments } = useCommentExport({
    activeVersionId,
    showResolved,
  });

  // Determine current user info for permission checks and comment display
  const refreshAssetsAfterDriveImport = useCallback(() => {
    void fetchAssets({ silent: true });
  }, [fetchAssets]);
  const currentUserId = video?.currentUserId || null;
  const currentUserName = video?.currentUserName || null;
  const canResolveComments = !!video?.canResolveComments;
  const canRequestApproval = !!video?.canRequestApproval;
  const canShareVideo = !!video?.canShareVideo;

  const {
    requests: approvalRequests,
    candidates: approvalCandidates,
    isLoadingRequests: isLoadingApprovals,
    isLoadingCandidates: isLoadingApprovalCandidates,
    isSubmittingRequest: isSubmittingApprovalRequest,
    isSubmittingDecision: isSubmittingApprovalDecision,
    isCancelingRequest: isCancelingApprovalRequest,
    activePendingRequest,
    error: approvalError,
    setError: setApprovalError,
    fetchRequests: fetchApprovalRequests,
    fetchCandidates: fetchApprovalCandidates,
    createRequest: createApprovalRequest,
    submitDecision: submitApprovalDecision,
    cancelRequest: cancelApprovalRequest,
  } = useApprovals({
    projectId,
    activeVersionId,
    currentUserId,
  });

  // Memoize active version lookup to avoid recalculating on every render
  const activeVersion = useMemo(() => {
    return (
      video?.versions?.find((v) => v.id === activeVersionId) ||
      video?.versions?.find((v) => v.isActive) ||
      video?.versions?.[0]
    );
  }, [video?.versions, activeVersionId]);
  const activeProviderId = activeVersion?.providerId;
  const speedOptions = getSpeedOptionsForProvider(activeProviderId);
  // Only the providers that play through our own <video> element can carry a <track>.
  // A YouTube version is an iframe we do not control, and it brings its own captions.
  const supportsSubtitles = activeProviderId === 'bunny' || activeProviderId === 'r2';
  const {
    subtitles,
    subtitleTrackKey,
    canManageSubtitles,
    activeSubtitleLanguage,
    selectSubtitleLanguage,
    uploadSubtitle,
    deleteSubtitle,
    isUploadingSubtitle,
  } = useSubtitles({
    videoId,
    versionId: activeVersionId,
    videoRef,
    supportsSubtitles,
  });
  const [liveDrawingControls, setLiveDrawingControls] = useState<HTMLDivElement | null>(null);
  const liveDrawingRef = useRef<LiveReviewCanvasHandle>(null);
  const getLiveAnnotation = useCallback(() => liveDrawingRef.current?.getAnnotation() ?? null, []);
  const refreshLiveComments = useCallback(() => {
    if (activeVersionId) void fetchVersionComments(activeVersionId, false);
  }, [activeVersionId, fetchVersionComments]);
  const liveReview = useLiveReview({
    videoId,
    versionId: activeVersionId,
    providerId: activeProviderId,
    guestName: normalizedGuestName,
    videoRef,
    onCommentsChanged: refreshLiveComments,
    onVersionSelect: setActiveVersionId,
    enabled: !upload && !!video && canInitializePlayer && !isImage,
  });
  const saveLiveDrawing = useCallback(
    async (strokes: LiveStroke[], timestamp: number) => {
      const versionId = liveReview.snapshot?.versionId;
      if (!versionId || !liveReview.canDraw)
        throw new Error('Join the paused room to save a drawing.');
      const response = await fetch(versionCommentsPath(versionId), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          timestamp,
          annotationData: strokes.map(({ points, color, width }) => ({ points, color, width })),
          ...(isGuest ? { guestName: normalizedGuestName } : {}),
        }),
      });
      if (!response.ok) throw new Error('The drawing could not be saved. Please try again.');
      await fetchVersionComments(versionId, false);
    },
    [
      liveReview.snapshot?.versionId,
      liveReview.canDraw,
      isGuest,
      normalizedGuestName,
      fetchVersionComments,
    ]
  );
  const activeVersionDuration = activeVersion?.duration;
  const bunnyPlayback = useBunnyPlaybackSource(
    activeVersion?.providerId === 'bunny' ? versionPlaybackEndpoint(activeVersion.id) : null
  );
  const bunnyPlaybackBaseUrl = bunnyPlayback.baseUrl;
  const embedUrl = useMemo(() => {
    if (!activeVersion) return '';
    if (activeVersion.providerId === 'youtube') {
      const base = `https://www.youtube.com/embed/${activeVersion.videoId}?enablejsapi=1&rel=0&modestbranding=1&controls=0&showinfo=0&iv_load_policy=3&disablekb=1`;
      if (typeof window === 'undefined') return base;
      const origin = window.location.origin;
      return `${base}&origin=${encodeURIComponent(origin)}`;
    }
    if (activeVersion.providerId === 'bunny') {
      return bunnyPlaybackBaseUrl ? `${bunnyPlaybackBaseUrl}playlist.m3u8` : '';
    }
    if (activeVersion.providerId === 'r2') {
      return resolveR2PlaybackUrl(activeVersion);
    }
    try {
      const url = new URL(activeVersion.originalUrl);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        return '';
      }
      return activeVersion.originalUrl;
    } catch {
      return '';
    }
  }, [activeVersion, bunnyPlaybackBaseUrl]);

  const {
    isReady,
    openLocalFile,
    youtubeModuleRevision,
    bunnyPlaybackState,
    currentTime,
    setCurrentTime,
    videoDuration,
    durationVersionId,
    isLocalPreview,
    isReviewCopy,
    isPlaying,
    isLoopEnabled,
    isMuted,
    isFrameMode,
    frameStepLabel,
    showScrubReadout,
    playbackSpeed,
    qualityOptions,
    selectedQualityLevel,
    autoPlaysOriginal,
    isBunnyPortraitSource,
    bunnyPortraitFrameWidth,
    cursorIdle,
    isFullscreenMode,
    showComments,
    setShowComments,
    handleVideoMouseMove,
    handleVideoMouseLeave,
    handlePlayPause,
    handleLoopToggle,
    handleSeekToTimestamp: handleLocalSeekToTimestamp,
    handleMuteToggle,
    handleFrameModeToggle,
    handleSkip,
    handleSpeedChange,
    handleQualityChange,
    handleTimelinePointerDown,
    handleTimelinePointerMove,
    toggleFullscreen,
  } = useVideoPlayer({
    reviewOwner: mode === 'dashboard' ? currentUserId : null,
    uploadFile: upload?.file,
    uploadCopy: upload?.copy,
    videoId,
    activeVersion,
    activeVersionId,
    activeProviderId,
    embedUrl,
    canInitializePlayer,
    iframeRef,
    videoRef,
    bunnyViewportRef,
    timelineRef,
    progressRef,
    playheadRef,
    scrubReadoutRef,
    hlsRef,
    playerRef,
    formatTime,
    formatBunnyQualityLabel,
    speedOptions,
    scheduleWatchProgressSaveRef,
    setViewingAnnotation,
    toggleCaptionsRef,
    playbackLocked: liveReview.playbackLocked,
    loopDisabled: liveReview.isJoined,
    autoOriginalAllowed: !!video?.canDownload,
    bunnySource: bunnyPlayback,
  });

  const presence = useVideoPresence({
    videoId,
    enabled:
      !upload &&
      !loading &&
      !error &&
      video?.id === videoId &&
      !!activeVersion &&
      canInitializePlayer,
    isPlaying: !isImage && isPlaying,
    guestName: isGuest ? normalizedGuestName : undefined,
  });

  const { isJoined: isLiveReviewJoined, selectComment: selectLiveComment } = liveReview;
  const handleSeekToTimestamp = useCallback(
    (
      timestamp: number,
      annotation?: string | null,
      options?: { pauseAfterSeek?: boolean; timestampEnd?: number | null; commentId?: string }
    ) => {
      if (isLiveReviewJoined && options?.commentId) {
        setViewingAnnotation(null);
        selectLiveComment(options.commentId, options.pauseAfterSeek);
        return;
      }
      handleLocalSeekToTimestamp(timestamp, annotation, options);
    },
    [handleLocalSeekToTimestamp, isLiveReviewJoined, selectLiveComment]
  );

  const { subtitleAppearance, setSubtitleAppearance } = useSubtitleAppearance();

  const { youtubeCaptionTracks, activeYoutubeCaptionLanguage, selectYoutubeCaptionLanguage } =
    useYoutubeCaptions({
      videoId,
      versionId: activeVersionId,
      playerRef,
      enabled: activeProviderId === 'youtube',
      isReady,
      moduleRevision: youtubeModuleRevision,
      captionSize: subtitleAppearance.size,
    });

  // One CC menu, two sources behind it. A YouTube version can only offer the captions the
  // video already carries, so nothing there is ours to manage.
  const isYoutubeVersion = activeProviderId === 'youtube';
  const subtitleTracks = isYoutubeVersion ? youtubeCaptionTracks : subtitles;
  const activeCaptionLanguage = isYoutubeVersion
    ? activeYoutubeCaptionLanguage
    : activeSubtitleLanguage;
  const selectCaptionLanguage = isYoutubeVersion
    ? selectYoutubeCaptionLanguage
    : selectSubtitleLanguage;

  // The language the shortcut brings back after it has turned subtitles off. Turning them
  // off also forgets the stored preference, so this is the only place it survives.
  const lastCaptionLanguageRef = useRef<string | null>(null);
  useEffect(() => {
    if (activeCaptionLanguage) lastCaptionLanguageRef.current = activeCaptionLanguage;
  }, [activeCaptionLanguage]);

  const toggleCaptions = useCallback(() => {
    // Other providers play in an iframe that cannot show a track, and switching there
    // would still rewrite the language remembered for this video.
    if (!isYoutubeVersion && !supportsSubtitles) return;
    const next = pickCaptionToggleLanguage({
      active: activeCaptionLanguage,
      previous: lastCaptionLanguageRef.current,
      stored: readStoredSubtitleLanguage(videoId),
      available: subtitleTracks.map((track) => track.language),
    });
    if (next === activeCaptionLanguage) return;
    selectCaptionLanguage(next);
  }, [
    activeCaptionLanguage,
    isYoutubeVersion,
    selectCaptionLanguage,
    subtitleTracks,
    supportsSubtitles,
    videoId,
  ]);

  useEffect(() => {
    toggleCaptionsRef.current = toggleCaptions;
  }, [toggleCaptions]);

  const {
    savedProgress,
    showResumePrompt,
    scheduleWatchProgressSave,
    handleResumeFromSaved,
    handleDismissResume,
  } = useWatchProgress({
    videoId,
    activeVersionId: isImage ? null : activeVersionId,
    isAuthenticated: !!video?.isAuthenticated,
    pathname,
    playerRef,
    isReady,
    currentTime,
    videoDuration,
    playbackLocked: liveReview.isJoined,
  });

  useEffect(() => {
    scheduleWatchProgressSaveRef.current = scheduleWatchProgressSave;
  }, [scheduleWatchProgressSave]);

  const handleResumeFromSavedWithSync = useCallback(() => {
    const resumed = handleResumeFromSaved();
    if (typeof resumed === 'number') {
      setCurrentTime(resumed);
    }
  }, [handleResumeFromSaved, setCurrentTime]);

  const { activeDownloadTarget, isDownloadingVideo, startDownload } = useDownloadActions({
    activeVersion,
    video,
  });

  // Memoize comments array
  const comments = useMemo(() => {
    return activeVersion?.comments || [];
  }, [activeVersion]);

  // Memoize filtered comments to avoid filtering on every render
  const filteredComments = useMemo(() => {
    return comments.filter((c) => showResolved || !c.isResolved);
  }, [comments, showResolved]);

  // Memoize sorted comments to avoid sorting on every render
  const sortedComments = useMemo(() => {
    return [...filteredComments].sort((a, b) => a.timestamp - b.timestamp);
  }, [filteredComments]);

  // Memoize duration computation
  const duration = useMemo(() => {
    return videoDuration || activeVersion?.duration || 0;
  }, [videoDuration, activeVersion?.duration]);

  const selectedQualityLabel = useMemo(() => {
    if (isLocalPreview) return 'Local';
    if (isReviewCopy) return '720p preview';
    if (selectedQualityLevel === -2) return 'Original';
    if (selectedQualityLevel === -1) return autoPlaysOriginal ? 'Auto (Original)' : 'Auto';
    return qualityOptions.find((option) => option.level === selectedQualityLevel)?.label ?? 'Auto';
  }, [autoPlaysOriginal, isLocalPreview, isReviewCopy, qualityOptions, selectedQualityLevel]);

  useEffect(() => {
    if (!activeVersionId || mode !== 'dashboard') return;
    void fetchApprovalRequests();
  }, [activeVersionId, fetchApprovalRequests, mode]);

  useEffect(() => {
    if (!showApprovalRequestDialog || mode !== 'dashboard') return;
    void fetchApprovalCandidates();
  }, [fetchApprovalCandidates, mode, showApprovalRequestDialog]);

  const {
    commentText: savedText,
    setCommentText: setSavedText,
    isSubmittingComment,
    isRecording,
    recordingTime,
    audioBlob,
    isUploadingAudio,
    imageFiles,
    commentRangeStart,
    commentRangeEnd,
    toggleCommentRangeSelection,
    clearCommentRangeSelection,
    isUploadingImage,
    imageInputRef,
    removeImageFile,
    handleAddComment,
    handleImageSelect,
    handlePaste,
    handleDrop,
    startRecording,
    stopRecording,
    cancelRecording,
    submitCommentWithMedia,
    replyingTo,
    setReplyingTo,
    replyText,
    setReplyText,
    isSubmittingReply,
    isReplyRecording,
    replyRecordingTime,
    replyAudioBlob,
    replyImageFiles,
    replyRangeStart,
    replyRangeEnd,
    toggleReplyRangeSelection,
    clearReplyRangeSelection,
    isUploadingReplyAudio,
    isUploadingReplyImage,
    replyImageInputRef,
    handleReplyComment,
    startReplyRecording,
    stopReplyRecording,
    cancelReplyRecording,
    submitReplyWithMedia,
    editingCommentId,
    editText,
    setEditText,
    editTagId,
    setEditTagId,
    editAnnotationData,
    setEditAnnotationData,
    isEditingAnnotation,
    setIsEditingAnnotation,
    editImageUrls,
    editImageFiles,
    editImageInputRef,
    startEditingComment,
    startEditingReply,
    cancelEditingComment,
    removeEditImageUrl,
    isSubmittingEdit,
    handleEditComment,
    handleDeleteComment,
    handleResolveComment,
  } = useCommentActions({
    videoId,
    isImage,
    setVideo,
    activeVersionId,
    activeVersion,
    currentTime,
    isGuest,
    normalizedGuestName,
    currentUserName,
    canResolveComments,
    availableTags,
    selectedTagId,
    setSelectedTagId,
    annotationStrokes,
    setAnnotationStrokes,
    isAnnotating,
    setIsAnnotating,
    setViewingAnnotation,
    annotationCanvasRef,
    getAnnotationForComment: liveReview.isJoined ? getLiveAnnotation : undefined,
    editAnnotationCanvasRef,
    fetchVersionComments,
    fetchAssets,
  });

  // Only submitted notes go into the upload request. Carry unfinished text into
  // the saved version without posting it or replacing another unsent note.
  const commentText = upload ? (readReview(upload.file)?.draft ?? '') : savedText;
  const setCommentText = upload
    ? (draft: string) => updateReview(upload.file, { draft })
    : setSavedText;
  useEffect(() => {
    if (!activeVersionId || mode !== 'dashboard' || !currentUserId) return;
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      const draft = takeUploadDraft(activeVersionId, currentUserId);
      if (draft) setSavedText((previous) => (previous ? previous + '\n' + draft : draft));
    });
    return () => {
      active = false;
    };
  }, [activeVersionId, currentUserId, mode, setSavedText]);

  function addUploadComment() {
    if (!upload) return;
    const draft = readReview(upload.file);
    const player = videoRef.current;
    const content = commentText.trim();
    if (!player?.videoWidth || !isReady || !content || draft?.saving) return;
    const timestamp = player.currentTime;
    if (
      !Number.isFinite(timestamp) ||
      timestamp < 0 ||
      content.includes('\0') ||
      timestamp >= 86400 ||
      content.length > MAX_UPLOAD_COMMENT_LENGTH ||
      (draft?.comments.length ?? 0) >= MAX_UPLOAD_COMMENTS
    ) {
      toast.error('Upload comment limit reached.');
      return;
    }
    updateReview(upload.file, {
      comments: [...(draft?.comments ?? []), { content, timestamp }],
      time: timestamp,
    });
    setCommentText('');
  }

  const setReviewVersionId = useCallback(
    (value: SetStateAction<string | null>) => {
      const nextVersionId = typeof value === 'function' ? value(activeVersionId) : value;
      if (nextVersionId !== activeVersionId) {
        setIsAnnotating(false);
        setAnnotationStrokes(null);
        setViewingAnnotation(null);
        cancelEditingComment();
      }
      setActiveVersionId(nextVersionId);
    },
    [activeVersionId, cancelEditingComment, setActiveVersionId]
  );

  const {
    showVersionDialog,
    setShowVersionDialog,
    newVersionUrl,
    newVersionLabel,
    setNewVersionLabel,
    newVersionSource,
    newVersionUrlError,
    isCreatingVersion,
    newVersionMode,
    setNewVersionMode,
    newVersionFile,
    setNewVersionFile,
    newVersionUploadProgress,
    newVersionUploadStatus,
    handleNewVersionUrlChange,
    handleCreateVersion,
    uploadDroppedVersionFile,
    showDeleteVersionDialog,
    setShowDeleteVersionDialog,
    setVersionToDelete,
    isDeletingVersion,
    handleDeleteVersion,
  } = useVersionActions({
    projectId: propProjectId,
    videoId,
    mediaType: isImage ? 'IMAGE' : 'VIDEO',
    imageUploadsEnabled,
    directUploadsEnabled,
    directUploadProvider,
    setVideo,
    activeVersionId,
    setActiveVersionId: setReviewVersionId,
  });

  // A file dragged from the desktop onto the player column becomes a new version.
  // The side panes have drop zones of their own (attachments, assets) and are not
  // inside the column, so they keep working.
  // Same conditions as the New Version button: only the dashboard renders its
  // dialog, and a live room locks the version.
  const canDropVersionFile =
    mode === 'dashboard' &&
    !liveReview.isJoined &&
    (canShareVideo || canRequestApproval) &&
    (isImage ? imageUploadsEnabled : directUploadsEnabled) &&
    !isCreatingVersion;
  const [isVersionFileDragOver, setIsVersionFileDragOver] = useState(false);
  const versionFileDragDepthRef = useRef(0);
  const acceptsVersionFileDrag = (event: DragEvent<HTMLDivElement>) =>
    canDropVersionFile &&
    event.dataTransfer.types.includes('Files') &&
    // React bubbles drags out of the portalled New Version dialog too, whose own
    // file input must keep receiving its drop.
    event.currentTarget.contains(event.target as Node);
  const handleVersionFileDrop = (event: DragEvent<HTMLDivElement>) => {
    versionFileDragDepthRef.current = 0;
    setIsVersionFileDragOver(false);
    if (!acceptsVersionFileDrag(event)) return;
    event.preventDefault();
    const files = Array.from(event.dataTransfer.files);
    if (files.length !== 1) {
      toast.error('Drop a single file to add it as a new version');
      return;
    }
    const [file] = files;
    if (isImage ? !isImageFile(file) : !isVideoFile(file)) {
      toast.error(
        isImage
          ? 'Drop a PNG, JPEG, or WebP image to add a new version'
          : 'Drop a video file to add a new version'
      );
      return;
    }
    uploadDroppedVersionFile(file);
  };

  const handleVersionSelect = useCallback(
    (versionId: string) => {
      if (!liveReview.isJoined) setReviewVersionId(versionId);
    },
    [liveReview.isJoined, setReviewVersionId]
  );

  const commentMarkers = useMemo<CommentMarker[]>(() => {
    return filteredComments.map((comment) => ({
      id: comment.id,
      timestamp: comment.timestamp,
      timestampEnd: comment.timestampEnd,
      color: commentMarkerColor(comment.tag?.color, comment.isResolved),
      annotationData: comment.annotationData,
      preview: `${comment.tag ? ` [${comment.tag.name}]` : ''} - ${comment.content?.substring(0, 30) || '(voice note)'}...`,
    }));
  }, [filteredComments]);

  const editAnnotationInitialStrokes = useMemo<AnnotationStroke[] | undefined>(() => {
    if (editAnnotationData) {
      try {
        const parsed = JSON.parse(editAnnotationData);
        return (validateAnnotationStrokes(parsed) as AnnotationStroke[] | null) ?? undefined;
      } catch {
        return undefined;
      }
    }

    const editingComment = comments.find((comment) => comment.id === editingCommentId);
    if (!editingComment?.annotationData) return undefined;
    try {
      const parsed = JSON.parse(editingComment.annotationData);
      return (validateAnnotationStrokes(parsed) as AnnotationStroke[] | null) ?? undefined;
    } catch {
      return undefined;
    }
  }, [editAnnotationData, comments, editingCommentId]);

  useVersionDurationSync({
    videoDuration: isImage ? 0 : videoDuration,
    durationVersionId,
    activeVersionDuration,
    activeVersionId,
    propProjectId,
    videoId,
    setVideo,
  });

  const containerHeight = 'h-dvh';
  const backHref =
    mode === 'dashboard'
      ? `/projects/${propProjectId}`
      : video?.projectId
        ? `/projects/${video.projectId}`
        : '/';
  const isBunnyVersion = activeVersion?.providerId === 'bunny';
  const showBunnyProcessingOverlay =
    isBunnyVersion && bunnyPlaybackState === 'processing' && !isReady;
  const isR2Version = activeVersion?.providerId === 'r2';
  const showBunnyErrorOverlay =
    ((isBunnyVersion || isR2Version || upload !== undefined) && bunnyPlaybackState === 'error') ||
    (isBunnyVersion && bunnyPlayback.failed);

  const confirmGuestName = useCallback(() => {
    if (!guestName.trim()) return;
    localStorage.setItem('openframe_guest_name', guestName.trim());
    setGuestNameConfirmed(true);
  }, [guestName]);

  const handleDeleteCurrentVersionClick = useCallback(() => {
    setVersionToDelete(activeVersionId);
    setShowDeleteVersionDialog(true);
  }, [activeVersionId, setShowDeleteVersionDialog, setVersionToDelete]);

  const handleOpenCompare = useCallback(() => {
    setSelectedCompareVersions(new Set(activeVersionId ? [activeVersionId] : []));
    setShowCompareDialog(true);
  }, [activeVersionId]);

  const handleOpenApprovalRequestDialog = useCallback(() => {
    setApprovalError('');
    setShowApprovalRequestDialog(true);
  }, [setApprovalError]);

  const handleOpenApprovalsPanel = useCallback(() => {
    setApprovalError('');
    setShowApprovalsPanel(true);
    void fetchApprovalRequests();
  }, [fetchApprovalRequests, setApprovalError]);

  const toggleCompareVersion = useCallback((versionId: string) => {
    setSelectedCompareVersions((prev) => {
      const next = new Set(prev);
      if (next.has(versionId)) {
        next.delete(versionId);
      } else {
        next.add(versionId);
      }
      return next;
    });
  }, []);

  const handleCompareConfirm = useCallback(() => {
    const ids = Array.from(selectedCompareVersions).join(',');
    setShowCompareDialog(false);
    router.push(`/projects/${propProjectId}/videos/${videoId}/compare?versions=${ids}`);
  }, [propProjectId, router, selectedCompareVersions, videoId]);

  const handleStartEditAnnotation = useCallback(() => {
    if (playerRef.current?.pauseVideo) {
      playerRef.current.pauseVideo();
    }
    setIsEditingAnnotation(true);
    setIsAnnotating(false);
  }, [setIsEditingAnnotation]);

  const pauseVideoForAnnotation = useCallback(() => {
    if (playerRef.current?.pauseVideo) {
      playerRef.current.pauseVideo();
    }
  }, []);

  const headerActions: VideoPageHeaderActions = useMemo(
    () => ({
      onVersionSelect: handleVersionSelect,
      onDeleteCurrentVersionClick: handleDeleteCurrentVersionClick,
      onDownload: startDownload,
      onOpenCompare: handleOpenCompare,
      onCreateVersion: handleCreateVersion,
    }),
    [
      handleVersionSelect,
      handleDeleteCurrentVersionClick,
      startDownload,
      handleOpenCompare,
      handleCreateVersion,
    ]
  );

  const commentsActions: VideoPageCommentsActions = useMemo(
    () => ({
      onExportComments: exportComments,
      onResolveComment: handleResolveComment,
      onEditComment: handleEditComment,
      onDeleteComment: handleDeleteComment,
      onReplyComment: handleReplyComment,
      onSubmitReplyWithMedia: submitReplyWithMedia,
      onStartEditAnnotation: handleStartEditAnnotation,
    }),
    [
      exportComments,
      handleResolveComment,
      handleEditComment,
      handleDeleteComment,
      handleReplyComment,
      submitReplyWithMedia,
      handleStartEditAnnotation,
    ]
  );

  const composerActions: VideoPageComposerActions = useMemo(
    () => ({
      onSubmitCommentWithMedia: submitCommentWithMedia,
      onAddComment: handleAddComment,
      onPauseVideoForAnnotation: pauseVideoForAnnotation,
    }),
    [submitCommentWithMedia, handleAddComment, pauseVideoForAnnotation]
  );

  const compareActions: VideoPageCompareActions = useMemo(
    () => ({
      onToggleVersion: toggleCompareVersion,
      onCompare: handleCompareConfirm,
    }),
    [toggleCompareVersion, handleCompareConfirm]
  );

  if (loading) {
    return (
      <VideoPageLoading
        containerHeight={containerHeight}
        mode={mode}
        isFullscreenMode={isFullscreenMode}
        cursorIdle={cursorIdle}
        isPlaying={isPlaying}
        showComments={showComments}
      />
    );
  }

  if (error || !video || !activeVersion) {
    return (
      <VideoPageError
        containerHeight={containerHeight}
        error={error}
        mode={mode}
        projectId={propProjectId}
      />
    );
  }

  if (mode === 'watch' && isGuest && !guestNameConfirmed) {
    return (
      <GuestNameGate
        guestName={guestName}
        setGuestName={setGuestName}
        onConfirm={confirmGuestName}
      />
    );
  }

  return (
    <div
      className={cn(containerHeight, 'group/page flex flex-col bg-background overflow-hidden')}
      style={brandStyle(video.branding?.color)}
    >
      {/* Stacked on a short phone, the player and a usable comments pane can need more
          than the screen, so the page scrolls there instead of clipping the composer. */}
      <div className="flex-1 flex flex-col wide:flex-row overflow-y-auto wide:overflow-hidden min-h-0">
        <div
          className={cn(
            'w-full min-w-0 flex flex-col',
            // Stacked under the player, the comments take the leftover height, so the
            // player column only grows to fill the screen when they are hidden.
            isFullscreenMode || !showComments
              ? 'flex-1 min-h-0'
              : 'shrink-0 wide:flex-1 wide:min-h-0',
            (isFullscreenMode || isVersionFileDragOver) && 'relative'
          )}
          onDragEnter={(event) => {
            if (!acceptsVersionFileDrag(event)) return;
            event.preventDefault();
            versionFileDragDepthRef.current += 1;
            setIsVersionFileDragOver(true);
          }}
          onDragOver={(event) => {
            if (!acceptsVersionFileDrag(event)) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = 'copy';
          }}
          onDragLeave={(event) => {
            if (!acceptsVersionFileDrag(event)) return;
            versionFileDragDepthRef.current = Math.max(0, versionFileDragDepthRef.current - 1);
            if (versionFileDragDepthRef.current === 0) setIsVersionFileDragOver(false);
          }}
          onDrop={handleVersionFileDrop}
        >
          {isVersionFileDragOver && (
            <div className="pointer-events-none absolute inset-0 z-50 flex items-center justify-center border-2 border-dashed border-primary bg-background/70 backdrop-blur-sm">
              <div className="text-center">
                <UploadCloud className="mx-auto mb-3 h-10 w-10 text-primary" />
                <p className="text-lg font-semibold">Drop to add a new version</p>
                <p className="mt-1 text-sm text-muted-foreground">
                  It becomes the current version of {video.title}.
                </p>
              </div>
            </div>
          )}
          {upload ? (
            !isFullscreenMode && upload.header
          ) : (
            <VideoPageHeader
              mode={mode}
              mediaType={isImage ? 'IMAGE' : 'VIDEO'}
              backHref={backHref}
              title={video.title}
              projectName={video.project.name}
              projectLogoUrl={video.branding?.logoUrl ?? null}
              isFullscreenMode={isFullscreenMode}
              cursorIdle={cursorIdle}
              isPlaying={isPlaying}
              versions={video.versions}
              activeVersion={activeVersion}
              activeVersionId={activeVersionId}
              onVersionSelect={headerActions.onVersionSelect}
              versionSelectionLocked={liveReview.isJoined}
              presenceControl={
                <VideoPresence participants={presence.participants} status={presence.status} />
              }
              liveReviewControl={
                <LiveReviewEntryControl
                  discovery={liveReview.discovery}
                  provider={activeProviderId}
                  isJoined={liveReview.isJoined}
                  busy={isCreatingVersion || liveReview.connectionStatus === 'connecting'}
                  error={liveReview.error}
                  onStart={liveReview.start}
                  onJoin={liveReview.join}
                />
              }
              onDeleteCurrentVersionClick={headerActions.onDeleteCurrentVersionClick}
              showDeleteVersionDialog={showDeleteVersionDialog}
              setShowDeleteVersionDialog={setShowDeleteVersionDialog}
              isDeletingVersion={isDeletingVersion}
              onDeleteVersion={handleDeleteVersion}
              videoCanDownload={!!video.canDownload}
              isDownloadingVideo={isDownloadingVideo}
              activeDownloadTarget={activeDownloadTarget}
              onDownload={headerActions.onDownload}
              projectId={projectId}
              videoId={videoId}
              directUploadsEnabled={directUploadsEnabled}
              imageUploadsEnabled={imageUploadsEnabled}
              showVersionDialog={showVersionDialog}
              setShowVersionDialog={setShowVersionDialog}
              newVersionMode={newVersionMode}
              setNewVersionMode={setNewVersionMode}
              newVersionUrl={newVersionUrl}
              handleNewVersionUrlChange={handleNewVersionUrlChange}
              newVersionUrlError={newVersionUrlError}
              newVersionSource={newVersionSource}
              newVersionFile={newVersionFile}
              setNewVersionFile={setNewVersionFile}
              newVersionLabel={newVersionLabel}
              setNewVersionLabel={setNewVersionLabel}
              newVersionUploadStatus={newVersionUploadStatus}
              newVersionUploadProgress={newVersionUploadProgress}
              isCreatingVersion={isCreatingVersion}
              onCreateVersion={headerActions.onCreateVersion}
              onOpenCompare={headerActions.onOpenCompare}
              canRequestApproval={canRequestApproval}
              canShareVideo={canShareVideo}
              hasPendingApprovalRequest={!!activePendingRequest}
              onOpenApprovalRequest={handleOpenApprovalRequestDialog}
              onOpenApprovalsPanel={handleOpenApprovalsPanel}
            />
          )}

          {isImage ? (
            <ImageReviewPlayer
              key={activeVersion.id}
              versionId={activeVersion.id}
              src={activeVersion.originalUrl}
              title={video.title}
              isFullscreenMode={isFullscreenMode}
              toggleFullscreen={toggleFullscreen}
              showComments={showComments}
              setShowComments={setShowComments}
              isAnnotating={isAnnotating}
              annotationCanvasRef={annotationCanvasRef}
              setAnnotationStrokes={setAnnotationStrokes}
              setIsAnnotating={setIsAnnotating}
              setViewingAnnotation={setViewingAnnotation}
              viewingAnnotation={viewingAnnotation}
              isEditingAnnotation={isEditingAnnotation}
              editAnnotationCanvasRef={editAnnotationCanvasRef}
              editAnnotationInitialStrokes={editAnnotationInitialStrokes}
              setEditAnnotationData={setEditAnnotationData}
              setIsEditingAnnotation={setIsEditingAnnotation}
            />
          ) : (
            <>
              <LiveReviewBar
                discovery={liveReview.discovery}
                provider={activeProviderId}
                snapshot={liveReview.snapshot}
                participantId={liveReview.participantId}
                connection={liveReview.connectionStatus}
                isJoined={liveReview.isJoined}
                busy={isCreatingVersion || liveReview.connectionStatus === 'connecting'}
                autoplayBlocked={liveReview.autoplayBlocked}
                error={liveReview.error}
                onStart={liveReview.start}
                onJoin={liveReview.join}
                onLeave={liveReview.leave}
                onTransfer={liveReview.transfer}
                onEnd={liveReview.end}
                onRetryPlayback={liveReview.retryPlayback}
              />
              <PlayerCore
                openLocalFile={openLocalFile}
                liveOverlay={
                  liveReview.isJoined && liveReview.snapshot ? (
                    <LiveReviewCanvas
                      ref={liveDrawingRef}
                      controlsContainer={liveDrawingControls}
                      rejectedStroke={liveReview.rejectedStroke}
                      strokes={liveReview.snapshot.strokes}
                      previewStrokes={liveReview.snapshot.annotation?.strokes}
                      canvasEpoch={liveReview.snapshot.canvasEpoch}
                      participantId={liveReview.participantId}
                      canDraw={liveReview.canDraw}
                      isPaused={!liveReview.snapshot.playback.playing}
                      isManager={
                        liveReview.isManager && liveReview.connectionStatus === 'connected'
                      }
                      videoRef={videoRef}
                      onStroke={liveReview.sendStroke}
                      onUndo={liveReview.undo}
                      onClear={liveReview.clear}
                      onSave={saveLiveDrawing}
                    />
                  ) : null
                }
                activeVersionId={activeVersionId}
                activeProviderId={activeVersion?.providerId}
                embedUrl={embedUrl}
                videoRef={videoRef}
                iframeRef={iframeRef}
                bunnyViewportRef={bunnyViewportRef}
                timelineRef={timelineRef}
                progressRef={progressRef}
                playheadRef={playheadRef}
                scrubReadoutRef={scrubReadoutRef}
                videoContainerRef={videoContainerRef}
                showScrubReadout={showScrubReadout}
                isFullscreenMode={isFullscreenMode}
                cursorIdle={cursorIdle}
                isPlaying={isPlaying}
                isLoopEnabled={isLoopEnabled}
                loopDisabled={liveReview.isJoined}
                handleLoopToggle={handleLoopToggle}
                handlePlayPause={handlePlayPause}
                handleVideoMouseMove={handleVideoMouseMove}
                handleVideoMouseLeave={handleVideoMouseLeave}
                isBunnyPortraitSource={isBunnyPortraitSource}
                bunnyPortraitFrameWidth={bunnyPortraitFrameWidth}
                showBunnyProcessingOverlay={showBunnyProcessingOverlay}
                showBunnyErrorOverlay={showBunnyErrorOverlay}
                showResumePrompt={showResumePrompt && !liveReview.isJoined}
                savedProgress={savedProgress}
                formatTime={formatTime}
                handleResumeFromSaved={handleResumeFromSavedWithSync}
                handleDismissResume={handleDismissResume}
                isAnnotating={isAnnotating && !liveReview.isJoined}
                annotationCanvasRef={annotationCanvasRef}
                setAnnotationStrokes={setAnnotationStrokes}
                setIsAnnotating={setIsAnnotating}
                setViewingAnnotation={setViewingAnnotation}
                viewingAnnotation={viewingAnnotation}
                isEditingAnnotation={isEditingAnnotation && !liveReview.isJoined}
                editAnnotationCanvasRef={editAnnotationCanvasRef}
                editAnnotationInitialStrokes={editAnnotationInitialStrokes}
                setEditAnnotationData={setEditAnnotationData}
                setIsEditingAnnotation={setIsEditingAnnotation}
                currentTime={currentTime}
                duration={duration}
                isFrameMode={isFrameMode}
                frameStepLabel={frameStepLabel}
                handleSkip={handleSkip}
                handleFrameModeToggle={handleFrameModeToggle}
                handleMuteToggle={handleMuteToggle}
                isMuted={isMuted}
                selectedQualityLabel={selectedQualityLabel}
                selectedQualityLevel={selectedQualityLevel}
                qualityOptions={qualityOptions}
                handleQualityChange={handleQualityChange}
                subtitles={subtitles}
                subtitleTracks={subtitleTracks}
                subtitleTrackKey={subtitleTrackKey}
                activeSubtitleLanguage={activeCaptionLanguage}
                onSelectSubtitleLanguage={selectCaptionLanguage}
                canManageSubtitles={canManageSubtitles}
                onUploadSubtitle={uploadSubtitle}
                onDeleteSubtitle={deleteSubtitle}
                isUploadingSubtitle={isUploadingSubtitle}
                subtitleAppearance={subtitleAppearance}
                onChangeSubtitleAppearance={setSubtitleAppearance}
                playbackSpeed={playbackSpeed}
                speedOptions={speedOptions}
                handleSpeedChange={handleSpeedChange}
                toggleFullscreen={toggleFullscreen}
                showComments={showComments}
                setShowComments={setShowComments}
                handleTimelinePointerDown={handleTimelinePointerDown}
                handleTimelinePointerMove={handleTimelinePointerMove}
                handleSeekToTimestamp={handleSeekToTimestamp}
                commentMarkers={commentMarkers}
              />
            </>
          )}
        </div>

        <CommentsPane
          uploading={!!upload}
          isImage={isImage}
          showComments={showComments}
          comments={comments}
          filteredComments={filteredComments}
          sortedComments={sortedComments}
          showResolved={showResolved}
          handleToggleShowResolved={handleToggleShowResolved}
          activeVersion={activeVersion}
          isGuest={isGuest}
          editorTarget={editorPluginTarget(mode, projectId, videoId, !!video?.canDownload)}
          isExportingCsv={isExportingCsv}
          isExportingPdf={isExportingPdf}
          isExportingNle={isExportingNle}
          handleExportComments={commentsActions.onExportComments}
          canResolveComments={canResolveComments}
          handleResolveComment={commentsActions.onResolveComment}
          handleSeekToTimestamp={handleSeekToTimestamp}
          currentUserId={currentUserId}
          projectOwnerId={video.project.ownerId}
          editingCommentId={editingCommentId}
          startEditingComment={startEditingComment}
          startEditingReply={startEditingReply}
          cancelEditingComment={cancelEditingComment}
          editText={editText}
          setEditText={setEditText}
          editTagId={editTagId}
          setEditTagId={setEditTagId}
          editImageUrls={editImageUrls}
          editImageFiles={editImageFiles}
          editImageInputRef={editImageInputRef}
          removeEditImageUrl={removeEditImageUrl}
          onStartEditAnnotation={commentsActions.onStartEditAnnotation}
          isSubmittingEdit={isSubmittingEdit}
          availableTags={availableTags}
          handleEditComment={commentsActions.onEditComment}
          handleDeleteComment={upload?.remove ?? commentsActions.onDeleteComment}
          playVoice={playVoice}
          downloadVoice={downloadVoice}
          downloadingVoiceIds={downloadingVoiceIds}
          canDownloadVoiceNotes={canDownloadAssets}
          playingVoiceId={playingVoiceId}
          voiceProgress={voiceProgress}
          voiceCurrentTime={voiceCurrentTime}
          voicePlaybackRate={voicePlaybackRate}
          toggleVoiceSpeed={toggleVoiceSpeed}
          formatTime={formatTime}
          onOpenCommentImage={openCommentImage}
          onOpenCommentAudio={openCommentAudio}
          attachmentCommentCounts={attachmentCommentCounts}
          replyingTo={replyingTo}
          setReplyingTo={setReplyingTo}
          replyText={replyText}
          setReplyText={setReplyText}
          replyRangeStart={replyRangeStart}
          replyRangeEnd={replyRangeEnd}
          toggleReplyRangeSelection={toggleReplyRangeSelection}
          clearReplyRangeSelection={clearReplyRangeSelection}
          handleReplyComment={commentsActions.onReplyComment}
          startReplyRecording={startReplyRecording}
          isReplyRecording={isReplyRecording}
          replyRecordingTime={replyRecordingTime}
          stopReplyRecording={stopReplyRecording}
          cancelReplyRecording={cancelReplyRecording}
          replyAudioBlob={replyAudioBlob}
          replyImageFiles={replyImageFiles}
          replyImageInputRef={replyImageInputRef}
          removeImageFile={removeImageFile}
          handleImageSelect={handleImageSelect}
          handlePaste={handlePaste}
          handleDrop={handleDrop}
          submitReplyWithMedia={commentsActions.onSubmitReplyWithMedia}
          isSubmittingReply={isSubmittingReply}
          isUploadingReplyAudio={isUploadingReplyAudio}
          isUploadingReplyImage={isUploadingReplyImage}
          assets={assets}
          onAssetMentionClick={handleAssetMentionClick}
          activePane={activeSidePane}
          setActivePane={setActiveSidePane}
          assetsPane={
            !upload && (
              <AssetsPane
                videoId={videoId}
                assets={assets}
                isLoadingAssets={isLoadingAssets}
                isCreatingAsset={isCreatingAsset}
                deletingAssetIds={deletingAssetIds}
                activeDownloadAssetId={activeDownloadAssetId}
                canUploadAssets={canUploadAssets}
                canDownloadAssets={canDownloadAssets}
                getGuestUploadToken={getGuestUploadToken}
                createAsset={createAsset}
                deleteAsset={deleteAsset}
                downloadAsset={downloadAsset}
                downloadAllAssets={downloadAllAssets}
                isDownloadingAll={isDownloadingAll}
                hasMoreAssets={hasMoreAssets}
                isLoadingMoreAssets={isLoadingMoreAssets}
                loadMoreAssets={loadMoreAssets}
                highlightedAssetId={highlightedAssetId}
                onHighlightedAssetHandled={() => setHighlightedAssetId(null)}
                assetToOpenId={assetToOpenId}
                onAssetOpenHandled={() => setAssetToOpenId(null)}
                directUploadProvider={directUploadProvider}
                attachmentCommentCounts={attachmentCommentCounts}
                onAttachmentCommentsChanged={() => void refreshAttachmentCommentCounts()}
                guestName={isGuest ? normalizedGuestName : null}
                driveImportProjectId={!isGuest && projectId ? projectId : null}
                onDriveAssetsImported={refreshAssetsAfterDriveImport}
              />
            )
          }
          composer={
            <CommentComposer
              uploading={!!upload}
              disabled={
                !!upload && (!isReady || upload.saving || comments.length >= MAX_UPLOAD_COMMENTS)
              }
              isImage={isImage}
              liveReviewActive={liveReview.isJoined}
              liveDrawingControls={
                liveReview.isJoined ? (
                  <div ref={setLiveDrawingControls} aria-label="Live drawing controls" />
                ) : null
              }
              isRecording={isRecording}
              recordingTime={recordingTime}
              stopRecording={stopRecording}
              cancelRecording={cancelRecording}
              audioBlob={audioBlob}
              imageFiles={imageFiles}
              imageInputRef={imageInputRef}
              removeImageFile={(index) => removeImageFile(index, 'comment')}
              commentText={commentText}
              setCommentText={setCommentText}
              commentRangeStart={commentRangeStart}
              commentRangeEnd={commentRangeEnd}
              toggleCommentRangeSelection={toggleCommentRangeSelection}
              clearCommentRangeSelection={clearCommentRangeSelection}
              playVoice={playVoice}
              playingVoiceId={playingVoiceId}
              voiceProgress={voiceProgress}
              voiceCurrentTime={voiceCurrentTime}
              formatTime={formatTime}
              toggleVoiceSpeed={toggleVoiceSpeed}
              voicePlaybackRate={voicePlaybackRate}
              submitCommentWithMedia={composerActions.onSubmitCommentWithMedia}
              isUploadingAudio={isUploadingAudio}
              isUploadingImage={isUploadingImage}
              annotationStrokes={annotationStrokes}
              isAnnotating={isAnnotating}
              setAnnotationStrokes={setAnnotationStrokes}
              setIsAnnotating={setIsAnnotating}
              handleAddComment={upload ? addUploadComment : composerActions.onAddComment}
              isSubmittingComment={isSubmittingComment}
              startRecording={startRecording}
              handlePaste={handlePaste}
              handleImageSelect={handleImageSelect}
              availableTags={availableTags}
              selectedTagId={selectedTagId}
              setSelectedTagId={setSelectedTagId}
              canManageTags={!!video.canManageTags}
              projectId={projectId}
              pauseVideoForAnnotation={composerActions.onPauseVideoForAnnotation}
              assets={assets}
            />
          }
        />
      </div>

      <MediaPreviewDialog
        open={!!attachmentPreview}
        onClose={() => setAttachmentPreview(null)}
        title={attachmentPreview?.title || 'Attachment preview'}
        kind={attachmentPreview?.kind || 'IMAGE'}
        src={attachmentPreview?.src}
        videoId={videoId}
        target={attachmentPreview?.target || null}
        guestName={isGuest ? normalizedGuestName : null}
        onCommentsChanged={() => void refreshAttachmentCommentCounts()}
        canDownload={canDownloadAssets}
        headerActions={
          attachmentPreview && canDownloadAssets ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                if (attachmentPreview.kind === 'AUDIO')
                  downloadVoice(attachmentPreview.target.id, attachmentPreview.src, 'voice-note');
                else void downloadAttachmentImage(attachmentPreview.src);
              }}
            >
              <Download className="mr-2 h-4 w-4" />
              Download
            </Button>
          ) : null
        }
      />

      {!isImage && (
        <CompareVersionsDialog
          open={showCompareDialog}
          onOpenChange={setShowCompareDialog}
          versions={video.versions}
          selectedCompareVersions={selectedCompareVersions}
          onToggleVersion={compareActions.onToggleVersion}
          onCompare={compareActions.onCompare}
        />
      )}

      {mode === 'dashboard' ? (
        <>
          <ApprovalRequestDialog
            open={showApprovalRequestDialog}
            onOpenChange={setShowApprovalRequestDialog}
            candidates={approvalCandidates}
            currentUserId={currentUserId}
            activePendingRequest={activePendingRequest}
            isLoadingCandidates={isLoadingApprovalCandidates}
            isSubmittingRequest={isSubmittingApprovalRequest}
            error={approvalError}
            onRefreshCandidates={fetchApprovalCandidates}
            onCreateRequest={createApprovalRequest}
          />
          <ApprovalRequestsPanel
            open={showApprovalsPanel}
            onOpenChange={setShowApprovalsPanel}
            requests={approvalRequests}
            currentUserId={currentUserId}
            canRequestApproval={canRequestApproval}
            onOpenApprovalRequest={handleOpenApprovalRequestDialog}
            isLoadingRequests={isLoadingApprovals}
            isSubmittingDecision={isSubmittingApprovalDecision}
            isCancelingRequest={isCancelingApprovalRequest}
            error={approvalError}
            onRefresh={fetchApprovalRequests}
            onSubmitDecision={submitApprovalDecision}
            onCancelRequest={cancelApprovalRequest}
          />
        </>
      ) : null}
    </div>
  );
}
