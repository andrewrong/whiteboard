import type { BackupStorage, SavePayload, SavedBoard } from './boardSave';
import type { BoardMeta, BoardRecord, BoardType } from './types';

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
  // Reading again after a reconnect tells a deleted board from other failures by the status.
  if (!res.ok) {
    const message = res.status === 404 ? 'Board not found' : 'Failed to load board';
    throw Object.assign(new Error(message), { status: res.status });
  }
  return res.json();
}

/** `keepalive` lets the request outlive the page; browsers limit its body to about 64 KiB. */
export async function updateBoard(id: string, payload: SavePayload, options?: { keepalive: boolean }): Promise<SavedBoard> {
  const res = await fetch(`/api/boards/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    keepalive: options?.keepalive,
  });
  // Replaying a backup tells a missing board from other failures by the status.
  // A 409 carries the board as the server has it now.
  if (!res.ok) {
    const board = res.status === 409 ? (await res.json()).board : undefined;
    throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status, board });
  }
  const json = await res.json();
  return { ...json.board, savedRev: json.savedRev };
}

/** True when the browser has taken the body over; it does not say that the server has it. */
export function beaconBoard(id: string, body: string): boolean {
  try {
    return navigator.sendBeacon(`/api/boards/${encodeURIComponent(id)}/beacon`, body);
  } catch {
    return false;
  }
}

// Reads localStorage only when used: where it is blocked, merely naming it throws.
export const backupStorage: BackupStorage = {
  get length() {
    return window.localStorage.length;
  },
  key: (index) => window.localStorage.key(index),
  getItem: (key) => window.localStorage.getItem(key),
  setItem: (key, value) => window.localStorage.setItem(key, value),
  removeItem: (key) => window.localStorage.removeItem(key),
};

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
export async function fetchExcalidrawLibrary(): Promise<{ items: any[]; version: string | null }> {
  const res = await fetch('/api/library', { cache: 'no-store' });
  if (!res.ok) throw new Error(`Failed to load library (HTTP ${res.status})`);
  const json: unknown = await res.json();
  if (typeof json !== 'object' || json === null || !('libraryItems' in json) || !Array.isArray(json.libraryItems)) {
    throw new Error('Failed to load library (unexpected response)');
  }
  return { items: json.libraryItems, version: res.headers.get('X-Library-Version') };
}

/**
 * Saves the whole list, which is based on `baseVersion` of the server's, and resolves to the
 * new version. The server refuses with status 409 when its list is at another version.
 */
export async function saveExcalidrawLibrary(libraryItems: readonly any[], baseVersion: string | null): Promise<string | null> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (baseVersion !== null) headers['X-Library-Base-Version'] = baseVersion;
  const res = await fetch('/api/library', { method: 'PUT', headers, body: JSON.stringify({ libraryItems }) });
  if (!res.ok) throw Object.assign(new Error(`Failed to save library (HTTP ${res.status})`), { status: res.status });
  return res.headers.get('X-Library-Version');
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
