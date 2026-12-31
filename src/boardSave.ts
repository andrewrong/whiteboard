// Saves a board's changes, one request at a time. A change counts as saved only when the
// server has confirmed it. No React or DOM here: everything outside is passed in.
import type { BoardMeta, SaveStatus } from './types.ts';

export type BoardFields = {
  title?: string;
  data?: unknown;
  pageCount?: number;
  itemCount?: number;
  gridEnabled?: boolean;
};

export type BackupStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>;

export type BoardSaveDeps = {
  /** Identifies this browser tab; every tab has its own backups. */
  tabId: string;
  /** Resolves only when the server has confirmed the save. */
  send: (boardId: string, payload: BoardFields) => Promise<BoardMeta>;
  /** True when the browser has taken the body over. */
  beacon: (boardId: string, body: string) => boolean;
  storage: BackupStorage;
  now: () => number;
  isVisible: () => boolean;
  notify: (message: string) => void;
  setTimer: (run: () => void, ms: number) => number;
  clearTimer: (id: number) => void;
  onStatus: (boardId: string, status: SaveStatus) => void;
  onSaved: (meta: BoardMeta) => void;
};

const SAVE_DELAY_MS = 750;
// Browsers allow about 64 KiB for beacons.
const BEACON_LIMIT_BYTES = 60_000;
const BACKUP_PREFIX = 'wb_offline_backup_';
// The other fields are the title and the grid.
const CONTENT_FIELDS: ReadonlySet<keyof BoardFields> = new Set(['data', 'pageCount', 'itemCount']);
// Records which values of a backup that stays in storage the server has already confirmed.
const RESTORED_PREFIX = 'wb_restored_';
const BACKUP_FAILED = '改动太大，无法在本机备份，请等保存完成再关闭';

// The server's times of a record: of the whole of it, and of its content alone.
type ServerTimes = { updatedAt: number; contentUpdatedAt?: number };
type Backup = { savedAt: number; baseUpdatedAt: number; baseContentUpdatedAt: number; payload: BoardFields };
// Each change of a field gets a higher number, to tell which value a request or backup holds.
type Field = keyof BoardFields;
type Versions = Partial<Record<Field, number>>;
// What identifies a value of a backup, by field.
type Marks = Partial<Record<Field, string>>;
type Restored = { fields: BoardFields; versions: Versions; marks: Marks };
type Request = { fields: BoardFields; versions: Versions; handedOff: boolean };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fieldNames(fields: BoardFields): Field[] {
  const all: Field[] = ['title', 'data', 'pageCount', 'itemCount', 'gridEnabled'];
  return all.filter((name) => fields[name] !== undefined);
}

function parseFields(value: Record<string, unknown>): BoardFields {
  const fields: BoardFields = {};
  if (typeof value.title === 'string') fields.title = value.title;
  if (value.data !== undefined && value.data !== null) fields.data = value.data;
  if (typeof value.pageCount === 'number') fields.pageCount = value.pageCount;
  if (typeof value.itemCount === 'number') fields.itemCount = value.itemCount;
  if (typeof value.gridEnabled === 'boolean') fields.gridEnabled = value.gridEnabled;
  return fields;
}

/** Null when there is no readable backup under this key. */
function readBackup(storage: BackupStorage, key: string): Backup | null {
  try {
    const value: unknown = JSON.parse(storage.getItem(key) ?? 'null');
    if (!isRecord(value) || typeof value.savedAt !== 'number' || !isRecord(value.payload)) return null;
    const baseUpdatedAt = typeof value.baseUpdatedAt === 'number' ? value.baseUpdatedAt : 0;
    const baseContentUpdatedAt =
      typeof value.baseContentUpdatedAt === 'number' ? value.baseContentUpdatedAt : baseUpdatedAt;
    return { savedAt: value.savedAt, baseUpdatedAt, baseContentUpdatedAt, payload: parseFields(value.payload) };
  } catch {
    // Storage is unavailable or the entry is damaged: nothing can be restored from it.
    return null;
  }
}

