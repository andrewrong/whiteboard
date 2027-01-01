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

/** Which save of which page load a request is; the server keeps the highest of each. */
export type SaveNumber = { session: string; seq: number };

export type BackupStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>;

export const BACKUP_PREFIX = 'wb_offline_backup_';

export type ReplayDeps = {
  storage: BackupStorage;
  /** Resolves only when the server has confirmed the save. */
  save: (boardId: string, payload: BoardFields & { save?: SaveNumber; baseRev?: number }) => Promise<BoardMeta & { savedRev?: number }>;
  duplicate: (boardId: string) => Promise<BoardMeta>;
  onSaved: (meta: BoardMeta) => void;
  notify: (message: string) => void;
};

/** The server's record of the board being opened. */
export type ReplayRecord = BoardFields & {
  id: string;
  title: string;
  updatedAt: number;
  /** When `data` last changed; records written by older servers lack it. */
  contentUpdatedAt?: number;
  /** The highest number the server has received from each page load. */
  recentSaves?: SaveNumber[];
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseSaveNumber(value: unknown): SaveNumber | undefined {
  if (!isRecord(value) || typeof value.session !== 'string' || typeof value.seq !== 'number') return undefined;
  return { session: value.session, seq: value.seq };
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
  /** What is stored under `key`, as last read or written by this replay. */
  text: string;
  raw: Record<string, unknown>;
  savedAt: number;
  /** Undefined in the old format. */
  baseUpdatedAt: number | undefined;
  /** Likewise of the content alone; older backups have none. */
  baseContentUpdatedAt: number | undefined;
  /** The version of the content it was made from; older backups have none. */
  baseRev: number | undefined;
  payload: BoardFields;
  /** The number of the content in `payload`; older backups have none. */
  save: SaveNumber | undefined;
};

/** Null when the entry is not a usable backup; it then stays as it is. */
function readEntry(storage: BackupStorage, key: string): Entry | null {
  try {
    const text = storage.getItem(key) ?? 'null';
    const raw: unknown = JSON.parse(text);
    if (!isRecord(raw) || !isRecord(raw.payload)) return null;
    const { data } = raw.payload;
    if (data !== undefined && !isRecord(data)) return null;
    return {
      key,
      text,
      raw,
      savedAt: typeof raw.savedAt === 'number' ? raw.savedAt : 0,
      baseUpdatedAt: typeof raw.baseUpdatedAt === 'number' ? raw.baseUpdatedAt : undefined,
      baseContentUpdatedAt: typeof raw.baseContentUpdatedAt === 'number' ? raw.baseContentUpdatedAt : undefined,
      baseRev: typeof raw.baseRev === 'number' ? raw.baseRev : undefined,
      payload: parseFields(raw.payload),
      save: parseSaveNumber(raw.save),
    };
  } catch (error) {
    console.warn('A backup cannot be read', error);
    return null;
  }
}

/** Equality of parsed JSON; the order of keys does not matter. */
export function sameJson(a: unknown, b: unknown): boolean {
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((item, i) => sameJson(item, b[i]));
  if (!isRecord(a)) return a === b;
  if (!isRecord(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => key in b && sameJson(a[key], b[key]));
}

/** True when the server has received this save, or a later one of the same page load. */
function hasArrived(record: ReplayRecord, save: SaveNumber): boolean {
  return record.recentSaves?.some((last) => last.session === save.session && last.seq >= save.seq) ?? false;
}

/** True when the server's content is still the one the backup is based on. */
function isContentBase(record: ReplayRecord, entry: Entry): boolean {
  if (record.contentUpdatedAt === undefined || entry.baseContentUpdatedAt === undefined) {
    return entry.baseUpdatedAt === record.updatedAt;
  }
  return entry.baseContentUpdatedAt === record.contentUpdatedAt;
}

/** False once another tab has rewritten or removed the entry. */
function isAsRead(storage: BackupStorage, entry: Entry): boolean {
  return storage.getItem(entry.key) === entry.text;
}

/** A rewritten entry stays for the next time. */
function removeEntry(storage: BackupStorage, entry: Entry): void {
  if (isAsRead(storage, entry)) storage.removeItem(entry.key);
}

const COPY_SUFFIX = '（未保存的修改）';
// The server cuts titles to this length.
const TITLE_LIMIT = 80;

function isGone(error: unknown): boolean {
  return isRecord(error) && error.status === 404;
}

/**
 * Writes to the board an earlier try made, else to a new one. `make` notes the id for the
 * next try. A noted board that has been deleted since is replaced.
 */
export async function writeToCopy<T>(
  noted: string | undefined,
  make: () => Promise<string>,
  write: (id: string) => Promise<T>
): Promise<T> {
  try {
    return await write(noted ?? (await make()));
  } catch (error) {
    if (noted === undefined || !isGone(error)) throw error;
    return write(await make());
  }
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
      if (isAsRead(deps.storage, entry)) {
        const text = JSON.stringify({ ...entry.raw, copyId: id });
        deps.storage.setItem(entry.key, text);
        entry.text = text;
      }
    } catch (error) {
      // The copy is still written now; only a later try would make another one.
      console.warn('The id of the copy cannot be noted', error);
    }
    return id;
  };
  const noted = typeof entry.raw.copyId === 'string' ? entry.raw.copyId : undefined;
  const meta = await writeToCopy(noted, makeCopy, (id) => deps.save(id, payload));
  removeEntry(deps.storage, entry);
  deps.onSaved(meta);
  deps.notify(`本机有未保存的修改，已另存为「${title}」`);
}

