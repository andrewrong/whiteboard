// Saves a board's changes, one request at a time. A change counts as saved only when the
// server has confirmed it. No React or DOM here: everything outside is passed in.
import { BACKUP_PREFIX, backupKeys, fieldNames, isRecord, parseFields, parseSaveNumber, writeToCopy } from './backupReplay.ts';
import type { BackupStorage, BoardFields, SaveNumber } from './backupReplay.ts';
import { mergeBoard, removedRecords, sameContent, withoutDeleted } from './boardMerge.ts';
import type { Tombstone } from './boardMerge.ts';
import type { BoardContent } from './reconnectSync.ts';
import type { BoardMeta, BoardType, SaveStatus } from './types.ts';

export type { BackupStorage, BoardFields };

/** A request body. One with `data` says which save of this page it is. */
export type SavePayload = BoardFields & { save?: SaveNumber; baseRev?: number };

/** The board after a save, and the version the save itself produced, now or when first received. */
export type SavedBoard = BoardMeta & { savedRev?: number };

export type BoardSaveDeps = {
  /** Identifies this browser tab; every tab has its own backups. */
  tabId: string;
  /** Resolves only when the server has confirmed the save. */
  send: (boardId: string, payload: SavePayload, options?: { keepalive: boolean }) => Promise<SavedBoard>;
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
  /** True while content of the board must not be sent: the server's has to be read first. */
  holds?: (boardId: string) => boolean;
  /** The board was deleted elsewhere. */
  onDeleted?: (boardId: string) => void;
  /** The content of the board an editor shows, if one does. */
  content?: (boardId: string) => BoardContent | null;
  /** The server has content newer than what this window saved: it is to be read. */
  behind?: (boardId: string, contentRev: number) => void;
};

export type CreateBoard = (type: BoardType, title?: string) => Promise<BoardMeta>;

/** What the user changed: the ids, and of those the deleted ones. */
export type BoardEdit = { ids: readonly string[]; deleted: readonly Tombstone[] };

/** The server's record of a board, as much as merging it needs. */
export type ServerRecord = ServerTimes & { type?: BoardType; data?: unknown; recentSaves?: SaveNumber[] };

/** The server's content as this page last loaded, saved or applied it. */
export type SeenContent = { data: unknown; contentUpdatedAt: number; contentRev?: number };

const SAVE_DELAY_MS = 750;
// Browsers allow about 64 KiB for beacons and for requests kept alive.
const UNLOAD_LIMIT_BYTES = 60_000;
// Older versions noted here which parts of a backup the server had confirmed.
const RESTORED_PREFIX = 'wb_restored_';
const BACKUP_FAILED = '改动太大，无法在本机备份，请等保存完成再关闭';
// Content of more characters than this may not fit in the browser's storage, nor finish
// saving while the page closes.
const LARGE_CONTENT_CHARS = 4_000_000;
const LARGE_CONTENT = '画板较大，请等保存完成再关闭';
// A save refused because the server has newer content is merged and sent again this often in
// a row; after that it waits, a random moment longer so that windows do not stay in step.
const CONFLICT_RETRIES = 3;
const CONFLICT_WAIT_MS = 2000;
const CONFLICT_SPREAD_MS = 1000;
// Saves sent without a confirmation that are remembered, the newest ones.
const REMEMBERED_SAVES = 4;

// The server's times of a record: of the whole of it, and of its content alone.
type ServerTimes = { updatedAt: number; contentUpdatedAt?: number; contentRev?: number };
type Backup = {
  savedAt: number;
  baseUpdatedAt: number;
  baseContentUpdatedAt: number;
  baseRev?: number;
  payload: BoardFields;
  /** What a new board made from this backup needs: the board's type and title. */
  type?: BoardType;
  title?: string;
  /** The number of the content in `payload`. */
  save?: SaveNumber;
  /** The new board a try to save this made. */
  copyId?: string;
};
// Each change of a field gets a higher number, to tell which value a request or backup holds.
type Field = keyof BoardFields;
type Versions = Partial<Record<Field, number>>;
type Request = { fields: BoardFields; versions: Versions };

