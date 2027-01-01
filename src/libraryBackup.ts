// This tab's copy in the browser's storage of the library changes the server has not
// confirmed. Only the changes are stored, never the whole list.
import { isRecord } from './backupReplay.ts';
import type { BackupStorage } from './backupReplay.ts';
import type { LibraryChanges, LibraryEntry } from './libraryEntries.ts';

export const LIBRARY_BACKUP_PREFIX = 'wb_library_backup:';

export type LibraryBackupOptions = { storage: BackupStorage; tabId: string };

/** A backup as it was read. */
export type StoredChanges<T extends LibraryEntry> = { key: string; text: string; changes: LibraryChanges<T> };

/** Null when the text is not a usable backup. */
function parseChanges<T extends LibraryEntry>(text: string): LibraryChanges<T> | null {
  const value: unknown = JSON.parse(text);
  if (!isRecord(value) || !Array.isArray(value.changed) || !Array.isArray(value.deleted)) return null;
  const changed: unknown[] = value.changed;
  const deleted: unknown[] = value.deleted;
  const isEntry = (entry: unknown): entry is T => isRecord(entry) && typeof entry.id === 'string';
  if (!changed.every(isEntry) || !deleted.every((id) => typeof id === 'string')) return null;
  return { changed, deleted };
}

export function createLibraryBackup<T extends LibraryEntry>({ storage, tabId }: LibraryBackupOptions) {
  const ownKey = `${LIBRARY_BACKUP_PREFIX}${tabId}`;
  // What is under this tab's key, as far as this editor read or wrote it.
  let written: string | null = null;

  /** Null when there is no usable backup under the key; such an entry stays as it is. */
  function read(key: string): StoredChanges<T> | null {
    try {
      const text = storage.getItem(key);
      const changes = text === null ? null : parseChanges<T>(text);
      return text === null || changes === null ? null : { key, text, changes };
    } catch (error) {
      console.warn('A library backup cannot be read', error);
      return null;
    }
  }

  return {
    /** What an earlier page or editor of this tab left behind. */
    readOwn(): StoredChanges<T> | null {
      const own = read(ownKey);
      written = own?.text ?? null;
      return own;
    },

    /** The backups of all other tabs, closed or not. */
    readOthers(): StoredChanges<T>[] {
      const keys: string[] = [];
      try {
        for (let index = 0; index < storage.length; index++) {
          const key = storage.key(index);
          if (key !== null && key !== ownKey && key.startsWith(LIBRARY_BACKUP_PREFIX)) keys.push(key);
        }
      } catch (error) {
        console.warn('Library backups cannot be listed', error);
      }
      return keys.flatMap((key) => read(key) ?? []);
    },

    /**
     * Stores the changes under this tab's key, or removes the key when there are none.
     * With `onlyOver`, an entry that another editor has written since stays. False when
     * the changes could not be stored.
     */
    write(changes: LibraryChanges<T>, { onlyOver = false } = {}): boolean {
      const empty = changes.changed.length === 0 && changes.deleted.length === 0;
      try {
        if ((onlyOver || empty) && storage.getItem(ownKey) !== written) return true;
        if (empty) {
          storage.removeItem(ownKey);
          written = null;
        } else {
          const text = JSON.stringify(changes);
          storage.setItem(ownKey, text);
          written = text;
        }
        return true;
      } catch (error) {
        console.warn('The library changes were not backed up', error);
        return false;
      }
    },

    /** Removes a backup the server now has, unless it was rewritten since it was read. */
    remove({ key, text }: StoredChanges<T>): void {
      try {
        if (storage.getItem(key) === text) storage.removeItem(key);
      } catch (error) {
        console.warn('A library backup was not cleared', error);
      }
    },
  };
}
