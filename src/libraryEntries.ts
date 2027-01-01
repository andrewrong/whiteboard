// What a library list is made of, and what changed between two lists.

export type LibraryEntry = { id?: string };

/** What was added or changed, and the ids of what was deleted. */
export type LibraryChanges<T extends LibraryEntry> = { changed: readonly T[]; deleted: readonly string[] };

type ElementStamp = { id?: unknown; version?: number; versionNonce?: number };

// What makes two copies of an entry the same. The editor fills in defaults and reorders
// keys when it takes an entry in, so elements count only by identity and version.
export function entryKey(entry: LibraryEntry): string {
  const { elements, ...rest } = entry as LibraryEntry & { elements?: readonly ElementStamp[] };
  const fields = Object.entries(rest).sort(([a], [b]) => (a < b ? -1 : 1));
  const stamps = elements?.map((el) => [el.id, el.version ?? 1, el.versionNonce ?? 0]);
  return JSON.stringify([fields, stamps]);
}

export function idOf(entry: LibraryEntry): string {
  return entry.id || entryKey(entry);
}

/** What `current` changed compared with any of the lists the server may have. */
export function changesFrom<T extends LibraryEntry>(bases: readonly (readonly T[])[], current: readonly T[]): LibraryChanges<T> {
  const known = bases.map((base) => new Map(base.map((entry) => [idOf(entry), entryKey(entry)])));
  const here = new Set(current.map(idOf));
  const changed = current.filter((entry) => known.some((base) => base.get(idOf(entry)) !== entryKey(entry)));
  const deleted = new Set(bases.flat().map(idOf).filter((id) => !here.has(id)));
  return { changed, deleted: [...deleted] };
}

/** The changes of all of them together. An entry that any of them kept is not deleted. */
export function combineChanges<T extends LibraryEntry>(all: readonly LibraryChanges<T>[]): LibraryChanges<T> {
  const changed = new Map<string, T>();
  // Of two copies of an entry, the one listed first wins.
  for (const entry of all.flatMap((changes) => changes.changed)) {
    if (!changed.has(idOf(entry))) changed.set(idOf(entry), entry);
  }
  const deleted = new Set(all.flatMap((changes) => changes.deleted).filter((id) => !changed.has(id)));
  return { changed: [...changed.values()], deleted: [...deleted] };
}

/** `list` with the changes made to it; what is new to it goes first, as the editor adds it. */
export function applyChanges<T extends LibraryEntry>(list: readonly T[], changes: LibraryChanges<T>): readonly T[] {
  const changed = new Map(changes.changed.map((entry) => [idOf(entry), entry]));
  const deleted = new Set(changes.deleted);
  const known = new Set(list.map(idOf));
  const added = changes.changed.filter((entry) => !known.has(idOf(entry)));
  const kept = list.filter((entry) => !deleted.has(idOf(entry))).map((entry) => changed.get(idOf(entry)) ?? entry);
  return [...added, ...kept];
}