/** Null when there is no readable backup under this key. */
function readBackup(storage: BackupStorage, key: string): Backup | null {
  try {
    const value: unknown = JSON.parse(storage.getItem(key) ?? 'null');
    if (!isRecord(value) || typeof value.savedAt !== 'number' || !isRecord(value.payload)) return null;
    const baseUpdatedAt = typeof value.baseUpdatedAt === 'number' ? value.baseUpdatedAt : 0;
    const baseContentUpdatedAt =
      typeof value.baseContentUpdatedAt === 'number' ? value.baseContentUpdatedAt : baseUpdatedAt;
    const payload = parseFields(value.payload);
    const save = parseSaveNumber(value.save);
    const baseRev = typeof value.baseRev === 'number' ? value.baseRev : undefined;
    const type = value.type === 'tldraw' || value.type === 'excalidraw' ? value.type : undefined;
    const title = typeof value.title === 'string' ? value.title : undefined;
    const copyId = typeof value.copyId === 'string' ? value.copyId : undefined;
    return { savedAt: value.savedAt, baseUpdatedAt, baseContentUpdatedAt, baseRev, payload, type, title, save, copyId };
  } catch {
    // Storage is unavailable or the entry is damaged: nothing can be restored from it.
    return null;
  }
}

/** A backup with content that a new board can be made from. */
export type Leftover = {
  boardId: string;
  key: string;
  /** What is stored under `key`. */
  text: string;
  type: BoardType;
  title?: string;
  fields: BoardFields;
  copyId?: string;
};

/** The type of board that content is of, for backups that do not say. */
function typeOfContent(data: unknown): BoardType | undefined {
  if (!isRecord(data)) return undefined;
  if (Array.isArray(data.elements)) return 'excalidraw';
  return isRecord(data.store) || isRecord(data.schema) ? 'tldraw' : undefined;
}

/** The newest backup of a board that holds content and tells its type. */
function latestLeftover(storage: BackupStorage, boardId: string): Leftover | null {
  let latest: Leftover | null = null;
  let latestAt = -Infinity;
  for (const key of backupKeys(storage, boardId)) {
    const backup = readBackup(storage, key);
    if (!backup || backup.savedAt <= latestAt || backup.payload.data === undefined) continue;
    const type = backup.type ?? typeOfContent(backup.payload.data);
    if (!type) continue;
    const title = backup.payload.title ?? backup.title;
    const fields = title === undefined ? backup.payload : { ...backup.payload, title };
    // Listed and read above, so storage can be read.
    const text = storage.getItem(key) ?? '';
    latest = { boardId, key, text, type, title, fields, copyId: backup.copyId };
    latestAt = backup.savedAt;
  }
  return latest;
}

function removeBackup(storage: BackupStorage, key: string) {
  try {
    storage.removeItem(key);
  } catch {
    // Storage is unavailable; the entry is looked at again when the board is next opened.
  }
}