/**
 * Saves a backup to the board it is of. The server refuses content made from a version it no
 * longer has: that goes to a copy instead. Returns the record to show.
 */
async function saveInPlace<T extends ReplayRecord>(record: T, entry: Entry, fields: BoardFields, deps: ReplayDeps): Promise<T> {
  const { data } = fields;
  const save = data === undefined ? undefined : entry.save;
  const payload = { ...fields, ...(save && { save }), ...(data !== undefined && entry.baseRev !== undefined && { baseRev: entry.baseRev }) };
  let saved: Awaited<ReturnType<ReplayDeps['save']>>;
  try {
    saved = await deps.save(record.id, payload);
  } catch (error) {
    if (!isRecord(error) || error.status !== 409) throw error;
    await saveAsCopy(record, entry, deps);
    return record;
  }
  const { savedRev, ...meta } = saved;
  removeEntry(deps.storage, entry);
  deps.onSaved(meta);
  // `data` is shown as of the version it produced, also when the board was saved again since.
  return { ...record, ...fields, ...meta, ...(data !== undefined && savedRev !== undefined && { contentRev: savedRev }) };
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
    const { baseUpdatedAt, payload, save } = entry;
    try {
      if (!isAsRead(deps.storage, entry)) continue;
      // A backup with a copy was found to diverge from the board before.
      const diverged = entry.raw.copyId !== undefined;
      // Nothing of the board has been written since, its title and grid included.
      const unchanged = !diverged && baseUpdatedAt === shown.updatedAt;
      const same = (name: keyof BoardFields) => sameJson(payload[name], shown[name]);
      const hasContent = payload.data !== undefined;
      const arrived = hasContent && ((save !== undefined && hasArrived(shown, save)) || same('data'));
      // Content the server has is done with; a title or the grid beside it may not be.
      const rest = arrived ? parseFields({ title: payload.title, gridEnabled: payload.gridEnabled }) : payload;
      if (fieldNames(rest).every(same)) {
        removeEntry(deps.storage, entry);
      } else if (rest.data === undefined ? unchanged : !diverged && isContentBase(shown, entry)) {
        // A title or grid written to the board since is newer than the backup's.
        const { data, pageCount, itemCount } = rest;
        const fields = unchanged ? rest : parseFields({ data, pageCount, itemCount });
        shown = await saveInPlace(shown, entry, fields, deps);
      } else if (rest.data === undefined) {
        // Only a title or the grid: the board's newer ones win.
        removeEntry(deps.storage, entry);
      } else {
        await saveAsCopy(shown, entry, deps);
      }
    } catch (error) {
      console.warn('A backup was not replayed', error);
    }
  }
  return shown;
}
