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

// The editor's items win; server items it does not have are added after them.
function mergeById<T extends LibraryEntry>(current: readonly T[], server: readonly T[]): T[] {
  const ids = new Set(current.map((entry) => entry.id));
  return [...current, ...server.filter((entry) => !entry.id || !ids.has(entry.id))];
}

export function createLibrarySync<T extends LibraryEntry>(deps: LibrarySyncDeps<T>) {
  let loaded = false;
  let disposed = false;
  let warned = false;
  // A change has been made that the server does not have because it was not loaded.
  let unsaved = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let reading: Promise<void> | null = null;
  let readAgain = false;
  // Ids being applied right now: the editor reporting only these is not a user change.
  let applying: Set<string | undefined> | null = null;

  async function save(items: readonly T[]) {
    try {
      await deps.saveItems(items);
    } catch {
      deps.notify('Could not save the library');
    }
  }

  function clearTimer() {
    if (timer === null) return false;
    clearTimeout(timer);
    timer = null;
    return true;
  }

  async function apply(server: readonly T[], options: ApplyOptions = {}) {
    let merged: readonly T[] | null = null;
    try {
      await deps.applyItems((current) => {
        if (disposed) return current;
        let next = server;
        if (!loaded) {
          // A pending save holds a list without the server's items; the merged one replaces it.
          if (clearTimer()) unsaved = true;
          next = merged = mergeById(current, server);
        }
        applying = new Set(next.map((entry) => entry.id));
        return next;
      }, options);
    } finally {
      applying = null;
    }
    if (disposed) return;
    loaded = true;
    warned = false;
    if (merged && unsaved) {
      unsaved = false;
      await save(merged);
    }
  }

  function readFailed() {
    if (disposed) return;
    loaded = false;
    if (warned) return;
    warned = true;
    deps.notify('Could not load the library; your changes are not saved yet');
  }

  async function readAndApply() {
    do {
      readAgain = false;
      try {
        const server = await deps.fetchItems();
        if (disposed) return;
        await apply(server);
      } catch {
        readFailed();
        return;
      }
    } while (readAgain && !disposed);
  }

  // Only one read at a time; callers share the one in flight.
  function read(): Promise<void> {
    reading ??= readAndApply().finally(() => {
      reading = null;
    });
    return reading;
  }

  return {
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
        await apply(server, options);
      } catch {
        // For example an entry the editor cannot take in; a fresh read is filtered by the server.
        await read();
      }
    },

    /** For Excalidraw's onLibraryChange. */
    onChange(items: readonly T[]): void {
      if (applying && items.every((entry) => applying?.has(entry.id))) return;
      if (!loaded) unsaved = true;
      clearTimer();
      timer = setTimeout(() => {
        timer = null;
        // Judged now, not when the timer was set.
        if (loaded) void save(items);
        else if (!disposed) {
          unsaved = true;
          void read();
        }
      }, SAVE_DELAY_MS);
    },

    dispose(): void {
      disposed = true;
    },
  };
}
