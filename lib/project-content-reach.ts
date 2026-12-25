import type { Prisma } from '@prisma/client';
import { MAX_FOLDER_DEPTH, type ContentMode, type ContentRole } from '@/lib/content-access';

interface FolderRow {
  id: string;
  parentId: string | null;
  accessMode: ContentMode;
  /** The viewer's own membership of the folder, nobody else's. */
  members: Array<{ role: ContentRole }>;
}

export interface ProjectContentReach {
  /** Folders the viewer's listing shows. */
  listed: Set<string>;
  editable: Set<string>;
  /** Selects the videos of this project the viewer's listing shows. */
  videoWhere: Prisma.VideoWhereInput;
}

/**
 * What a viewer reaches inside one project, worked out from its folder rows.
 *
 * This is the rule of `visibleFolderWhere`, `listedFolderWhere` and their video twins for a
 * page that lists a single project. Those filters carry the walk up the folder tree into every
 * statement, and planning it takes Postgres longer than reading the rows. Here the walk runs
 * once and the statements name the folders. tests/api/project-content-reach.test.ts holds the
 * two forms to the same answer.
 *
 * @param folders every folder of the project
 * @param access what `checkProjectAccess` returned for the same project and viewer
 * @param openedSubtree see `listedVideoWhere`; only read for a viewer without project access
 */
export function projectContentReach(
  folders: FolderRow[],
  access: { hasAccess: boolean; canEdit: boolean; ownerBillingActive: boolean },
  userId: string | undefined,
  openedSubtree: string[]
): ProjectContentReach {
  if (!access.ownerBillingActive) {
    return { listed: new Set(), editable: new Set(), videoWhere: { id: { in: [] } } };
  }
  if (access.canEdit) {
    const every = new Set(folders.map((folder) => folder.id));
    return { listed: every, editable: every, videoWhere: {} };
  }

  const byId = new Map(folders.map((folder) => [folder.id, folder]));
  const opened = new Set(openedSubtree);

  const reach = (start: FolderRow) => {
    let member = false;
    let isPublic = false;
    let folder: FolderRow | undefined = start;
    for (let depth = 0; folder && depth < MAX_FOLDER_DEPTH; depth++) {
      const role = userId ? folder.members[0]?.role : undefined;
      if (role === 'ADMIN') return { listed: true, editable: true };
      member ||= !!role;
      // Nothing above a restricted folder reaches into it.
      if (folder.accessMode === 'RESTRICTED') break;
      isPublic ||= folder.accessMode === 'PUBLIC';
      if (!folder.parentId) {
        const throughPublic = isPublic && opened.has(start.id);
        return { listed: member || access.hasAccess || throughPublic, editable: false };
      }
      folder = byId.get(folder.parentId);
    }
    return { listed: member, editable: false };
  };

  const listed = new Set<string>();
  const editable = new Set<string>();
  for (const folder of folders) {
    const result = reach(folder);
    if (result.listed) listed.add(folder.id);
    if (result.editable) editable.add(folder.id);
  }

  return {
    listed,
    editable,
    videoWhere: {
      OR: [
        ...(userId ? [{ members: { some: { userId } } }] : []),
        {
          accessMode: 'INHERIT',
          OR: [
            ...(access.hasAccess ? [{ folderId: null }] : []),
            { folderId: { in: [...listed] } },
          ],
        },
      ],
    },
  };
}
