'use client';

import { memo, useRef, useState, type ReactNode, type RefObject } from 'react';
import {
  AlertCircle,
  Clock,
  Gauge,
  Maximize,
  MessageSquare,
  MessageSquareOff,
  Minimize,
  Pause,
  Play,
  Repeat,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
  Loader2,
  MoreHorizontal,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';
import {
  AnnotationCanvas,
  type AnnotationCanvasHandle,
  type AnnotationStroke,
} from '@/components/annotation-canvas';
import { SILENT_ABOVE_SPEED } from '@/components/video-page/hooks/video-player-utils';
import { SubtitleControls } from '@/components/video-page/subtitle-controls';
import { QualityHint, useQualityHint } from '@/components/video-page/quality-hint';
import { STACKED_MEDIA_HEIGHT } from '@/components/video-page/stacked-layout';
import { useStackedLayout } from '@/components/video-page/hooks/use-stacked-layout';
import {
  useCueFontSize,
  type SubtitleAppearance,
} from '@/components/video-page/hooks/subtitle-appearance';
import type {
  BunnyQualityOption,
  CommentMarker,
  Subtitle,
  SubtitleTrackOption,
} from '@/components/video-page/types';

const SHORT_SHOT_MAX_SECONDS = 20;

interface PlayerCoreProps {
  openLocalFile?: (file: File) => void;
  liveOverlay?: ReactNode;
  activeVersionId: string | null;
  activeProviderId: string | undefined;
  embedUrl: string;
  videoRef: RefObject<HTMLVideoElement | null>;
  iframeRef: RefObject<HTMLIFrameElement | null>;
  bunnyViewportRef: RefObject<HTMLDivElement | null>;
  timelineRef: RefObject<HTMLDivElement | null>;
  progressRef: RefObject<HTMLDivElement | null>;
  playheadRef: RefObject<HTMLDivElement | null>;
  scrubReadoutRef: RefObject<HTMLDivElement | null>;
  videoContainerRef: RefObject<HTMLDivElement | null>;
  showScrubReadout: boolean;
  isFullscreenMode: boolean;
  cursorIdle: boolean;
  isPlaying: boolean;
  isLoopEnabled: boolean;
  loopDisabled: boolean;
  handleLoopToggle: () => void;
  handlePlayPause: () => void;
  handleVideoMouseMove: () => void;
  handleVideoMouseLeave: () => void;
  isBunnyPortraitSource: boolean;
  bunnyPortraitFrameWidth: number;
  showBunnyProcessingOverlay: boolean;
  showBunnyErrorOverlay: boolean;
  showResumePrompt: boolean;
  savedProgress: number | null;
  formatTime: (value: number) => string;
  handleResumeFromSaved: () => void;
  handleDismissResume: () => void;
  isAnnotating: boolean;
  annotationCanvasRef: RefObject<AnnotationCanvasHandle | null>;
  setAnnotationStrokes: (strokes: AnnotationStroke[] | null) => void;
  setIsAnnotating: (value: boolean) => void;
  setViewingAnnotation: (strokes: AnnotationStroke[] | null) => void;
  viewingAnnotation: AnnotationStroke[] | null;
  isEditingAnnotation: boolean;
  editAnnotationCanvasRef: RefObject<AnnotationCanvasHandle | null>;
  editAnnotationInitialStrokes?: AnnotationStroke[];
  setEditAnnotationData: (value: string | null | undefined) => void;
  setIsEditingAnnotation: (value: boolean) => void;
  currentTime: number;
  duration: number;
  isFrameMode: boolean;
  frameStepLabel: string;
  handleSkip: (seconds: number) => void;
  handleFrameModeToggle: () => void;
  handleMuteToggle: () => void;
  isMuted: boolean;
  selectedQualityLabel: string;
  selectedQualityLevel: number;
  qualityOptions: BunnyQualityOption[];
  handleQualityChange: (level: number) => void;
  /** Uploaded tracks, rendered as <track> elements. Empty for a YouTube version. */
  subtitles: Subtitle[];
  /**
   * What the CC menu offers, which is the list above for our own player and YouTube's
   * own caption list for an embedded YouTube version.
   */
  subtitleTracks: SubtitleTrackOption[];
  /**
   * Changes when a track has to be re-fetched. It is part of each <track> key because
   * remounting the element is the only way to make the browser parse the file again.
   */
  subtitleTrackKey: string;
  activeSubtitleLanguage: string | null;
  onSelectSubtitleLanguage: (language: string | null) => void;
  canManageSubtitles: boolean;
  onUploadSubtitle: (file: File, language: string, label: string) => Promise<string | null>;
  onDeleteSubtitle: (subtitleId: string) => Promise<string | null>;
  isUploadingSubtitle: boolean;
  subtitleAppearance: SubtitleAppearance;
  onChangeSubtitleAppearance: (next: Partial<SubtitleAppearance>) => void;
  playbackSpeed: number;
  speedOptions: number[];
  handleSpeedChange: (speed: number) => void;
  toggleFullscreen: () => void;
  showComments: boolean;
  setShowComments: (value: boolean) => void;
  handleTimelinePointerDown: (e: React.PointerEvent<HTMLDivElement>) => void;
  handleTimelinePointerMove: (e: React.PointerEvent<HTMLDivElement>) => void;
  handleSeekToTimestamp: (
    timestamp: number,
    annotation?: string | null,
    options?: { pauseAfterSeek?: boolean; timestampEnd?: number | null; commentId?: string }
  ) => void;
  commentMarkers: CommentMarker[];
}

export const PlayerCore = memo(function PlayerCore({
  openLocalFile,
  activeVersionId,
  activeProviderId,
  embedUrl,
  videoRef,
  iframeRef,
  bunnyViewportRef,
  timelineRef,
  progressRef,
  playheadRef,
  scrubReadoutRef,
  videoContainerRef,
  showScrubReadout,
  isFullscreenMode,
  cursorIdle,
  isPlaying,
  isLoopEnabled,
  loopDisabled,
  handleLoopToggle,
  handlePlayPause,
  handleVideoMouseMove,
  handleVideoMouseLeave,
  isBunnyPortraitSource,
  bunnyPortraitFrameWidth,
  showBunnyProcessingOverlay,
  showBunnyErrorOverlay,
  showResumePrompt,
  savedProgress,
  formatTime,
  handleResumeFromSaved,
  handleDismissResume,
  isAnnotating,
  annotationCanvasRef,
  setAnnotationStrokes,
  setIsAnnotating,
  setViewingAnnotation,
  viewingAnnotation,
  isEditingAnnotation,
  editAnnotationCanvasRef,
  editAnnotationInitialStrokes,
  setEditAnnotationData,
  setIsEditingAnnotation,
  currentTime,
  duration,
  isFrameMode,
  frameStepLabel,
  handleSkip,
  handleFrameModeToggle,
  handleMuteToggle,
  isMuted,
  selectedQualityLabel,
  selectedQualityLevel,
  qualityOptions,
  handleQualityChange,
  subtitles,
  subtitleTracks,
  subtitleTrackKey,
  activeSubtitleLanguage,
  onSelectSubtitleLanguage,
  canManageSubtitles,
  onUploadSubtitle,
  onDeleteSubtitle,
  isUploadingSubtitle,
  subtitleAppearance,
  onChangeSubtitleAppearance,
  playbackSpeed,
  speedOptions,
  handleSpeedChange,
  toggleFullscreen,
  showComments,
  setShowComments,
  handleTimelinePointerDown,
  handleTimelinePointerMove,
  handleSeekToTimestamp,
  commentMarkers,
  liveOverlay,
}: PlayerCoreProps) {
  const filePicker = useRef<HTMLInputElement>(null);
  const isShortShot =
    Number.isFinite(duration) && duration > 0 && duration <= SHORT_SHOT_MAX_SECONDS;
  const qualityHint = useQualityHint(activeProviderId === 'bunny');
  // Measured here rather than in the page because this component is what mounts the
  // <video>: the page can hold a version id while it still shows the guest name gate,
  // and an effect there would find no element and never run again.
  const subtitleFontSize = useCueFontSize(videoRef, activeVersionId, subtitleAppearance.size);
  // On a phone the drawing toolbar moves under the player instead of covering it.
  const isStackedLayout = useStackedLayout();
  const [annotationToolbarSlot, setAnnotationToolbarSlot] = useState<HTMLDivElement | null>(null);
  const inlineAnnotationToolbar = isStackedLayout && !isFullscreenMode;
  const annotationToolbarProps = inlineAnnotationToolbar
    ? { toolbarContainer: annotationToolbarSlot, toolbarPlacement: 'inline' as const }
    : {};
  return (
    <>
      {openLocalFile && (
        <input
          key={activeVersionId}
          hidden
          type="file"
          ref={filePicker}
          accept="video/*,.mov,.mkv"
          aria-label="Local original"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (file) openLocalFile(file);
          }}
        />
      )}
      <div
        ref={videoContainerRef}
        className={cn(
          'bg-black flex items-center justify-center relative cursor-pointer group',
          isFullscreenMode
            ? 'absolute inset-0'
            : showComments
              ? STACKED_MEDIA_HEIGHT
              : 'flex-1 min-h-0',
          cursorIdle && isPlaying && 'cursor-none'
        )}
        onClick={handlePlayPause}
        onMouseMove={handleVideoMouseMove}
        onMouseLeave={handleVideoMouseLeave}
      >
        <div className={cn('relative w-full h-full', isFullscreenMode && 'absolute inset-0')}>
          {activeProviderId === 'bunny' ||
          activeProviderId === 'r2' ||
          activeProviderId === 'local' ? (
            <div
              ref={bunnyViewportRef}
              className="absolute inset-0 flex items-center justify-center bg-black"
            >
              <div
                className={cn(
                  'relative flex items-center justify-center bg-black',
                  isBunnyPortraitSource ? 'h-full overflow-hidden' : 'w-full h-full'
                )}
                style={
                  isBunnyPortraitSource && bunnyPortraitFrameWidth > 0
                    ? { width: `${bunnyPortraitFrameWidth}px` }
                    : undefined
                }
              >
                <video
                  aria-label={activeProviderId === 'local' ? 'Local preview' : undefined}
                  key={activeVersionId}
                  ref={videoRef}
                  className="w-full h-full object-contain border-0 bg-black"
                  style={{
                    width: '100%',
                    height: '100%',
                    objectFit: 'contain',
                    objectPosition: 'center',
                    backgroundColor: 'black',
                    ...(subtitleFontSize !== null && {
                      '--subtitle-font-size': `${subtitleFontSize}px`,
                    }),
                  }}
                  preload="metadata"
                  playsInline
                  loop={isLoopEnabled}
                  // Read by the ::cue rules in globals.css.
                  data-subtitle-scaled={subtitleFontSize !== null ? '' : undefined}
                  data-subtitle-background={subtitleAppearance.background}
                >
                  {subtitles.map((subtitle) => (
                    <track
                      key={`${subtitle.id}:${subtitleTrackKey}`}
                      kind="subtitles"
                      src={subtitle.url}
                      srcLang={subtitle.language}
                      label={subtitle.label}
                    />
                  ))}
                </video>
              </div>
            </div>
          ) : (
            <iframe
              key={activeVersionId}
              ref={iframeRef}
              src={embedUrl}
              width="100%"
              height="100%"
              className="absolute inset-0 w-full h-full border-0"
              referrerPolicy="origin-when-cross-origin"
              allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
              allowFullScreen
            />
          )}

          {!isAnnotating &&
            !isEditingAnnotation &&
            !viewingAnnotation &&
            (!isPlaying || !isShortShot) && (
              <div
                className={cn(
                  'absolute inset-0 flex items-center justify-center bg-black/20 transition-opacity duration-300',
                  (showBunnyProcessingOverlay || showBunnyErrorOverlay) &&
                    'opacity-0 pointer-events-none',
                  isPlaying
                    ? cursorIdle
                      ? 'opacity-0'
                      : 'opacity-0 group-hover:opacity-100'
                    : 'opacity-100'
                )}
              >
                <div className="w-16 h-16 rounded-full bg-black/60 flex items-center justify-center relative z-10">
                  {isPlaying ? (
                    <Pause className="h-8 w-8 text-white relative right-[-1px]" />
                  ) : (
                    <Play className="h-8 w-8 text-white relative left-[2px]" />
                  )}
                </div>
              </div>
            )}

          {showBunnyProcessingOverlay && (
            <div className="absolute inset-0 z-20 flex items-center justify-center bg-black/65">
              <div className="max-w-sm rounded-md border bg-background/95 px-4 py-3 text-center shadow-lg">
                <div className="mb-2 flex items-center justify-center gap-2 text-sm font-medium">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Video Is Processing
                </div>
                <p className="text-xs text-muted-foreground">
                  This video is still processing. We&apos;ll keep retrying every few seconds.
                </p>
              </div>
            </div>
          )}

          {liveOverlay}
          {showBunnyErrorOverlay && (
            <div className="absolute inset-0 z-20 flex items-center justify-center bg-black/65">
              <div className="max-w-sm rounded-md border bg-background/95 px-4 py-3 text-center shadow-lg">
                <div className="mb-2 flex items-center justify-center gap-2 text-sm font-medium">
                  <AlertCircle className="h-4 w-4 text-destructive" />
                  Unable To Load Video
                </div>
                <p className="text-xs text-muted-foreground">
                  {activeProviderId === 'local'
                    ? 'This browser can’t play the local file.'
                    : activeProviderId === 'r2'
                      ? 'This video file could not be loaded. Try refreshing the page or re-uploading the version.'
                      : 'The Bunny stream is unavailable right now. Please refresh this page in a moment.'}
                </p>
              </div>
            </div>
          )}

          {showResumePrompt && savedProgress !== null && (
            <div className="absolute inset-0 flex items-center justify-center bg-black/40 z-10">
              <div className="bg-background/95 backdrop-blur-sm rounded-lg p-4 shadow-lg max-w-sm mx-4">
                <div className="flex items-center gap-3 mb-3">
                  <div className="w-10 h-10 rounded-full bg-primary/10 flex items-center justify-center">
                    <Clock className="h-5 w-5 text-primary" />
                  </div>
                  <div>
                    <p className="font-medium text-sm">Continue watching?</p>
                    <p className="text-xs text-muted-foreground">
                      Resume from {formatTime(savedProgress)}
                    </p>
                  </div>
                </div>
                <div className="flex gap-2">
                  <Button
                    size="sm"
                    variant="default"
                    onClick={handleResumeFromSaved}
                    className="flex-1"
                  >
                    <Play className="h-4 w-4 mr-1" />
                    Resume
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={handleDismissResume}
                    className="flex-1"
                  >
                    Start over
                  </Button>
                </div>
              </div>
            </div>
          )}

          {isAnnotating && (
            <AnnotationCanvas
              ref={annotationCanvasRef}
              {...annotationToolbarProps}
              mode="draw"
              onConfirm={(strokes) => {
                setAnnotationStrokes(strokes);
                setIsAnnotating(false);
              }}
              onCancel={() => {
                setIsAnnotating(false);
                setAnnotationStrokes(null);
              }}
            />
          )}

          {viewingAnnotation && !isAnnotating && !isEditingAnnotation && (
            <AnnotationCanvas
              mode="view"
              strokes={viewingAnnotation}
              onDismiss={() => setViewingAnnotation(null)}
            />
          )}

          {isEditingAnnotation && (
            <AnnotationCanvas
              ref={editAnnotationCanvasRef}
              {...annotationToolbarProps}
              mode="draw"
              strokes={editAnnotationInitialStrokes}
              onConfirm={(strokes) => {
                setEditAnnotationData(JSON.stringify(strokes));
                setIsEditingAnnotation(false);
              }}
              onCancel={() => {
                setIsEditingAnnotation(false);
              }}
            />
          )}
        </div>
      </div>

      {inlineAnnotationToolbar && <div ref={setAnnotationToolbarSlot} className="shrink-0" />}

      <div
        className={cn(
          'shrink-0 px-4 py-2 bg-background border-t',
          isFullscreenMode
            ? 'absolute bottom-0 left-0 right-0 z-50 transition-opacity duration-300'
            : '',
          isFullscreenMode && cursorIdle && isPlaying && 'opacity-0 pointer-events-none'
        )}
      >
        <div className="flex flex-wrap items-center gap-1 mb-2 sm:flex-nowrap">
          <Button variant="ghost" size="icon" className="h-8 w-8" onClick={handlePlayPause}>
            {isPlaying ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4 ml-0.5" />}
          </Button>

          <Button
            variant="ghost"
            size="icon"
            className="h-8 w-8"
            onClick={() => handleSkip(-10)}
            title={isFrameMode ? `Back ${frameStepLabel}` : 'Back 10s'}
          >
            <SkipBack className="h-4 w-4" />
          </Button>

          <Button
            variant="ghost"
            size="icon"
            className="h-8 w-8"
            onClick={() => handleSkip(10)}
            title={isFrameMode ? `Forward ${frameStepLabel}` : 'Forward 10s'}
          >
            <SkipForward className="h-4 w-4" />
          </Button>

          <Button variant="ghost" size="icon" className="h-8 w-8" onClick={handleMuteToggle}>
            {isMuted ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
          </Button>

          <Button
            variant={isLoopEnabled ? 'secondary' : 'ghost'}
            size="icon"
            className="h-8 w-8"
            onClick={handleLoopToggle}
            disabled={loopDisabled}
            aria-label="Loop playback"
            aria-pressed={isLoopEnabled}
            title={
              loopDisabled
                ? 'Loop is unavailable during Live Review'
                : isLoopEnabled
                  ? 'Disable loop (R)'
                  : 'Enable loop (R)'
            }
          >
            <Repeat className="h-4 w-4" />
          </Button>

          <span className="ml-1 whitespace-nowrap text-xs text-muted-foreground tabular-nums">
            {formatTime(currentTime)} / {formatTime(duration)}
          </span>

          <div className="ml-auto flex min-w-0 items-center justify-end">
            <Button
              variant={isFrameMode ? 'default' : 'ghost'}
              size="sm"
              className="hidden h-8 gap-1 text-xs sm:inline-flex"
              onClick={handleFrameModeToggle}
              title="Toggle frame step mode"
            >
              Frame {frameStepLabel}
            </Button>

            {activeProviderId === 'bunny' && (
              <DropdownMenu
                onOpenChange={(open) => {
                  if (open && qualityHint.visible) qualityHint.dismiss();
                }}
              >
                <div className="relative hidden sm:block">
                  {qualityHint.visible && <QualityHint onDismiss={qualityHint.dismiss} />}
                  <DropdownMenuTrigger asChild>
                    <Button variant="ghost" size="sm" className="h-8 gap-1 text-xs">
                      Quality {selectedQualityLabel}
                    </Button>
                  </DropdownMenuTrigger>
                </div>
                <DropdownMenuContent align="end" className="min-w-[120px]">
                  <DropdownMenuItem
                    onClick={() => handleQualityChange(-1)}
                    className={cn(selectedQualityLevel === -1 && 'font-bold text-primary')}
                  >
                    Auto
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={() => handleQualityChange(-2)}
                    className={cn(selectedQualityLevel === -2 && 'font-bold text-primary')}
                  >
                    Original
                  </DropdownMenuItem>
                  {openLocalFile && (
                    <DropdownMenuItem onSelect={() => filePicker.current?.click()}>
                      Open local file
                    </DropdownMenuItem>
                  )}
                  {qualityOptions.length > 0 && <DropdownMenuSeparator />}
                  {qualityOptions.map((option) => (
                    <DropdownMenuItem
                      key={option.level}
                      onClick={() => handleQualityChange(option.level)}
                      className={cn(
                        option.level === selectedQualityLevel && 'font-bold text-primary'
                      )}
                    >
                      {option.label}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            )}

            {activeProviderId && activeProviderId !== 'local' && activeProviderId !== 'direct' && (
              <SubtitleControls
                subtitles={subtitleTracks}
                activeSubtitleLanguage={activeSubtitleLanguage}
                onSelectSubtitleLanguage={onSelectSubtitleLanguage}
                canManageSubtitles={canManageSubtitles}
                onUploadSubtitle={onUploadSubtitle}
                onDeleteSubtitle={onDeleteSubtitle}
                isUploadingSubtitle={isUploadingSubtitle}
                appearance={subtitleAppearance}
                onChangeAppearance={onChangeSubtitleAppearance}
                supportsBackground={activeProviderId !== 'youtube'}
              />
            )}

            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="sm"
                  className="hidden h-8 gap-1 text-xs sm:inline-flex"
                >
                  <Gauge className="h-3.5 w-3.5" />
                  {playbackSpeed === 1 ? '1x' : `${playbackSpeed}x`}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-[80px]">
                {speedOptions.map((speed) => (
                  <DropdownMenuItem
                    key={speed}
                    onClick={() => handleSpeedChange(speed)}
                    className={cn(
                      'flex items-center justify-between gap-2',
                      speed === playbackSpeed && 'font-bold text-primary'
                    )}
                  >
                    {speed}x
                    {speed > SILENT_ABOVE_SPEED && (
                      <span className="text-[10px] font-normal text-muted-foreground">
                        no audio
                      </span>
                    )}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>

            {/* On a phone the row has room for playback, subtitles and fullscreen
                only; frame stepping, quality and speed move into this menu. */}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant={isFrameMode ? 'default' : 'ghost'}
                  size="icon"
                  className="h-8 w-8 sm:hidden"
                  aria-label="More playback options"
                >
                  <MoreHorizontal className="h-4 w-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-[180px]">
                <DropdownMenuItem
                  onClick={handleFrameModeToggle}
                  className={cn(isFrameMode && 'font-bold text-primary')}
                >
                  Frame step {frameStepLabel}
                  {isFrameMode && <span className="ml-auto">On</span>}
                </DropdownMenuItem>
                {activeProviderId === 'bunny' && (
                  <DropdownMenuSub>
                    <DropdownMenuSubTrigger>Quality {selectedQualityLabel}</DropdownMenuSubTrigger>
                    <DropdownMenuSubContent>
                      <DropdownMenuItem
                        onClick={() => handleQualityChange(-1)}
                        className={cn(selectedQualityLevel === -1 && 'font-bold text-primary')}
                      >
                        Auto
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        onClick={() => handleQualityChange(-2)}
                        className={cn(selectedQualityLevel === -2 && 'font-bold text-primary')}
                      >
                        Original
                      </DropdownMenuItem>
                      {openLocalFile && (
                        <DropdownMenuItem onSelect={() => filePicker.current?.click()}>
                          Open local file
                        </DropdownMenuItem>
                      )}
                      {qualityOptions.map((option) => (
                        <DropdownMenuItem
                          key={option.level}
                          onClick={() => handleQualityChange(option.level)}
                          className={cn(
                            option.level === selectedQualityLevel && 'font-bold text-primary'
                          )}
                        >
                          {option.label}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuSubContent>
                  </DropdownMenuSub>
                )}
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger>
                    Speed {playbackSpeed === 1 ? '1x' : `${playbackSpeed}x`}
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent>
                    {speedOptions.map((speed) => (
                      <DropdownMenuItem
                        key={speed}
                        onClick={() => handleSpeedChange(speed)}
                        className={cn(speed === playbackSpeed && 'font-bold text-primary')}
                      >
                        {speed}x
                        {speed > SILENT_ABOVE_SPEED && (
                          <span className="ml-auto text-[10px] font-normal text-muted-foreground">
                            no audio
                          </span>
                        )}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              </DropdownMenuContent>
            </DropdownMenu>

            <Button
              variant="ghost"
              size="icon"
              className="h-8 w-8"
              onClick={toggleFullscreen}
              title={isFullscreenMode ? 'Exit fullscreen (F)' : 'Fullscreen (F)'}
            >
              {isFullscreenMode ? (
                <Minimize className="h-4 w-4" />
              ) : (
                <Maximize className="h-4 w-4" />
              )}
            </Button>

            {isFullscreenMode ? (
              <Button
                variant="ghost"
                size="icon"
                className="h-8 w-8"
                onClick={() => setShowComments(!showComments)}
                title={showComments ? 'Hide comments' : 'Show comments'}
              >
                {showComments ? (
                  <MessageSquareOff className="h-4 w-4" />
                ) : (
                  <MessageSquare className="h-4 w-4" />
                )}
              </Button>
            ) : null}
          </div>
        </div>

        <div
          ref={timelineRef}
          className="relative h-8 bg-muted rounded cursor-pointer select-none touch-none"
          onPointerDown={handleTimelinePointerDown}
          onPointerMove={handleTimelinePointerMove}
        >
          {/* Position (width/left) is driven directly on the DOM via a rAF loop
              in use-video-player for smooth scrubbing/playback; see progressRef
              and playheadRef. Do not bind it to React state here. */}
          <div
            ref={progressRef}
            className="absolute left-0 top-0 h-full w-0 bg-primary/30 rounded pointer-events-none"
          />

          <div
            ref={playheadRef}
            className="absolute top-0 left-0 h-full w-1 bg-primary rounded pointer-events-none will-change-[left]"
          />

          {/* Timecode + frame counter, shown while scrubbing and flashed on
              keyboard/button seeks. Kept mounted (only faded) so it already
              holds the right text the instant it appears; its position and
              content come from the same rAF loop that drives the playhead. */}
          <div
            ref={scrubReadoutRef}
            aria-hidden={!showScrubReadout}
            className={cn(
              'absolute bottom-full left-0 z-20 mb-2 -translate-x-1/2 whitespace-nowrap rounded-md border bg-popover px-2 py-1 text-xs font-medium tabular-nums text-popover-foreground shadow-md pointer-events-none will-change-[left] transition-opacity duration-150',
              showScrubReadout ? 'opacity-100' : 'opacity-0'
            )}
          />

          {commentMarkers.map((comment) => {
            const startPercent = duration > 0 ? (comment.timestamp / duration) * 100 : 0;
            const hasRange =
              comment.timestampEnd !== null && Number.isFinite(comment.timestampEnd)
                ? comment.timestampEnd > comment.timestamp
                : false;
            const endPercent =
              hasRange && comment.timestampEnd !== null
                ? (comment.timestampEnd / duration) * 100
                : 0;

            if (hasRange && comment.timestampEnd !== null) {
              return (
                <button
                  key={comment.id}
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    handleSeekToTimestamp(comment.timestamp, comment.annotationData, {
                      commentId: comment.id,
                      pauseAfterSeek: true,
                      timestampEnd: comment.timestampEnd,
                    });
                  }}
                  className="absolute top-1/2 z-10 h-4 -translate-y-1/2 transition-opacity hover:opacity-100"
                  style={{
                    left: `calc(${startPercent}% - 6px)`,
                    width: `calc(${Math.max(endPercent - startPercent, 0)}% + 12px)`,
                  }}
                  title={`${formatTime(comment.timestamp)} - ${formatTime(comment.timestampEnd)}${comment.preview}`}
                >
                  <span
                    className="absolute left-[6px] right-[6px] top-1/2 h-1 -translate-y-1/2 rounded-full opacity-70"
                    style={{ backgroundColor: comment.color }}
                  />
                  <span
                    className="absolute left-0 top-1/2 h-3 w-3 -translate-y-1/2 rounded-full border border-background/80"
                    style={{ backgroundColor: comment.color }}
                  />
                  <span
                    className="absolute right-0 top-1/2 h-3 w-3 -translate-y-1/2 rounded-full border border-background/80"
                    style={{ backgroundColor: comment.color }}
                  />
                </button>
              );
            }

            return (
              <button
                key={comment.id}
                onPointerDown={(event) => event.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  handleSeekToTimestamp(comment.timestamp, comment.annotationData, {
                    commentId: comment.id,
                    pauseAfterSeek: comment.timestampEnd !== null,
                    timestampEnd: comment.timestampEnd,
                  });
                }}
                className="absolute top-1/2 z-10 h-3 w-3 -translate-y-1/2 rounded-full transition-transform hover:scale-150"
                style={{
                  left: `calc(${startPercent}% - 6px)`,
                  backgroundColor: comment.color,
                }}
                title={`${formatTime(comment.timestamp)}${comment.preview}`}
              />
            );
          })}
        </div>
      </div>
    </>
  );
});
