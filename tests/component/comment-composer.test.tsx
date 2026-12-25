import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { CommentComposer } from '@/components/video-page/comment-composer';

it('shows the platform submit shortcut unless the comment is waiting for an upload', () => {
  const platform = vi.spyOn(navigator, 'platform', 'get');
  const props = {
    isRecording: false,
    recordingTime: 0,
    stopRecording: vi.fn(),
    cancelRecording: vi.fn(),
    audioBlob: null,
    imageFiles: [],
    imageInputRef: { current: null },
    removeImageFile: vi.fn(),
    commentText: '',
    setCommentText: vi.fn(),
    commentRangeStart: null,
    commentRangeEnd: null,
    toggleCommentRangeSelection: vi.fn(),
    clearCommentRangeSelection: vi.fn(),
    playVoice: vi.fn(),
    playingVoiceId: null,
    voiceProgress: 0,
    voiceCurrentTime: 0,
    formatTime: () => '0:00',
    toggleVoiceSpeed: vi.fn(),
    voicePlaybackRate: 1,
    submitCommentWithMedia: vi.fn(),
    isUploadingAudio: false,
    isUploadingImage: false,
    annotationStrokes: null,
    isAnnotating: false,
    setAnnotationStrokes: vi.fn(),
    setIsAnnotating: vi.fn(),
    handleAddComment: vi.fn(),
    isSubmittingComment: false,
    startRecording: vi.fn(),
    handlePaste: vi.fn(),
    handleImageSelect: vi.fn(),
    availableTags: [],
    selectedTagId: null,
    setSelectedTagId: vi.fn(),
    canManageTags: false,
    pauseVideoForAnnotation: vi.fn(),
    assets: [],
  };
  try {
    for (const [os, modifier] of [
      ['Linux x86_64', 'Ctrl'],
      ['Win32', 'Ctrl'],
      ['MacIntel', 'Cmd'],
    ]) {
      platform.mockReturnValue(os);
      const view = render(<CommentComposer {...props} />);
      expect(screen.getByText(modifier + '+Enter to submit')).toBeInTheDocument();
      view.unmount();
    }
    render(<CommentComposer {...props} uploading />);
    expect(screen.getByText('Posted when the upload finishes.')).toBeInTheDocument();
    expect(screen.queryByText(/Enter to submit/)).not.toBeInTheDocument();
  } finally {
    platform.mockRestore();
  }
});
