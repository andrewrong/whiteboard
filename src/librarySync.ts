// Keeps the editor's library and the server's in step. The editor saves its whole list, so
// it may only do that after it has really taken in the server's list ("loaded"). Until
// then a change first reads that list again and merges, so that nothing is lost.
// No React or Excalidraw here: everything outside is passed in.

export type LibraryEntry = { id?: string };

export type LibrarySyncDeps<T extends LibraryEntry> = {
  /** Rejects unless the server's list was really read. */
  fetchItems: () => Promise<readonly T[]>;
  saveItems: (items: readonly T[]) => Promise<void>;
  /** Replaces the editor's list with what `update` makes of its current one. */
  applyItems: (update: (current: readonly T[]) => readonly T[], options: ApplyOptions) => Promise<void>;
  notify: (message: string) => void;
};

export type ApplyOptions = { openMenu?: boolean };

const SAVE_DELAY_MS = 400;
// How long after an apply the editor's report of it is still expected.
const ECHO_WINDOW_MS = 500;
// Waits between reads while a change cannot be saved; the last one repeats.
const RETRY_DELAYS_MS = [2000, 5000, 15000, 30000];

type ElementStamp = { id?: unknown; version?: number; versionNonce?: number };

// What makes two copies of an entry the same. The editor fills in defaults and reorders
// keys when it takes an entry in, so elements count only by identity and version.
function entryKey(entry: LibraryEntry): string {
  const { elements, ...rest } = entry as LibraryEntry & { elements?: readonly ElementStamp[] };
  const fields = Object.entries(rest).sort(([a], [b]) => (a < b ? -1 : 1));
  const stamps = elements?.map((el) => [el.id, el.version ?? 1, el.versionNonce ?? 0]);
  return JSON.stringify([fields, stamps]);
}

function listKey(items: readonly LibraryEntry[]): string {
  return JSON.stringify(items.map(entryKey));
}

// Three-way merge by id. `base` is the server's list as last seen, `current` the editor's.
// What was added or changed here stays; what was deleted here stays deleted; everything
// else follows the server, including its additions and deletions.
function merge<T extends LibraryEntry>(base: readonly T[], current: readonly T[], server: readonly T[]): readonly T[] {
  if (listKey(current) === listKey(base)) return server;
  const idOf = (entry: T) => entry.id || entryKey(entry);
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

export function createLibrarySync<T extends LibraryEntry>(deps: LibrarySyncDeps<T>) {
  let loaded = false;
  let everLoaded = false;
  let disposed = false;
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
  // The list the editor was last known to hold, and lists it may still report that are not
  // news. It may report an applied list during the apply or later; neither is a user change.
  let shown = listKey([]);
  let echoes: { key: string }[] = [];

  /** Saves the pending list; resolves to false if that failed. No save may be in flight. */
  function save(): Promise<boolean> {
    const items = pending;
    if (items === null) return Promise.resolve(true);
    saves += 1;
    saving = (async () => {
      try {
        await deps.saveItems(items);
        base = items;
        if (pending === items) pending = null;
        return true;
      } catch {
        deps.notify('Could not save the library');
        return false;
      } finally {
        saving = null;
      }
    })();
    return saving;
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
    retries = 0;
  }

  function retryLater() {
    if (retryTimer !== null) return;
    const delay = RETRY_DELAYS_MS[Math.min(retries, RETRY_DELAYS_MS.length - 1)];
    retries += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void read();
    }, delay);
  }

  // The editor is gone, so what it had not saved yet is merged and saved without it. An
  // editor that never took in the server's list saves nothing once it is closed.
  async function saveClosed(server: readonly T[]) {
    if (!everLoaded || pending === null) return;
    pending = merge(base, pending, server);
    base = server;
    await saveFinished();
    await save();
  }

  // `stale` says whether a newer read is due, which then does the saving.
  async function apply(server: readonly T[], stale: () => boolean, options: ApplyOptions = {}) {
    let next: readonly T[] = server;
    let editsBefore = edits;
    const expected: { key: string }[] = [];
    const savesBefore = saves;
    await deps.applyItems((current) => {
      if (disposed) return current;
      editsBefore = edits;
      next = merge(base, current, server);
      const had = listKey(current);
      const key = listKey(next);
      // A change not reported yet is in `next` already; its late report must not replace it.
      if (had !== shown) expected.push({ key: had });
      if (key !== had) expected.push({ key });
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
    if (disposed) return saveClosed(server);
    loaded = true;
    everLoaded = true;
    warned = false;
    stopRetrying();
    // A save started in the meantime is newer than this list.
    if (saves === savesBefore) base = server;
    const unsaved = !sameEntries(next, server);
    // A change made in the meantime has its own save coming, with a newer list.
    if (edits === editsBefore) {
      clearTimer();
      pending = unsaved ? next : null;
    }
    if (!unsaved) return;
    await saveFinished();
    if (!stale()) await save();
  }

  function readFailed() {
    loaded = false;
    if (disposed) return;
    if (pending !== null) retryLater();
    if (warned) return;
    warned = true;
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
        else if (disposed) await saveClosed(server);
        else await apply(server, () => readAgain);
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
      } else if (!(await save())) {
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
        await apply(server, () => reading !== null, options);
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
      clearTimer();
      timer = setTimeout(() => {
        timer = null;
        void saveDue();
      }, SAVE_DELAY_MS);
    },

    dispose(): void {
      disposed = true;
      stopRetrying();
      if (openSync === sync) openSync = null;
    },
  };
  openSync = sync;
  return sync;
}
