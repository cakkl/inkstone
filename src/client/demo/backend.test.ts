import { describe, expect, it } from 'vitest';
import { normalizeLinkKey } from '@shared/markdown-utils';
import type { SyncResponse } from '@shared/types';
import { DEMO_CREDENTIALS } from '../lib/runtime';
import { createDemoBackend } from './backend';

const ORIGIN = 'http://demo.local';
const JSON_HEADERS = { 'content-type': 'application/json' };

function send(backend: ReturnType<typeof createDemoBackend>, path: string, init?: RequestInit): Promise<Response> {
    return backend.fetch(new Request(`${ORIGIN}${path}`, init));
}

async function signIn(backend: ReturnType<typeof createDemoBackend>): Promise<void> {
    const response = await send(backend, '/api/auth/login', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify(DEMO_CREDENTIALS),
    });
    expect(response.status).toBe(200);
}

async function sync(backend: ReturnType<typeof createDemoBackend>, since = 0): Promise<SyncResponse> {
    return await (await send(backend, `/api/sync?since=${since}`)).json() as SyncResponse;
}

describe('demo sync', () => {
    it('marks the facet snapshot complete only when the payload actually carries it', async () => {
        const backend = createDemoBackend();
        await signIn(backend);
        const folderId = `01j${'0'.repeat(22)}1`;
        const created = await send(backend, '/api/folders', {
            method: 'POST',
            headers: JSON_HEADERS,
            body: JSON.stringify({ id: folderId, name: 'Inbox', parentId: null }),
        });
        expect(created.status).toBe(201);

        const changed = await sync(backend);
        expect(changed.full).toBe(true);
        expect(changed.facetsFull).toBe(true);
        expect(changed.folders.map((folder) => folder.id)).toContain(folderId);

        // 追齐请求不带 facet 数据；若仍声明 facetsFull，客户端会清空 folders/tags 并踢回「所有笔记」。
        const unchanged = await sync(backend, changed.cursor);
        expect(unchanged.full).toBe(false);
        expect(unchanged.facetsFull).toBe(false);
        expect(unchanged.folders).toEqual([]);
        expect(unchanged.tags).toEqual([]);
        expect(unchanged.links).toEqual([]);
    });

    it('ships wiki links so the graph can draw pending nodes', async () => {
        const backend = createDemoBackend();
        await signIn(backend);

        const links = (await sync(backend)).links ?? [];
        // 欢迎笔记里的 [[我的第一篇笔记]] 没有同名笔记，必须以 targetId === null 下发。
        expect(links.map((link) => link.targetKey)).toContain(normalizeLinkKey('我的第一篇笔记'));
        expect(links.filter((link) => link.targetId === null)).not.toHaveLength(0);
    });

    it('resolves a pending link once a note with that title exists', async () => {
        const backend = createDemoBackend();
        await signIn(backend);

        const created = await send(backend, '/api/notes', {
            method: 'POST',
            headers: JSON_HEADERS,
            body: JSON.stringify({ title: '我的第一篇笔记', content: '正文' }),
        });
        expect(created.status).toBe(201);
        const note = await created.json() as { id: string };

        const resolved = (await sync(backend)).links?.find(
            (link) => link.targetKey === normalizeLinkKey('我的第一篇笔记'),
        );
        expect(resolved?.targetId).toBe(note.id);
        expect(resolved?.sourceId).not.toBe(note.id);
    });
});