/** Unique enough among the page loads that save one board; the server takes [a-zA-Z0-9_-]. */
function newSession(): string {
  // Not crypto.randomUUID: the app is also served over plain HTTP.
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10).padEnd(8, '0')}`;
}

function fitsUnload(body: string): boolean {
  return new TextEncoder().encode(body).length <= UNLOAD_LIMIT_BYTES;
}

function createBoardSave(boardId: string, deps: BoardSaveDeps) {
  // Changes not sent yet, or sent and failed.
  let pending: BoardFields | null = null;
  let timer: number | null = null;
  let inflight: Request | null = null;
  // The server's times that the unsaved changes are based on.
  let baseUpdatedAt = 0;
  let baseContentUpdatedAt = 0;
  // The version of the content they are based on, once the server has told it.
  let baseRev: number | undefined;
  // Saves refused in a row.
  let conflicts = 0;
  const backupKey = `${BACKUP_PREFIX}${boardId}:${deps.tabId}`;
  let version = 0;
  const versions: Versions = {};
  // Saves of content are numbered within one open of the board.
  let session = newSession();
  let seq = 0;
  let numbered: { version: number; save: SaveNumber } | null = null;
  // What this page wrote to the backup. A field left by an earlier page has no number.
  const backedUp: Versions = {};
  // The entry this page last wrote under backupKey. Anything else there was left by an
  // earlier load of the tab, or changed by a replay: it waits for a replay of its own.
  let written: string | null = null;
  // Each notice is given once for one open of the board.
  let toldBackupFailed = false;
  let toldLarge = false;
  // A backup failed while the page was hidden, and the user has not been told.
  let owesBackupNotice = false;
  let discarded = false;
  let seen: SeenContent | undefined;
  // Content sent, by PUT or beacon, that the server may have without having said so.
  let unanswered: { seq: number; data: unknown }[] = [];
  // What the user deleted since the board was opened.
  const tombstones = new Map<string, Tombstone>();
  // What the user changed and the server has not confirmed, each with the version of the
  // content that first holds the change.
  const edited = new Map<string, number>();
  // Content merged while no editor showed the board: an editor being opened has to show it.
  let mergedUnseen: unknown;
  // This page is deleting the board: what it hears of that is its own doing.
  let deleting = false;
  // The board was deleted elsewhere: nothing is sent to it, and changes are only backed up.
  let gone = false;
  // A backup failed and has not been written since.
  let unwritten = false;
  let boardType: BoardType | undefined;
  let boardTitle: string | undefined;
  // The new board that the content of one that is gone is being saved to.
  let copyId: string | undefined;
  let savingAsNew: Promise<SavedBoard> | null = null;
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
    const sent = inflight?.fields;
    return sent || pending ? { ...sent, ...pending } : null;
  }

  /** The number of this version of the content: the same whenever it is sent or backed up. */
  function numberOf(dataVersion: number): SaveNumber {
    if (numbered?.version !== dataVersion) {
      seq += 1;
      numbered = { version: dataVersion, save: { session, seq } };
    }
    return numbered.save;
  }

  /** `fields` as sent; `sentVersions` tells which content they hold, by default the newest. */
  function numberedPayload(fields: BoardFields, sentVersions: Versions = versions): SavePayload {
    if (fields.data === undefined) return fields;
    const payload: SavePayload = { ...fields, save: numberOf(sentVersions.data ?? 0) };
    if (baseRev !== undefined) payload.baseRev = baseRev;
    return payload;
  }

  function remember({ save, data }: SavePayload) {
    if (!save) return;
    const others = unanswered.filter((sent) => sent.seq !== save.seq);
    unanswered = [...others, { seq: save.seq, data }].slice(-REMEMBERED_SAVES);
  }

  /**
   * The content both this window and `record` come from: what an unanswered save of this
   * window sent, if the record has it, else what was last seen.
   */
  function commonBase(record: ServerRecord): unknown {
    const arrived = unanswered.filter(({ seq }) =>
      record.recentSaves?.some((last) => last.session === session && last.seq === seq)
    );
    if (arrived.length === 0) return seen?.data;
    const latest = arrived.reduce((a, b) => (b.seq > a.seq ? b : a));
    unanswered = unanswered.filter(({ seq }) => seq > latest.seq);
    accepted(latest.data);
    return latest.data;
  }

  /**
   * The server took `data`, made from the content last seen. A tldraw record that it had and
   * `data` does not is deleted there now: if it turns up again, another window has kept a
   * change of it. One the server never had stays hidden.
   */
  function accepted(data: unknown) {
    for (const id of removedRecords(seen?.data, data)) tombstones.delete(id);
  }

  function rebase({ updatedAt, contentUpdatedAt = updatedAt }: ServerTimes) {
    baseUpdatedAt = updatedAt;
    baseContentUpdatedAt = contentUpdatedAt;
  }

  /** `record` holds the content the next save is made from. */
  function see(data: unknown, { updatedAt, contentUpdatedAt = updatedAt, contentRev }: ServerTimes) {
    seen = { data, contentUpdatedAt, contentRev };
    baseRev = contentRev;
  }

  /**
   * Takes the server's newer record into this window: shows its content, merged with what is
   * unsaved, and bases later saves on it. What the server does not have yet is pending after
   * this; the caller sends it.
   */
  function merge(record: ServerRecord, content: BoardContent | null, isTv: boolean) {
    // A change the editor has not reported yet is unsaved too, and would be replaced.
    content?.report?.();
    const unsaved = !isTv && unconfirmed()?.data !== undefined;
    const base = commonBase(record);
    rebase(record);
    see(record.data, record);
    if (record.data === null || record.data === undefined) return;
    const theirs = content ? content.normalize(record.data) : record.data;
    const type = record.type ?? 'tldraw';
    const common = content ? content.normalize(base) : base;
    const local = content ? content.read().data : pending?.data;
    const deleted = isTv ? [] : [...tombstones.values(), ...(content?.deleted?.() ?? [])];
    // Without unsaved changes this window takes the server's, less what it has deleted.
    const kept = unsaved || local === undefined ? theirs : withoutDeleted(type, theirs, deleted, common, local);
    if (!unsaved && kept === theirs) {
      content?.apply(theirs);
      return;
    }
    const merged = unsaved ? mergeBoard(type, common, local, theirs, deleted) : kept;
    const shown = content ? content.apply(merged) : { ...pending, data: merged };
    if (!content) mergedUnseen = merged;
    // Saving what the server has already would set the windows saving back and forth.
    if (sameContent(type, shown.data, theirs)) drop();
    else add({ data: shown.data, pageCount: shown.pageCount, itemCount: shown.itemCount });
  }

  /** Gives up the content waiting to be sent, and its backup: the server has it. */
  function drop() {
    const { data, pageCount, itemCount, ...rest } = pending ?? {};
    pending = fieldNames(rest).length > 0 ? rest : null;
    clearBackup({ data: versions.data, pageCount: versions.pageCount, itemCount: versions.itemCount });
    settle(versions.data ?? 0);
    if (pending || inflight) return;
    clearTimer();
    setStatus('saved');
  }

  /** The server has the content up to this version. */
  function settle(dataVersion: number) {
    for (const [id, changed] of edited) if (changed <= dataVersion) edited.delete(id);
  }

  /** The server has confirmed a save of `data`. */
  function confirmed(data: unknown, meta: SavedBoard) {
    const { savedRev, contentRev } = meta;
    if (savedRev === contentRev) {
      rebase(meta);
      see(data, meta);
      return;
    }
    // Saved again since, by another window: `meta` describes that content, not this one. The
    // next save is made from the version this one produced, and without it from the old one.
    if (savedRev !== undefined) {
      seen = { data, contentUpdatedAt: seen?.contentUpdatedAt ?? 0, contentRev: savedRev };
      baseRev = savedRev;
    }
    if (contentRev !== undefined) deps.behind?.(boardId, contentRev);
  }

  /** Writes the backup and tries again in a while. */
  function retryLater() {
    conflicts = 0;
    writeBackup();
    setStatus('error');
    clearTimer();
    timer = deps.setTimer(() => {
      timer = null;
      void flush();
    }, CONFLICT_WAIT_MS + Math.random() * CONFLICT_SPREAD_MS);
  }

  function held(fields: BoardFields): boolean {
    return fields.data !== undefined && (deps.holds?.(boardId) ?? false);
  }

  function tellBackupFailed() {
    owesBackupNotice = false;
    if (toldBackupFailed) return;
    toldBackupFailed = true;
    deps.notify(BACKUP_FAILED);
  }

  /** Warns ahead that a large board should not be closed before it is saved. */
  function tellIfLarge(data: unknown) {
    if (toldLarge || data === undefined || !deps.isVisible()) return;
    if (JSON.stringify(data).length <= LARGE_CONTENT_CHARS) return;
    toldLarge = true;
    deps.notify(LARGE_CONTENT);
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
    if (!payload || discarded) return;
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
        baseRev: keepsOld ? old.baseRev : baseRev,
        payload: { ...old?.payload, ...payload },
        type: boardType ?? old?.type,
        title: payload.title ?? boardTitle ?? old?.title,
        copyId: copyId ?? old?.copyId,
        save: payload.data === undefined ? old?.save : numberOf(versions.data ?? 0),
      };
      const entry = JSON.stringify(backup);
      deps.storage.setItem(backupKey, entry);
      written = entry;
    } catch (error) {
      console.warn('The changes were not backed up', error);
      unwritten = true;
      if (deps.isVisible()) tellBackupFailed();
      else owesBackupNotice = true;
      return;
    }
    owesBackupNotice = false;
    unwritten = false;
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
    const base = sent.data === undefined ? {} : { baseUpdatedAt, baseContentUpdatedAt, baseRev };
    // The number goes with the content.
    const save = rest.data === undefined ? undefined : backup.save;
    try {
      if (fieldNames(rest).length === 0) {
        deps.storage.removeItem(backupKey);
        written = null;
      } else {
        const entry = JSON.stringify({ ...backup, ...base, save, payload: rest });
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

  /** Sends nothing from now on, and writes no backup. */
  function stop() {
    discarded = true;
    clearTimer();
    pending = null;
  }

  /** The board is gone: what the server has not confirmed stays in a backup on this device. */
  function deleted() {
    if (discarded || deleting || gone) return;
    gone = true;
    clearTimer();
    writeBackup();
    setStatus('gone');
    deps.onDeleted?.(boardId);
  }

  async function writeAsNew(current: BoardFields, create: CreateBoard): Promise<SavedBoard> {
    add(current);
    boardTitle = current.title ?? boardTitle;
    writeBackup();
    const type = boardType;
    if (!type) throw new Error('The type of the board is not known');
    const make = async () => {
      const { id } = await create(type, boardTitle);
      copyId = id;
      writeBackup();
      return id;
    };
    for (;;) {
      let sent = version;
      const meta = await writeToCopy(copyId, make, (id) => {
        sent = version;
        return deps.send(id, { ...unconfirmed() });
      });
      // Changed while it was written: the new board does not have that yet.
      if (version !== sent) continue;
      if (ownsBackup()) removeBackup(deps.storage, backupKey);
      stop();
      return meta;
    }
  }

  /**
   * Writes what the window shows of a board that is gone to a new board of the same type.
   * The backup goes once the server has all of it. One try runs at a time.
   */
  function saveAsNew(current: BoardFields, create: CreateBoard): Promise<SavedBoard> {
    savingAsNew ??= writeAsNew(current, create).finally(() => {
      savingAsNew = null;
    });
    return savingAsNew;
  }

  async function run(): Promise<boolean> {
    // While the debounce timer runs, the newest changes wait for it.
    while (pending && timer === null && !gone) {
      if (held(pending)) {
        writeBackup();
        setStatus('error');
        return false;
      }
      const request: Request = { fields: pending, versions: {} };
      for (const name of fieldNames(pending)) request.versions[name] = versions[name];
      pending = null;
      inflight = request;
      setStatus('saving');
      tellIfLarge(request.fields.data);
      try {
        const payload: SavePayload = numberedPayload(request.fields, request.versions);
        remember(payload);
        const keepalive = !deps.isVisible() && fitsUnload(JSON.stringify(payload));
        const meta = await deps.send(boardId, payload, { keepalive });
        if (discarded) return true;
        // What was confirmed went with the board.
        if (gone) {
          pending = { ...request.fields, ...pending };
          return false;
        }
        conflicts = 0;
        const answered = payload.save?.seq ?? 0;
        unanswered = unanswered.filter(({ seq }) => seq > answered);
        if (request.fields.data === undefined) rebase(meta);
        else {
          settle(request.versions.data ?? 0);
          accepted(request.fields.data);
          confirmed(request.fields.data, meta);
        }
        clearBackup(request.versions);
        deps.onSaved(meta);
      } catch (error) {
        if (discarded) return true;
        pending = { ...request.fields, ...pending };
        if (gone) return false;
        if (isRecord(error) && error.status === 404 && !deleting) {
          deleted();
          return false;
        }
        if (isRecord(error) && error.status === 409 && isRecord(error.board)) {
          inflight = null;
          if (conflicts === CONFLICT_RETRIES) {
            retryLater();
            return false;
          }
          conflicts += 1;
          await deps.content?.(boardId)?.whenIdle();
          if (discarded) return true;
          if (gone) {
            pending = { ...request.fields, ...pending };
            return false;
          }
          // The server answered with its record of the board. A newer one may have been read
          // meanwhile: then the save is just sent again.
          const board = error.board as ServerRecord;
          if ((board.contentRev ?? 0) >= (baseRev ?? 0)) merge(board, deps.content?.(boardId) ?? null, false);
          continue;
        }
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
    if (gone) return running ?? Promise.resolve(false);
    if (!running && pending) {
      running = run().finally(() => {
        running = null;
      });
    }
    return running ?? Promise.resolve(true);
  }

  /** Sends what is pending once the user has stopped for a moment. */
  function schedule() {
    clearTimer();
    timer = deps.setTimer(() => {
      timer = null;
      void flush();
    }, SAVE_DELAY_MS);
    setStatus('saving');
  }

  return {
    change(fields: BoardFields, edit?: BoardEdit): void {
      if (discarded) return;
      // What is changed and not deleted is there again.
      for (const id of edit?.ids ?? []) tombstones.delete(id);
      for (const tombstone of edit?.deleted ?? []) tombstones.set(tombstone.id, tombstone);
      add(fields);
      for (const id of edit?.ids ?? []) edited.set(id, version);
      if (fields.title !== undefined) boardTitle = fields.title;
      if (gone) {
        writeBackup();
        return;
      }
      // A hidden page may be shut down before the timer runs.
      if (!deps.isVisible()) writeBackup();
      schedule();
    },
    flush,
    /** The ids of what the user changed and the server has not confirmed. */
    unsaved: (): ReadonlySet<string> => new Set(edited.keys()),
    /** Another window has these now, so they are not deleted any more. */
    restored(ids: readonly string[]): void {
      for (const id of ids) tombstones.delete(id);
    },
    /** The user is back or the network is: tells what is owed, and sends what is unsaved. */
    resume(): void {
      if (discarded) return;
      const unsaved = unconfirmed();
      if (unsaved && deps.isVisible()) {
        if (owesBackupNotice) tellBackupFailed();
        tellIfLarge(unsaved.data);
      }
      // A request under way may have been cut off while the page was away.
      if (running) void running.then((confirmed) => confirmed || flush());
      else void flush();
    },
    /** The page is hidden and may be shut down without notice. */
    hide(): void {
      // Every change of a board that is gone has been backed up as it came.
      if (gone && !unwritten) return;
      writeBackup();
      void flush();
    },
    /** The record has just been read for the editor. */
    reopened(): void {
      if (unconfirmed()) return;
      session = newSession();
      seq = 0;
      numbered = null;
      unanswered = [];
      tombstones.clear();
      toldBackupFailed = false;
      toldLarge = false;
      owesBackupNotice = false;
    },
    /** The page is closing: a request may not finish any more. */
    pagehide(): void {
      const payload = unconfirmed();
      if (!payload || discarded || (gone && !unwritten)) return;
      writeBackup();
      if (gone) return;
      // The backup is left to a replay, which compares it with the server's content.
      if (held(payload)) return;
      const sent = numberedPayload(payload);
      const body = JSON.stringify(sent);
      // An accepted beacon confirms nothing: the changes stay unsaved, to be sent again
      // if the page comes back.
      if (fitsUnload(body) && deps.beacon(boardId, body)) {
        remember(sent);
        clearTimer();
      } else void flush();
    },
    status: (): SaveStatus => status,
    unconfirmed,
    /** The record just read: later changes are based on it, unless some are still unsaved. */
    basedOn(record: ServerTimes & { type?: BoardType; title?: string; data?: unknown }): void {
      boardType = record.type ?? boardType;
      if (unconfirmed()) return;
      boardTitle = record.title ?? boardTitle;
      rebase(record);
      // A list entry has no content.
      if (record.data !== undefined) see(record.data, record);
    },
    /** The server's newer content, read for the editor: shown, merged, and saved if need be. */
    receive(record: ServerRecord, content: BoardContent, isTv: boolean): void {
      if (gone) return;
      const before = version;
      merge(record, content, isTv);
      if (version !== before) schedule();
    },
    seen: (): SeenContent | undefined => seen,
    /** What was merged without an editor since the last call. */
    takeMerged(): unknown {
      const merged = mergedUnseen;
      mergedUnseen = undefined;
      return merged;
    },
    /** The version of the content later saves are based on. */
    rev: (): number | undefined => baseRev,
    /** Resolves once no request is under way. */
    settled: (): Promise<unknown> => running ?? Promise.resolve(),
    deleted,
    saveAsNew,
    /** This page is about to delete the board, or has failed to. */
    deleting(now: boolean): void {
      deleting = now;
    },
    /** This page has deleted the board: nothing of it is sent or kept any more. */
    discard(): void {
      stop();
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

  // The board object is kept, so that a late word of the deletion finds it discarded.
  function discard(boardId: string): void {
    board(boardId).discard();
  }

  // The new boards made for backups, also where storage cannot take a note of them.
  const copies = new Map<string, string>();
  // The save of a backup under way, by board.
  const savingLeftovers = new Map<string, Promise<SavedBoard>>();

  async function writeLeftover(leftover: Leftover, create: CreateBoard): Promise<SavedBoard> {
    const { key, type, title, fields } = leftover;
    /** False once another tab has rewritten or removed the entry. */
    const isAsRead = () => deps.storage.getItem(key) === leftover.text;
    const make = async () => {
      const { id } = await create(type, title);
      copies.set(key, id);
      try {
        if (isAsRead()) {
          const noted = JSON.stringify({ ...JSON.parse(leftover.text), copyId: id });
          deps.storage.setItem(key, noted);
          // A retry is handed the same leftover.
          leftover.text = noted;
        }
      } catch (error) {
        console.warn('The id of the new board cannot be noted', error);
      }
      return id;
    };
    const meta = await writeToCopy(copies.get(key) ?? leftover.copyId, make, (id) => deps.send(id, fields));
    try {
      if (isAsRead()) deps.storage.removeItem(key);
    } catch (error) {
      console.warn('The backup was not cleared', error);
    }
    return meta;
  }

  return {
    board,
    discard,
    /** What is left on this device of a board that has been deleted. */
    leftover: (boardId: string): Leftover | null => latestLeftover(deps.storage, boardId),
    /** Writes a leftover to a new board and then clears it. One try per board runs at a time. */
    saveLeftover(leftover: Leftover, create: CreateBoard): Promise<SavedBoard> {
      let saving = savingLeftovers.get(leftover.boardId);
      if (!saving) {
        saving = writeLeftover(leftover, create).finally(() => savingLeftovers.delete(leftover.boardId));
        savingLeftovers.set(leftover.boardId, saving);
      }
      return saving;
    },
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
        save.reopened();
        // What the record may be missing stays shown, even once a retry has confirmed it.
        const held = save.unconfirmed();
        save.takeMerged();
        await save.flush();
        const merged = save.takeMerged();
        return { ...record, ...held, ...(merged !== undefined && { data: merged }), ...save.unconfirmed() };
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
    /** Deletes a board for this page. Its backups go with it once `remove` has succeeded. */
    async remove(boardId: string, remove: (id: string) => Promise<void>): Promise<void> {
      const save = board(boardId);
      save.deleting(true);
      try {
        await remove(boardId);
      } catch (error) {
        save.deleting(false);
        throw error;
      }
      discard(boardId);
    },
    hide(): void {
      for (const save of boards.values()) save.hide();
    },
    pagehide(): void {
      for (const save of boards.values()) save.pagehide();
    },
    flushAll(): void {
      for (const save of boards.values()) save.resume();
    },
  };
}
