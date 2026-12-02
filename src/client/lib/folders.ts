import type { Folder, NoteSummary } from '@shared/types';
import { t } from './i18n';
import { useUi } from '../store/ui';

/**
 * 文件夹内直属笔记的拆分计数：回收站里的笔记仍挂在文件夹下，删文件夹时同样会被
 * 提到上一层，但列表里看不到，所以不能和活跃笔记混成一个数。
 */
export function countFolderDirectNotes(
    notes: Record<string, NoteSummary>,
    folderId: string,
): { active: number; trashed: number } {
    let active = 0;
    let trashed = 0;
    for (const note of Object.values(notes)) {
        if (note.folderId !== folderId)
            continue;
        if (note.deletedAt === null)
            active += 1;
        else
            trashed += 1;
    }
    return { active, trashed };
}

export function folderDescendantIds(folders: Folder[], rootId: string): Set<string> {
    const children = new Map<string, string[]>();
    for (const folder of folders) {
        if (!folder.parentId)
            continue;
        const siblings = children.get(folder.parentId) ?? [];
        siblings.push(folder.id);
        children.set(folder.parentId, siblings);
    }
    const ids = new Set<string>();
    const pending = [rootId];
    while (pending.length) {
        const id = pending.pop()!;
        if (ids.has(id))
            continue;
        ids.add(id);
        pending.push(...(children.get(id) ?? []));
    }
    return ids;
}

export function folderPath(folders: Folder[], folderId: string | null): Folder[] {
    if (!folderId)
        return [];
    const byId = new Map(folders.map((folder) => [folder.id, folder]));
    const path: Folder[] = [];
    const visited = new Set<string>();
    let cursor: string | null = folderId;
    while (cursor && !visited.has(cursor)) {
        visited.add(cursor);
        const folder = byId.get(cursor);
        if (!folder)
            break;
        path.unshift(folder);
        cursor = folder.parentId;
    }
    return path;
}

export function folderPathLabel(folders: Folder[], folderId: string | null, separator = ' / '): string {
    return folderPath(folders, folderId).map((folder) => folder.name).join(separator);
}

export function openFolderView(folders: Folder[], folderId: string): void {
    const ancestors = folderPath(folders, folderId).slice(0, -1).map((folder) => folder.id);
    if (ancestors.length) {
        useUi.setState((state) => ({
            expandedFolders: [...new Set([...state.expandedFolders, ...ancestors])],
        }));
    }
    useUi.getState().openView('folder', { folderId });
}

/** 删除文件夹的确认文案：回收站里的笔记要单独说，否则空文件夹却说「移动 N 篇」。 */
export function folderDeleteDescription(active: number, trashed: number, childFolders: number): string {
    if (active === 0 && trashed === 0)
        return t("sidebar.this_folder_is_empty");
    if (active === 0 && childFolders === 0)
        return t("folders.delete_only_trashed_notes_move_up", { value0: trashed });
    if (trashed > 0)
        return t("folders.delete_contents_move_up_with_trashed", { value0: active, value1: childFolders, value2: trashed });
    return t("folders.delete_contents_move_up", { value0: active, value1: childFolders });
}
