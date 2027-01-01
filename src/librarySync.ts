// Keeps the editor's library and the server's in step. The editor saves its whole list, so
// it may only do that after it has really taken in the server's list ("loaded"). Until
// then a change first reads that list again and merges, so that nothing is lost.
// No React or Excalidraw here: everything outside is passed in.
import { createLibraryBackup } from './libraryBackup.ts';
import type { LibraryBackupOptions, StoredChanges } from './libraryBackup.ts';
import { applyChanges, changesFrom, combineChanges, entryKey, idOf } from './libraryEntries.ts';
import type { LibraryEntry } from './libraryEntries.ts';

export type { LibraryEntry };

/** The server's list and its version, which is null if the server names none. */
export type ServerLibrary<T extends LibraryEntry> = { items: readonly T[]; version: string | null };

export type LibrarySyncDeps<T extends LibraryEntry> = {
  /** Rejects unless the server's list was really read. */
  fetchItems: () => Promise<ServerLibrary<T>>;
  /** Resolves to the new version; rejects with `status` 409 if `baseVersion` is not current. */
  saveItems: (items: readonly T[], baseVersion: string | null) => Promise<string | null>;
  /** Replaces the editor's list with what `update` makes of its current one. */
  applyItems: (update: (current: readonly T[]) => readonly T[], options: ApplyOptions) => Promise<void>;
  notify: (message: string) => void;
  /** Where unconfirmed changes are kept, so that closing the page does not lose them. */
  backup?: LibraryBackupOptions;
};

export type ApplyOptions = { openMenu?: boolean };

const SAVE_DELAY_MS = 400;
// How long after an apply the editor's report of it is still expected.
const ECHO_WINDOW_MS = 500;
// Waits between tries while a change cannot be saved; the last one repeats.
const RETRY_DELAYS_MS = [2000, 5000, 15000, 30000];
// How often in a row a save refused as out of date is repeated without waiting.
const MAX_IMMEDIATE_RETRIES = 3;
const NOT_BACKED_UP = '素材没有备份，请不要关闭页面';

function isConflict(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'status' in error && error.status === 409;
}

function listKey(items: readonly LibraryEntry[]): string {
  return JSON.stringify(items.map(entryKey));
}

// Three-way merge by id. `base` is the server's list as last seen, `current` the editor's.
// What was added or changed here stays; what was deleted here stays deleted; everything
// else follows the server, including its additions and deletions.
function merge<T extends LibraryEntry>(base: readonly T[], current: readonly T[], server: readonly T[]): readonly T[] {
  if (listKey(current) === listKey(base)) return server;
  const before = new Map(base.map((entry) => [idOf(entry), entryKey(entry)]));
  const now = new Map(server.map((entry) => [idOf(entry), entry]));
  const here = new Set(current.map(idOf));
  const kept = current.flatMap((entry) => {
    if (before.get(idOf(entry)) !== entryKey(entry)) return [entry];
    const theirs = now.get(idOf(entry));
    return theirs ? [theirs] : [];
  });
  return [...kept, ...server.filter((entry) => !here.has(idOf(entry)) && !before.has(idOf(entry)))];
}

function sameEntries(a: readonly LibraryEntry[], b: readonly LibraryEntry[]): boolean {
  const keys = (items: readonly LibraryEntry[]) => JSON.stringify(items.map(entryKey).sort());
  return keys(a) === keys(b);
}

// The sync of the open editor, for imports that start outside it.
let openSync: { flush(): Promise<void> } | null = null;

/** Saves what the open editor has not saved yet; rejects if that fails. */
export async function flushLibrary(): Promise<void> {
  await openSync?.flush();
}

// Closed syncs that may still be retrying, until a new one takes over.
const closedSyncs = new Set<{ handOver(): void }>();