/**
 * Content is only written together with a new savedAt, so that identifies it. A title or
 * grid can be written under an older savedAt, so their value is part of the mark.
 */
function markOf(backup: Backup, name: Field): string {
  return CONTENT_FIELDS.has(name) ? `${backup.savedAt}` : `${backup.savedAt}:${JSON.stringify(backup.payload[name])}`;
}

function readMarks(storage: BackupStorage, key: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(storage.getItem(`${RESTORED_PREFIX}${key}`) ?? 'null');
    return isRecord(value) ? value : {};
  } catch {
    // Unreadable marks: the backup counts as not restored yet.
    return {};
  }
}

/** The keys of all backups of one board: every tab's, and the one without a tab of older versions. */
function backupKeys(storage: BackupStorage, boardId: string): string[] {
  const old = `${BACKUP_PREFIX}${boardId}`;
  const keys: string[] = [];
  try {
    for (let index = 0; index < storage.length; index++) {
      const key = storage.key(index);
      if (key !== null && (key === old || key.startsWith(`${old}:`))) keys.push(key);
    }
  } catch {
    // Storage is unavailable, so there are no backups.
  }
  return keys;
}

function removeBackup(storage: BackupStorage, key: string) {
  try {
    storage.removeItem(key);
  } catch {
    // Storage is unavailable; the entry is looked at again when the board is next opened.
  }
}

