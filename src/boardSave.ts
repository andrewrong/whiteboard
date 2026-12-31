// Saves a board's changes, one request at a time. A change counts as saved only when the
// server has confirmed it. No React or DOM here: everything outside is passed in.
import { BACKUP_PREFIX, backupKeys, fieldNames, isRecord, parseFields } from './backupReplay.ts';
import type { BackupStorage, BoardFields } from './backupReplay.ts';
import type { BoardMeta, SaveStatus } from './types.ts';

export type { BackupStorage, BoardFields };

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
// Older versions noted here which parts of a backup the server had confirmed.
const RESTORED_PREFIX = 'wb_restored_';
const BACKUP_FAILED = '改动太大，无法在本机备份，请等保存完成再关闭';

// The server's times of a record: of the whole of it, and of its content alone.
type ServerTimes = { updatedAt: number; contentUpdatedAt?: number };
type Backup = { savedAt: number; baseUpdatedAt: number; baseContentUpdatedAt: number; payload: BoardFields };
// Each change of a field gets a higher number, to tell which value a request or backup holds.
type Field = keyof BoardFields;
type Versions = Partial<Record<Field, number>>;
type Request = { fields: BoardFields; versions: Versions; handedOff: boolean };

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
  // The entry this page last wrote under backupKey. Anything else there was left by an
  // earlier load of the tab, or changed by a replay: it waits for a replay of its own.
  let written: string | null = null;
  let warned = false;
  let discarded = false;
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

  /** False when the entry under backupKey is not this page's, or cannot be read. */
  function ownsBackup(): boolean {
    try {
      return written !== null && deps.storage.getItem(backupKey) === written;
    } catch (error) {
      console.warn('The backup cannot be read', error);
      return false;
    }
  }

  /** Moves an entry this page did not write out of the way, unchanged. */
  function setAsideOthers() {
    const raw = deps.storage.getItem(backupKey);
    if (raw === null || raw === written) return;
    deps.storage.setItem(`${backupKey}:${deps.now()}`, raw);
    deps.storage.removeItem(backupKey);
  }

  function writeBackup() {
    const payload = unconfirmed();
    if (!payload) return;
    try {
      setAsideOthers();
      const old = readBackup(deps.storage, backupKey);
      // Content that only the old backup has stays based on what it was based on, also when
      // a title or the grid is added to it.
      const keepsOld = old !== null && old.payload.data !== undefined && payload.data === undefined;
      const backup: Backup = {
        savedAt: keepsOld ? old.savedAt : deps.now(),
        baseUpdatedAt: keepsOld ? old.baseUpdatedAt : baseUpdatedAt,
        baseContentUpdatedAt: keepsOld ? old.baseContentUpdatedAt : baseContentUpdatedAt,
        payload: { ...old?.payload, ...payload },
      };
      const entry = JSON.stringify(backup);
      deps.storage.setItem(backupKey, entry);
      written = entry;
    } catch (error) {
      console.warn('The changes were not backed up', error);
      if (!warned && deps.isVisible()) {
        warned = true;
        deps.notify(BACKUP_FAILED);
      }
      return;
    }
    warned = false;
    for (const name of fieldNames(payload)) backedUp[name] = versions[name];
  }

  /** Removes from this page's backup what a confirmed request has covered. */
  function clearBackup(sent: Versions) {
    if (!ownsBackup()) return;
    const backup = readBackup(deps.storage, backupKey);
    if (!backup) return;
    const rest: BoardFields = { ...backup.payload };
    for (const name of fieldNames(backup.payload)) {
      if (covers(sent, backedUp, name)) delete rest[name];
    }
    // Newer content than the content just confirmed is now based on that.
    const base = sent.data === undefined ? {} : { baseUpdatedAt, baseContentUpdatedAt };
    try {
      if (fieldNames(rest).length === 0) {
        deps.storage.removeItem(backupKey);
        written = null;
      } else {
        const entry = JSON.stringify({ ...backup, ...base, payload: rest });
        deps.storage.setItem(backupKey, entry);
        written = entry;
      }
    } catch (error) {
      // The covered content stays, and a replay compares it with the server's.
      console.warn('The backup was not cleared', error);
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
        // A backup from a failed save must not fall behind what is being sent.
        if (ownsBackup()) writeBackup();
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
    /** The record just read: later changes are based on it, unless some are still unsaved. */
    basedOn(record: ServerTimes): void {
      if (!unconfirmed()) rebase(record);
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
  // The last open with a replay, by board.
  const replays = new Map<string, Promise<void>>();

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
     * Reads a board for the editor: sends what is unsaved, then has `replay` deal with the
     * backups, unless changes of this page are still unsaved. The record returned includes
     * those. One replay of a board runs at a time, so that two opens do not make two copies.
     */
    open<T extends ServerTimes>(
      boardId: string,
      read: (id: string) => Promise<T>,
      replay?: (record: T) => Promise<T>
    ): Promise<T> {
      const load = async (): Promise<T> => {
        const save = board(boardId);
        await save.flush();
        let record = await read(boardId);
        if (replay && !save.unconfirmed()) {
          try {
            record = await replay(record);
          } catch (error) {
            console.warn('The backups were not replayed', error);
          }
        }
        save.basedOn(record);
        // What the record may be missing stays shown, even once a retry has confirmed it.
        const held = save.unconfirmed();
        await save.flush();
        return { ...record, ...held, ...save.unconfirmed() };
      };
      if (!replay) return load();
      const turn = (replays.get(boardId) ?? Promise.resolve()).then(load);
      replays.set(
        boardId,
        turn.then(
          () => {},
          () => {} // the caller gets the failure through `turn`
        )
      );
      return turn;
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