export function createLibrarySync<T extends LibraryEntry>(deps: LibrarySyncDeps<T>) {
  // False also when the server's list has a version that is not known here.
  let loaded = false;
  // The version of the server's list that the next save is based on.
  let version: string | null = null;
  // Saves refused as out of date since the last one that went through.
  let conflicts = 0;
  let everLoaded = false;
  let disposed = false;
  // Set once a newer editor has taken over what this one had not saved.
  let handedOver = false;
  let backedUp = false;
  let warned = false;
  // The server's list as the editor last took it in or saved it.
  let base: readonly T[] = [];
  // The editor's list while the server does not have it yet.
  let pending: readonly T[] | null = null;
  // The save in flight. There is only ever one: nothing queues behind it, so that a read
  // that falls due meanwhile can merge before the next save is sent.
  let saving: Promise<boolean> | null = null;
  let saves = 0;
  let edits = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let reading: Promise<void> | null = null;
  let readAgain = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retries = 0;
  let toldSaveFailed = false;
  // The list the editor was last known to hold, and lists it may still report that are not
  // news. It may report an applied list during the apply or later; neither is a user change.
  let shown = listKey([]);
  let echoes: { key: string }[] = [];
  const backup = deps.backup ? createLibraryBackup<T>(deps.backup) : null;
  let toldNotBackedUp = false;
  // The list of the save in flight: the server may have it before it says so.
  let sending: readonly T[] | null = null;
  // What this tab left behind, until a loaded list has taken it in.
  let left = backup?.readOwn() ?? null;
  // Set once the backups have been put on a list from the server.
  let replayed = false;
  // Other tabs' backups that were taken in and that the server has not confirmed yet.
  let taken: StoredChanges<T>[] = [];

  function writeBackup() {
    if (!backup) return;
    const bases = sending === null ? [base] : [base, sending];
    const unsaved = pending === null ? [] : [changesFrom(bases, pending)];
    const changes = combineChanges([...unsaved, ...(left ? [left.changes] : [])]);
    // Once closed, a newer editor may be using the key.
    backedUp = backup.write(changes, { onlyOver: disposed });
    if (backedUp) return;
    if (toldNotBackedUp) return;
    toldNotBackedUp = true;
    deps.notify(NOT_BACKED_UP);
  }

  // Reads the list again without waiting, which then saves on top of it.
  function readNow() {
    if (reading) readAgain = true;
    else void read();
  }

  /** Saves the pending list; resolves to false if that failed. No save may be in flight. */
  function save(): Promise<boolean> {
    const items = pending;
    if (items === null) return Promise.resolve(true);
    saves += 1;
    sending = items;
    const covered = taken;
    saving = (async () => {
      try {
        version = await deps.saveItems(items, version);
        base = items;
        if (pending === items) pending = null;
        clearTaken(covered);
        writeBackup();
        retries = 0;
        conflicts = 0;
        toldSaveFailed = false;
        return true;
      } catch (error) {
        // The server's list may have moved on, so it is read again before the next save.
        loaded = false;
        if (isConflict(error) && conflicts < MAX_IMMEDIATE_RETRIES && !handedOver) {
          conflicts += 1;
          readNow();
          return false;
        }
        if (!toldSaveFailed && !toldNotBackedUp) deps.notify('Could not save the library');
        toldSaveFailed = true;
        retryLater();
        return false;
      } finally {
        saving = null;
        sending = null;
      }
    })();
    return saving;
  }

  function clearTaken(covered: readonly StoredChanges<T>[]) {
    for (const stored of covered) backup?.remove(stored);
    taken = taken.filter((stored) => !covered.includes(stored));
  }

  async function saveFinished() {
    while (saving) await saving;
  }

  function clearTimer() {
    if (timer === null) return;
    clearTimeout(timer);
    timer = null;
  }

  function stopRetrying() {
    if (retryTimer !== null) clearTimeout(retryTimer);
    retryTimer = null;
  }

  function retryLater() {
    if (retryTimer !== null || handedOver || (disposed && !everLoaded)) return;
    const delay = RETRY_DELAYS_MS[Math.min(retries, RETRY_DELAYS_MS.length - 1)];
    retries += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void read();
    }, delay);
  }

  // The editor is gone, so what it had not saved yet is merged and saved without it. An
  // editor that never took in the server's list saves nothing once it is closed.
  async function saveClosed(server: readonly T[], serverVersion: string | null | undefined) {
    if (handedOver || !everLoaded || pending === null) return;
    // Without its version the list cannot be saved on; the read brings both.
    if (serverVersion === undefined) return readNow();
    pending = merge(base, pending, server);
    base = server;
    version = serverVersion;
    await saveFinished();
    await save();
  }

  // `stale` says whether a newer read is due, which then does the saving. `serverVersion` is
  // undefined when the list came without one.
  async function apply(
    server: readonly T[],
    serverVersion: string | null | undefined,
    stale: () => boolean,
    options: ApplyOptions = {},
  ) {
    let next: readonly T[] = server;
    let editsBefore = edits;
    let restored = server;
    const expected: { key: string }[] = [];
    const savesBefore = saves;
    await deps.applyItems((current) => {
      if (disposed) return current;
      editsBefore = edits;
      if (backup && !replayed) {
        // Read only now: one that has been cleared meanwhile must not come back.
        taken = backup.readOthers();
        const found = [...(left ? [left] : []), ...taken];
        restored = applyChanges(server, combineChanges(found.map((stored) => stored.changes)));
      }
      next = merge(base, current, restored);
      const had = listKey(current);
      const key = listKey(next);
      // A change not reported yet is in `next` already; its late report must not replace it.
      if (had !== shown) expected.push({ key: had });
      // While something is unsaved, even a report of the same list would pass for a change.
      if (key !== had || pending !== null) expected.push({ key });
      echoes.push(...expected);
      shown = key;
      return next;
    }, options);
    // A report that has not come by then never will, and must not hide a later change.
    if (expected.length > 0) {
      setTimeout(() => {
        echoes = echoes.filter((echo) => !expected.includes(echo));
      }, ECHO_WINDOW_MS);
    }
    if (disposed) return saveClosed(server, serverVersion);
    loaded = serverVersion !== undefined;
    everLoaded = true;
    replayed = true;
    left = null;
    warned = false;
    stopRetrying();
    // A save started in the meantime is newer than this list.
    if (saves === savesBefore) {
      base = server;
      if (serverVersion !== undefined) version = serverVersion;
    }
    const unsaved = !sameEntries(next, server);
    // A change made in the meantime has its own save coming, with a newer list.
    if (edits === editsBefore) {
      clearTimer();
      pending = unsaved ? next : null;
    }
    if (pending === null) {
      retries = 0;
      conflicts = 0;
    }
    // A list that needs no save already has what the backups held.
    if (!unsaved) clearTaken(taken);
    writeBackup();
    if (!unsaved) return;
    await saveFinished();
    if (stale()) return;
    if (loaded) await save();
    else await read();
  }

  // True while there are changes that only a read can get saved.
  function waiting(): boolean {
    if (pending !== null) return true;
    return !replayed && backup !== null && (left !== null || backup.readOthers().length > 0);
  }

  function readFailed() {
    loaded = false;
    if (disposed ? pending !== null : waiting()) retryLater();
    if (disposed || warned) return;
    warned = true;
    if (toldNotBackedUp) return;
    deps.notify('Could not load the library; your changes are not saved yet');
  }

  async function readAndApply() {
    do {
      readAgain = false;
      try {
        await saveFinished();
        const savesBefore = saves;
        const server = await deps.fetchItems();
        // A list read while a save was starting, or before news of a change, may be old.
        if (saves !== savesBefore || readAgain) readAgain = true;
        else if (disposed) await saveClosed(server.items, server.version);
        else await apply(server.items, server.version, () => readAgain);
      } catch {
        readFailed();
        return;
      }
      // After closing, read on only for as long as something is unsaved.
    } while (readAgain && (!disposed || (everLoaded && pending !== null)));
  }

  // Only one read at a time; callers share the one in flight.
  function read(): Promise<void> {
    reading ??= readAndApply().finally(() => {
      reading = null;
    });
    return reading;
  }

  // A save during a read would overwrite what that read is about to bring in.
  async function saveDue() {
    while (reading || saving) {
      if (reading) {
        await reading;
        // After a failed read the change stays pending for the retry.
        if (!loaded) return;
      } else await saving;
    }
    // Judged now, not when the timer was set.
    if (loaded) await save();
    else if (!disposed) await read();
  }

  /** Saves waiting changes now and waits for saves under way. Rejects if any stay unsaved. */
  async function flush(): Promise<void> {
    const failure = 'Could not save your library changes, so nothing was imported';
    clearTimer();
    while (pending !== null) {
      if (!loaded || reading) {
        await read();
        if (!loaded) throw new Error(failure);
      } else if (saving) {
        // A read may fall due meanwhile, so look again before sending anything.
        await saving;
      } else if (!(await save()) && !reading) {
        // A save refused as out of date has a read under way, which repeats it.
        throw new Error(failure);
      }
      clearTimer();
    }
    await saveFinished();
  }

  const sync = {
    /** The server's list may have changed (first load, library-updated). Never rejects. */
    refresh(): Promise<void> {
      // A read already in flight may be older than this change.
      if (reading) readAgain = true;
      return read();
    },

    /** Applies a complete list that the server has just returned. Never rejects. */
    async replace(server: readonly T[], options: ApplyOptions = {}): Promise<void> {
      if (disposed) return;
      // A read in flight may be older than this list, so read once more after it.
      if (reading) readAgain = true;
      try {
        await saveFinished();
        await apply(server, undefined, () => reading !== null, options);
      } catch {
        // For example an entry the editor cannot take in; a fresh read is filtered by the server.
        await read();
      }
    },

    flush,

    /** For Excalidraw's onLibraryChange. */
    onChange(items: readonly T[]): void {
      const key = listKey(items);
      const echo = echoes.findIndex((expected) => expected.key === key);
      if (echo >= 0) {
        echoes.splice(echo, 1);
        return;
      }
      if (key === shown && pending === null) return;
      shown = key;
      edits += 1;
      pending = items;
      writeBackup();
      clearTimer();
      timer = setTimeout(() => {
        timer = null;
        void saveDue();
      }, SAVE_DELAY_MS);
    },

    dispose(): void {
      disposed = true;
      // What the server's list was read for is still saved after the editor is gone.
      if (!everLoaded || (pending === null && !saving)) stopRetrying();
      if (openSync === sync) openSync = null;
      closedSyncs.add(closed);
    },
  };
  const closed = {
    handOver() {
      // What is not in the backup would be lost with the retries.
      if (!backedUp) return;
      handedOver = true;
      stopRetrying();
    },
  };
  if (backup) {
    for (const other of closedSyncs) other.handOver();
    closedSyncs.clear();
  }
  openSync = sync;
  return sync;
}