function createBoardSave(boardId: string, deps: BoardSaveDeps) {
  // Changes not sent yet, or sent and failed.
  let pending: BoardFields | null = null;
  let timer: number | null = null;
  let inflight: Request | null = null;
  // The server's times that the unsaved changes are based on.
  let baseUpdatedAt = 0;
  let baseContentUpdatedAt = 0;
  const backupKey = `${BACKUP_PREFIX}${boardId}:${deps.tabId}`;
  let version = 0;
  const versions: Versions = {};
  // What this page wrote to the backup. A field left by an earlier page has no number.
  const backedUp: Versions = {};
  let warned = false;
  let discarded = false;
  const oldKey = `${BACKUP_PREFIX}${boardId}`;
  // The values restored from backups that are not this tab's, by key, until the server
  // confirms them.
  const restored = new Map<string, Restored>();

  function covers(sent: Versions, held: Versions, name: Field): boolean {
    const sentVersion = sent[name];
    return sentVersion !== undefined && (held[name] ?? 0) <= sentVersion;
  }
  let running: Promise<boolean> | null = null;
  let status: SaveStatus = 'saved';

  function setStatus(next: SaveStatus) {
    status = next;
    deps.onStatus(boardId, next);
  }

  function clearTimer() {
    if (timer !== null) deps.clearTimer(timer);
    timer = null;
  }

  /** Everything the server has not confirmed. */
  function unconfirmed(): BoardFields | null {
    const sent = inflight && !inflight.handedOff ? inflight.fields : null;
    return sent || pending ? { ...sent, ...pending } : null;
  }

  function rebase({ updatedAt, contentUpdatedAt = updatedAt }: ServerTimes) {
    baseUpdatedAt = updatedAt;
    baseContentUpdatedAt = contentUpdatedAt;
  }

  function writeBackup() {
    const payload = unconfirmed();
    if (!payload) return;
    const old = readBackup(deps.storage, backupKey);
    // The time is the content's: content that only the old backup has must not start to
    // look newer than it is because a title or the grid failed to save.
    const keepsOld = old !== null && old.payload.data !== undefined && payload.data === undefined;
    const backup: Backup = {
      savedAt: keepsOld ? old.savedAt : deps.now(),
      // The title or grid being written now is based on the current record.
      baseUpdatedAt,
      baseContentUpdatedAt: keepsOld ? old.baseContentUpdatedAt : baseContentUpdatedAt,
      payload: { ...old?.payload, ...payload },
    };
    try {
      deps.storage.setItem(backupKey, JSON.stringify(backup));
    } catch {
      // The old backup stays as it was.
      if (!warned && deps.isVisible()) {
        warned = true;
        deps.notify(BACKUP_FAILED);
      }
      return;
    }
    warned = false;
    for (const name of fieldNames(payload)) backedUp[name] = versions[name];
  }

  /** Removes from this tab's backup what a confirmed request has covered. */
  function clearBackup(sent: Versions) {
    const backup = readBackup(deps.storage, backupKey);
    if (!backup) return;
    const rest: BoardFields = { ...backup.payload };
    for (const name of fieldNames(backup.payload)) {
      if (covers(sent, backedUp, name)) delete rest[name];
    }
    try {
      if (fieldNames(rest).length === 0) deps.storage.removeItem(backupKey);
      else deps.storage.setItem(backupKey, JSON.stringify({ ...backup, payload: rest }));
    } catch {
      // The covered content stays; it is older than the server's and will not be restored.
    }
  }

  /**
   * Deals with the restored backups the server now has. The one in the old format is
   * removed; another tab's is only that tab's to clear, so it is marked instead.
   */
  function settleRestored(sent: Versions) {
    for (const [key, { fields, versions: held, marks }] of restored) {
      if (!fieldNames(fields).every((name) => covers(sent, held, name))) continue;
      if (key === oldKey) {
        removeBackup(deps.storage, key);
      } else {
        try {
          const all = { ...readMarks(deps.storage, key), ...marks };
          deps.storage.setItem(`${RESTORED_PREFIX}${key}`, JSON.stringify(all));
        } catch {
          // Without the mark the backup is judged by its time alone when next opened.
        }
      }
      restored.delete(key);
    }
  }

  function add(fields: BoardFields) {
    pending = { ...pending, ...fields };
    version += 1;
    for (const name of fieldNames(fields)) versions[name] = version;
  }

  async function run(): Promise<boolean> {
    // While the debounce timer runs, the newest changes wait for it.
    while (pending && timer === null) {
      const request: Request = { fields: pending, versions: {}, handedOff: false };
      for (const name of fieldNames(pending)) request.versions[name] = versions[name];
      pending = null;
      inflight = request;
      setStatus('saving');
      try {
        const meta = await deps.send(boardId, request.fields);
        if (discarded) return true;
        rebase(meta);
        clearBackup(request.versions);
        settleRestored(request.versions);
        deps.onSaved(meta);
      } catch {
        // A handed off request is the browser's job; its fields must not overwrite newer ones.
        if (request.handedOff) continue;
        pending = { ...request.fields, ...pending };
        writeBackup();
        setStatus('error');
        return false;
      } finally {
        inflight = null;
      }
    }
    if (!pending) setStatus('saved');
    return true;
  }

  /** Sends what is unsaved now. Resolves false when the server did not confirm it. */
  function flush(): Promise<boolean> {
    clearTimer();
    if (!running && pending) {
      running = run().finally(() => {
        running = null;
      });
    }
    return running ?? Promise.resolve(true);
  }

  return {
    change(fields: BoardFields): void {
      if (discarded) return;
      add(fields);
      clearTimer();
      timer = deps.setTimer(() => {
        timer = null;
        void flush();
      }, SAVE_DELAY_MS);
      setStatus('saving');
    },
    flush,
    /** The page is closing: a request may not finish any more. */
    pagehide(): void {
      const payload = unconfirmed();
      if (!payload) return;
      const body = JSON.stringify(payload);
      const fits = new TextEncoder().encode(body).length <= BEACON_LIMIT_BYTES;
      if (fits && deps.beacon(boardId, body)) {
        clearTimer();
        pending = null;
        if (inflight) inflight.handedOff = true;
        else setStatus('saved');
        return;
      }
      writeBackup();
      void flush();
    },
    status: (): SaveStatus => status,
    unconfirmed,
    /**
     * Takes in the backups that are newer than the server's record, without overriding
     * newer changes of this page; `flush` sends what was taken in. Returns everything the
     * record may be missing, which stays true even once it has been confirmed.
     */
    recover(record: ServerTimes): BoardFields {
      if (!unconfirmed()) rebase(record);
      const { updatedAt, contentUpdatedAt = updatedAt } = record;
      const found = backupKeys(deps.storage, boardId)
        .map((key) => ({ key, backup: readBackup(deps.storage, key) }))
        .flatMap(({ key, backup }) => (backup ? [{ key, backup }] : []))
        .sort((a, b) => a.backup.savedAt - b.backup.savedAt);
      let fields: BoardFields = {};
      const taken: { key: string; backup: Backup; eligible: BoardFields }[] = [];
      for (const { key, backup } of found) {
        const eligible: BoardFields = { ...backup.payload };
        const marks = readMarks(deps.storage, key);
        for (const name of fieldNames(eligible)) {
          const isContent = CONTENT_FIELDS.has(name);
          const at = isContent ? contentUpdatedAt : updatedAt;
          const base = isContent ? backup.baseContentUpdatedAt : backup.baseUpdatedAt;
          const stale = backup.savedAt <= at && base !== at;
          if (stale || marks[name] === markOf(backup, name)) delete eligible[name];
        }
        if (fieldNames(eligible).length > 0) {
          fields = { ...fields, ...eligible };
          if (key !== backupKey) taken.push({ key, backup, eligible });
        } else if (key === oldKey) {
          removeBackup(deps.storage, key);
        }
      }
      const held = unconfirmed();
      const added: BoardFields = { ...fields };
      for (const name of fieldNames(added)) {
        if (held?.[name] !== undefined) delete added[name];
      }
      if (fieldNames(added).length > 0) add(added);
      for (const { key, backup, eligible } of taken) {
        const names = fieldNames(eligible);
        restored.set(key, {
          fields: eligible,
          versions: Object.fromEntries(names.map((name) => [name, versions[name]])),
          marks: Object.fromEntries(names.map((name) => [name, markOf(backup, name)])),
        });
      }
      return { ...fields, ...held };
    },
    /** The board has been deleted: nothing of it is sent or kept any more. */
    discard(): void {
      discarded = true;
      clearTimer();
      pending = null;
      if (inflight) inflight.handedOff = true;
      for (const key of backupKeys(deps.storage, boardId)) {
        removeBackup(deps.storage, key);
        removeBackup(deps.storage, `${RESTORED_PREFIX}${key}`);
      }
    },
  };
}

export type BoardSave = ReturnType<typeof createBoardSave>;

export function createBoardSaves(deps: BoardSaveDeps) {
  const boards = new Map<string, BoardSave>();

  function board(boardId: string): BoardSave {
    let save = boards.get(boardId);
    if (!save) {
      save = createBoardSave(boardId, deps);
      boards.set(boardId, save);
    }
    return save;
  }

  return {
    board,
    /**
     * Reads a board for the editor: sends what is unsaved, then restores backups. The record
     * returned includes every change the server may not have had when it was read.
     */
    async open<T extends ServerTimes>(boardId: string, read: (id: string) => Promise<T>): Promise<T> {
      const save = board(boardId);
      await save.flush();
      const record = await read(boardId);
      const restored = save.recover(record);
      await save.flush();
      return { ...record, ...restored, ...save.unconfirmed() };
    },
    discard(boardId: string): void {
      board(boardId).discard();
      boards.delete(boardId);
    },
    pagehide(): void {
      for (const save of boards.values()) save.pagehide();
    },
    flushAll(): void {
      for (const save of boards.values()) void save.flush();
    },
  };
}
