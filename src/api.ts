import type { BoardMeta, BoardRecord, BoardType } from './types';

const OFFLINE_PREFIX = 'wb_offline_backup_';

export async function fetchBoards(): Promise<BoardMeta[]> {
  const res = await fetch('/api/boards', { cache: 'no-store' });
  if (!res.ok) throw new Error('Failed to load boards');
  const json = await res.json();
  return json.boards || [];
}

export async function createBoard(type: BoardType, title?: string): Promise<BoardMeta> {
  const res = await fetch('/api/boards', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type, title }),
  });
  if (!res.ok) throw new Error('Failed to create board');
  const json = await res.json();
  return json.board;
}

export async function fetchBoard(id: string): Promise<BoardRecord> {
  const res = await fetch(`/api/boards/${encodeURIComponent(id)}`, { cache: 'no-store' });
  if (!res.ok) throw new Error(res.status === 404 ? 'Board not found' : 'Failed to load board');
  const serverRecord: BoardRecord = await res.json();

  try {
    const rawBackup = localStorage.getItem(`${OFFLINE_PREFIX}${id}`);
    if (rawBackup) {
      const backup = JSON.parse(rawBackup);
      if (backup && backup.savedAt > (serverRecord.updatedAt || 0) && backup.payload) {
        await updateBoard(id, backup.payload);
        localStorage.removeItem(`${OFFLINE_PREFIX}${id}`);
        return {
          ...serverRecord,
          ...backup.payload,
          updatedAt: Date.now(),
        };
      }
      localStorage.removeItem(`${OFFLINE_PREFIX}${id}`);
    }
  } catch {
    // Ignore storage errors
  }

  return serverRecord;
}

export interface BoardUpdatePayload {
  title?: string;
  data?: any;
  pageCount?: number;
  itemCount?: number;
  gridEnabled?: boolean;
}

export async function updateBoard(id: string, payload: BoardUpdatePayload): Promise<BoardMeta> {
  try {
    const res = await fetch(`/api/boards/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    try {
      localStorage.removeItem(`${OFFLINE_PREFIX}${id}`);
    } catch {
      // ignore
    }
    const json = await res.json();
    return json.board;
  } catch (err) {
    try {
      localStorage.setItem(
        `${OFFLINE_PREFIX}${id}`,
        JSON.stringify({ savedAt: Date.now(), payload })
      );
    } catch {
      // ignore
    }
    throw err;
  }
}

export function flushBoardBeacon(id: string, payload: BoardUpdatePayload): void {
  try {
    const body = JSON.stringify(payload);
    if (navigator.sendBeacon && body.length < 600_000) {
      const ok = navigator.sendBeacon(`/api/boards/${encodeURIComponent(id)}/beacon`, body);
      if (ok) return;
    }
    fetch(`/api/boards/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: true,
    }).catch(() => {});
  } catch {
    // ignore
  }
}

export async function duplicateBoard(id: string): Promise<BoardMeta> {
  const res = await fetch(`/api/boards/${encodeURIComponent(id)}/duplicate`, {
    method: 'POST',
  });
  if (!res.ok) throw new Error('Failed to duplicate board');
  const json = await res.json();
  return json.board;
}

export async function deleteBoard(id: string): Promise<void> {
  const res = await fetch(`/api/boards/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
  if (!res.ok) throw new Error('Failed to delete board');
  try {
    localStorage.removeItem(`${OFFLINE_PREFIX}${id}`);
  } catch {
    // ignore
  }
}

export async function uploadDataUrlAsset(dataUrl: string): Promise<string | null> {
  try {
    const match = /^data:([^;,]+);base64,(.+)$/.exec(dataUrl);
    if (!match) return null;
    const mimeType = match[1];
    const binaryStr = atob(match[2]);
    const bytes = new Uint8Array(binaryStr.length);
    for (let i = 0; i < binaryStr.length; i++) {
      bytes[i] = binaryStr.charCodeAt(i);
    }
    const res = await fetch('/api/assets', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Asset-Type': mimeType,
      },
      body: bytes,
    });
    if (!res.ok) return null;
    const json = await res.json();
    return json.url || null;
  } catch {
    return null;
  }
}

// ================= Excalidraw Shared Library APIs =================

// Throws unless the server's list was really read: an empty list means an empty library.
export async function fetchExcalidrawLibrary(): Promise<any[]> {
  const res = await fetch('/api/library', { cache: 'no-store' });
  if (!res.ok) throw new Error(`Failed to load library (HTTP ${res.status})`);
  const json: unknown = await res.json();
  if (typeof json !== 'object' || json === null || !('libraryItems' in json) || !Array.isArray(json.libraryItems)) {
    throw new Error('Failed to load library (unexpected response)');
  }
  return json.libraryItems;
}

export async function saveExcalidrawLibrary(libraryItems: readonly any[]): Promise<void> {
  const res = await fetch('/api/library', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ libraryItems }),
  });
  if (!res.ok) throw new Error(`Failed to save library (HTTP ${res.status})`);
}

export async function importExcalidrawLibraryUrl(url: string): Promise<{
  importedCount: number;
  addedCount: number;
  libraryItems: any[];
}> {
  const res = await fetch('/api/library/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url }),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(json.error || 'Failed to import library URL');
  return json;
}

export async function importExcalidrawLibraryData(libraryData: any): Promise<{
  importedCount: number;
  addedCount: number;
  libraryItems: any[];
}> {
  const res = await fetch('/api/library/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ libraryData }),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(json.error || 'Failed to import library file');
  return json;
}

export interface LibraryCatalogEntry {
  id: string;
  name: string;
  description: string;
  author: string;
  url: string;
  preview: string | null;
  downloads: number;
}

export async function fetchLibraryCatalog(): Promise<LibraryCatalogEntry[]> {
  const res = await fetch('/api/library/catalog');
  const json = await res.json();
  if (!res.ok) throw new Error(json.error || 'Failed to load library catalog');
  return json.items || [];
}


export interface RenderedPdfPage {
  pageNumber: number;
  id: string;
  url: string;
  width: number;
  height: number;
  mimeType: string;
}

export async function uploadPdfAndRender(file: File): Promise<{
  totalPages: number;
  renderedPages: number;
  truncated: boolean;
  pages: RenderedPdfPage[];
}> {
  const bytes = await file.arrayBuffer();
  const res = await fetch('/api/pdf/render?dpi=150', {
    method: 'POST',
    headers: { 'Content-Type': 'application/pdf' },
    body: bytes,
  });
  const json = await res.json();
  if (!res.ok) throw new Error(json.error || 'Failed to import PDF');
  return json;
}
