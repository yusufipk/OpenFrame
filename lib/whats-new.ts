/**
 * Entries for the "What's new" panel in the app header, newest first.
 *
 * Each entry tells a user what they can do now, in plain words. Leave out internal fixes,
 * security patches, limits and quotas, and anything a user would not notice. The copy
 * describes the hosted service with every feature enabled: a self-hosted instance without
 * the live review service will not have live review.
 */

export interface WhatsNewEntry {
  /** Release date as `YYYY-MM-DD`. */
  date: string;
  title: string;
  description: string;
}

export const WHATS_NEW_ENTRIES: readonly WhatsNewEntry[] = [
  {
    date: '2026-12-17',
    title: 'Forward a review from your address bar',
    description:
      'When you open a review link without a password, you can copy the address straight from your browser and send it to another reviewer.',
  },
  {
    date: '2026-12-15',
    title: 'Choose a thumbnail for your review link',
    description:
      'Review links use the video thumbnail when available. Upload your own image in Share for Review, or add a password to hide the preview.',
  },
  {
    date: '2026-12-15',
    title: 'Change your password',
    description:
      'If you sign in with a password, you can now change it in Settings. You’ll need to sign in again on all devices.',
  },
  {
    date: '2026-12-15',
    title: 'Review while you upload',
    description:
      'Draw on frames, mark ranges, attach images and record voice notes while a video uploads. Keep watching your local file until streaming is ready.',
  },
  {
    date: '2026-10-29',
    title: 'Send your timeline markers back as comments',
    description:
      'The Premiere Pro panel and the DaVinci Resolve script can now send the markers you placed on your timeline to a version as comments. Download the plugin again from the comments menu and create a new token in the same window.',
  },
  {
    date: '2026-10-28',
    title: 'Share a whole folder with one link',
    description:
      'Open a folder’s Share dialog and turn on "Anyone with the link" to send the folder to people without inviting them by email. They can watch and comment on everything in it without an account.',
  },
  {
    date: '2026-10-28',
    title: 'Subtitles that are easier to follow',
    description:
      'Long subtitle lines now break into short, even lines instead of running across the whole picture, and subtitles start at the small size. Pick another size from the subtitles menu.',
  },
  {
    date: '2026-10-14',
    title: 'Drop a new cut onto a file to make it a new version',
    description:
      'Drag the file from your computer onto its card, or onto the player while you watch, and it uploads as the newest version. The card menu takes a local file too, and a cut already in the project can be dragged onto the original.',
  },
  {
    date: '2026-10-07',
    title: 'Simpler folder and video access',
    description:
      'Tick "Only invited people" when sharing a folder or video to keep it to the people you invite. Leave it off and it follows its folder or project.',
  },
  {
    date: '2026-10-06',
    title: 'Loop short shots without dimming the picture',
    description:
      'Use the loop button or press R to repeat a video. This browser remembers the choice for each video across its versions. Shots up to 20 seconds stay clear while playing, even with the pointer over the picture. Looping is unavailable during Live Review.',
  },
  {
    date: '2026-10-06',
    title: 'Invite several people and keep their links',
    description:
      'Invite people to folders and videos by email, or paste several addresses at once in any invitation form. Every pending invitation has its own copyable link and resend button. Resending extends the invitation without replacing a working link.',
  },
  {
    date: '2026-10-04',
    title: 'Comments straight onto your Premiere or Resolve timeline',
    description:
      "Install the OpenFrame panel for Premiere Pro or the script for DaVinci Resolve from the comments menu, and a video's comments land on the timeline you are editing as colored markers, with the replies in each note. Run it again after the next round of feedback and it swaps in the new markers, leaving your own alone.",
  },
  {
    date: '2026-10-03',
    title: 'Import from Google Drive',
    description:
      'Add videos and images to a project, a new version to a video, or attachments to its Assets tab straight from Google Drive, without downloading them first. Pick several files at once and browse your folders and shared drives.',
  },
  {
    date: '2026-10-02',
    title: 'Comments as markers in Resolve and Premiere',
    description:
      'Download comments as a DaVinci Resolve EDL or an Adobe Premiere XML and import them as timeline markers, with replies listed under each comment. The PDF and CSV downloads are cleaner too, and keep Turkish and other accented letters intact.',
  },
  {
    date: '2026-10-01',
    title: 'Sharper playback from the first frame',
    description:
      'Videos now start at the best available quality instead of working their way up, and short clips play from the original file you uploaded. Pick a quality once and the player remembers it.',
  },
  {
    date: '2026-09-30',
    title: 'API tokens for scripts and AI agents',
    description:
      'Create an API token in Settings, choose what it may do, and a render script or an AI agent like Claude Code can upload versions, work through comments, request approvals and more for you, no browser needed.',
  },
  {
    date: '2026-09-30',
    title: 'Review on your phone',
    description:
      'On a phone the comments now sit right under the video, so you can watch and read feedback on one screen without opening a panel. You can also drag the timeline with your finger.',
  },
  {
    date: '2026-09-30',
    title: 'Download all assets',
    description:
      'The Assets tab of a video has a Download all button that saves every image, video and voice note attached to it in one go.',
  },
  {
    date: '2026-09-30',
    title: 'Subtitle size and background',
    description:
      'Make subtitles smaller or larger and pick a translucent, solid or no background from the CC menu; your choice is kept for every video. Press C to turn subtitles on or off.',
  },
  {
    date: '2026-09-30',
    title: 'Brand a project for your client',
    description:
      "Give a project your client's color, a banner and a logo in its settings. Everyone who opens the project or one of its videos sees it in their brand.",
  },
  {
    date: '2026-09-29',
    title: 'Shapes in drawings',
    description:
      'When you draw on a comment, the toolbar now has a rectangle, an ellipse, a straight line and an arrow next to the pen. Drag across the frame to mark exactly the part you mean.',
  },
  {
    date: '2026-09-29',
    title: 'Delete projects without typing the name',
    description:
      'If you create and delete a lot of projects, you can now skip typing the project name before each delete: turn it off in Settings. You still confirm each delete with a click, and typing the name stays required until you turn it off.',
  },
  {
    date: '2026-09-28',
    title: 'Share from the toolbar',
    description:
      'On desktop, Share now sits in the toolbar above the player, so sharing a video or image takes one click. Compare moved into the ⋮ menu.',
  },
  {
    date: '2026-09-26',
    title: 'Live review',
    description:
      'Watch a video together in real time. One person controls playback while everyone follows along, and you can draw on a paused frame together and save your drawing as a comment.',
  },
  {
    date: '2026-09-26',
    title: 'Review still images',
    description:
      'Upload PNG, JPEG or WebP images straight into a project and review them like videos, with comments, drawings, zoom, versions and share links. Images and voice notes attached to comments also open in a preview with their own discussion.',
  },
  {
    date: '2026-09-25',
    title: 'Shorter share links',
    description:
      'New public share links are much shorter and easier to paste into a message. Links you already sent keep working.',
  },
  {
    date: '2026-09-15',
    title: 'Nested folders and folder access',
    description:
      'Organize a project into folders inside folders, and share a single folder or video without giving someone the whole project. Video access settings now live in the Share dialog.',
  },
  {
    date: '2026-09-15',
    title: 'Folder counts and name sorting',
    description:
      'Folder cards show how many videos they hold, and you can sort folders and videos by name, A to Z or Z to A.',
  },
  {
    date: '2026-09-08',
    title: 'Download voice notes',
    description:
      'Voice comments now have a download button and save as WAV files that open in any editing app.',
  },
  {
    date: '2026-08-22',
    title: 'Subtitles',
    description:
      'Upload SRT or WebVTT subtitles for each version of a video, and turn them on from the captions button in the player. YouTube videos show their own captions from the same button.',
  },
  {
    date: '2026-08-20',
    title: 'Several images in one comment',
    description:
      'Attach up to five screenshots to a comment or reply by pasting, dropping or picking them. You can also add or remove images when you edit a comment.',
  },
  {
    date: '2026-08-20',
    title: 'Faster playback',
    description:
      'Uploaded videos now play at up to 16x, with more speeds between 2x and 16x. YouTube videos still go up to 2x.',
  },
];

/** Most recent entry date, or null when there are no entries. */
export function getLatestWhatsNewDate(entries: readonly WhatsNewEntry[]): string | null {
  let latest: string | null = null;
  for (const entry of entries) {
    if (latest === null || entry.date > latest) latest = entry.date;
  }
  return latest;
}

/**
 * Whether the panel holds something the viewer has not opened yet. `lastSeen` is the latest
 * entry date recorded the last time they opened it; anything that is not a `YYYY-MM-DD`
 * date counts as never opened.
 */
export function hasUnseenWhatsNew(lastSeen: string | null, latest: string | null): boolean {
  if (latest === null) return false;
  if (lastSeen === null || !/^\d{4}-\d{2}-\d{2}$/.test(lastSeen)) return true;
  return latest > lastSeen;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * Formats a `YYYY-MM-DD` date as "Sep 28, 2026". It reads the string directly instead of
 * going through `Date`, so the viewer's time zone can never move it to the day before.
 */
export function formatWhatsNewDate(date: string): string {
  const [year, month, day] = date.split('-').map(Number);
  return `${MONTHS[month - 1]} ${day}, ${year}`;
}
