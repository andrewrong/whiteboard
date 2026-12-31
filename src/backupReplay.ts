// Deals with the backups of a board when it is opened, judged by the server version each is
// based on and never by this browser's clock. No React or DOM here: everything is passed in.
import type { BoardMeta } from './types.ts';

export type BoardFields = {
  title?: string;
  data?: unknown;
  pageCount?: number;
  itemCount?: number;
  gridEnabled?: boolean;
};

export type BackupStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>;

export const BACKUP_PREFIX = 'wb_offline_backup_';

export type ReplayDeps = {
  storage: BackupStorage;
  /** Resolves only when the server has confirmed the save. */
  save: (boardId: string, payload: BoardFields) => Promise<BoardMeta>;
  duplicate: (boardId: string) => Promise<BoardMeta>;
  onSaved: (meta: BoardMeta) => void;
  notify: (message: string) => void;
};

/** The server's record of the board being opened. */
export type ReplayRecord = BoardFields & { id: string; title: string; updatedAt: number };

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function fieldNames(fields: BoardFields): (keyof BoardFields)[] {
  const all: (keyof BoardFields)[] = ['title', 'data', 'pageCount', 'itemCount', 'gridEnabled'];
  return all.filter((name) => fields[name] !== undefined);
}

export function parseFields(value: Record<string, unknown>): BoardFields {
  const fields: BoardFields = {};
  if (typeof value.title === 'string') fields.title = value.title;
  if (value.data !== undefined && value.data !== null) fields.data = value.data;
  if (typeof value.pageCount === 'number') fields.pageCount = value.pageCount;
  if (typeof value.itemCount === 'number') fields.itemCount = value.itemCount;
  if (typeof value.gridEnabled === 'boolean') fields.gridEnabled = value.gridEnabled;
  return fields;
}

/** The keys of all backups of one board: every tab's, and the one without a tab of older versions. */
export function backupKeys(storage: BackupStorage, boardId: string): string[] {
  const old = `${BACKUP_PREFIX}${boardId}`;
  const keys: string[] = [];
  try {
    for (let index = 0; index < storage.length; index++) {
      const key = storage.key(index);
      if (key !== null && (key === old || key.startsWith(`${old}:`))) keys.push(key);
    }
  } catch (error) {
    console.warn('Backups cannot be listed', error);
  }
  return keys;
}

type Entry = {
  key: string;
  raw: Record<string, unknown>;
  savedAt: number;
  /** Undefined in the old format. */
  baseUpdatedAt: number | undefined;
  payload: BoardFields;
};

/** Null when the entry is not a usable backup; it then stays as it is. */
function readEntry(storage: BackupStorage, key: string): Entry | null {
  try {
    const raw: unknown = JSON.parse(storage.getItem(key) ?? 'null');
    if (!isRecord(raw) || !isRecord(raw.payload)) return null;
    const { data } = raw.payload;
    if (data !== undefined && !isRecord(data)) return null;
    return {
      key,
      raw,
      savedAt: typeof raw.savedAt === 'number' ? raw.savedAt : 0,
      baseUpdatedAt: typeof raw.baseUpdatedAt === 'number' ? raw.baseUpdatedAt : undefined,
      payload: parseFields(raw.payload),
    };
  } catch (error) {
    console.warn('A backup cannot be read', error);
    return null;
  }
}

/** Equality of parsed JSON; the order of keys does not matter. */
function sameJson(a: unknown, b: unknown): boolean {
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((item, i) => sameJson(item, b[i]));
  if (!isRecord(a)) return a === b;
  if (!isRecord(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => key in b && sameJson(a[key], b[key]));
}

const COPY_SUFFIX = '（未保存的修改）';
// The server cuts titles to this length.
const TITLE_LIMIT = 80;

function isGone(error: unknown): boolean {
  return isRecord(error) && error.status === 404;
}

/**
 * Saves a backup to a copy of the board. The copy's id is noted in the backup first, so
 * that a later try writes the same copy.
 */
async function saveAsCopy(record: ReplayRecord, entry: Entry, deps: ReplayDeps): Promise<void> {
  const title = `${record.title.slice(0, TITLE_LIMIT - COPY_SUFFIX.length)}${COPY_SUFFIX}`;
  const payload = { ...entry.payload, title };
  const makeCopy = async () => {
    const { id } = await deps.duplicate(record.id);
    try {
      deps.storage.setItem(entry.key, JSON.stringify({ ...entry.raw, copyId: id }));
    } catch (error) {
      // The copy is still written now; only a later try would make another one.
      console.warn('The id of the copy cannot be noted', error);
    }
    return id;
  };
  const noted = typeof entry.raw.copyId === 'string' ? entry.raw.copyId : null;
  let meta: BoardMeta;
  try {
    meta = await deps.save(noted ?? (await makeCopy()), payload);
  } catch (error) {
    if (noted === null || !isGone(error)) throw error;
    meta = await deps.save(await makeCopy(), payload);
  }
  deps.storage.removeItem(entry.key);
  deps.onSaved(meta);
  deps.notify(`本机有未保存的修改，已另存为「${title}」`);
}

/**
 * Sends or clears the board's backups, newest first. Returns the record to show. It never
 * rejects: a backup that could not be dealt with stays for the next time.
 */
export async function replayBackups<T extends ReplayRecord>(record: T, deps: ReplayDeps): Promise<T> {
  let shown = record;
  const entries = backupKeys(deps.storage, record.id)
    .flatMap((key) => readEntry(deps.storage, key) ?? [])
    .sort((a, b) => b.savedAt - a.savedAt);
  for (const entry of entries) {
    const { key, baseUpdatedAt, payload } = entry;
    try {
      // A backup with a copy was found to diverge from the board before.
      const unchanged = entry.raw.copyId === undefined && baseUpdatedAt === shown.updatedAt;
      const same = (name: keyof BoardFields) => sameJson(payload[name], shown[name]);
      if (fieldNames(payload).every(same) || (!unchanged && payload.data !== undefined && same('data'))) {
        deps.storage.removeItem(key);
      } else if (unchanged) {
        const meta = await deps.save(shown.id, payload);
        shown = { ...shown, ...payload, ...meta };
        deps.storage.removeItem(key);
        deps.onSaved(meta);
      } else if (payload.data === undefined) {
        // Only a title or the grid: the board's newer ones win.
        deps.storage.removeItem(key);
      } else {
        await saveAsCopy(shown, entry, deps);
      }
    } catch (error) {
      console.warn('A backup was not replayed', error);
    }
  }
  return shown;
}
