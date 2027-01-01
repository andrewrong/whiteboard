// Three-way merge of a board's content by id: the common base, this window's content and
// the server's. A change of one side is taken; where both changed, this window wins; a
// delete stands unless the other side changed what was deleted. What this window is known to
// have deleted is not taken from the server, also when the base never had it. No React or
// DOM here.
import { isRecord, sameJson } from './backupReplay.ts';
import type { BoardType } from './types.ts';

type Item = Record<string, unknown>;
type Items = Map<string, Item>;
type Same = (a: Item | undefined, b: Item | undefined) => boolean;

/** `undefined` stands for a deleted or never present value. */
function pick<T>(base: T, local: T, server: T, same: (a: T, b: T) => boolean): T {
  if (same(local, server)) return local;
  if (same(local, base)) return server;
  if (same(server, base)) return local;
  return local === undefined ? server : local;
}

function mergeItems(base: Items, local: Items, server: Items, same: Same = sameJson): Items {
  const merged: Items = new Map();
  for (const id of new Set([...local.keys(), ...server.keys()])) {
    const item = pick(base.get(id), local.get(id), server.get(id), same);
    if (item) merged.set(id, item);
  }
  return merged;
}

/** Excalidraw gives every change of an element a new version. */
const sameElement: Same = (a, b) =>
  a && b && typeof a.version === 'number' ? a.version === b.version && a.versionNonce === b.versionNonce : sameJson(a, b);

/** Null when this is not a map of objects. */
function itemsOf(value: unknown): Items | null {
  if (!isRecord(value)) return null;
  const items: Items = new Map();
  for (const [id, item] of Object.entries(value)) {
    if (!isRecord(item)) return null;
    items.set(id, item);
  }
  return items;
}

type Drawing = { elements: Items; files: Items; background: unknown };

/** Null when this is not an Excalidraw board's content. No content is an empty drawing. */
function drawingOf(data: unknown): Drawing | null {
  if (data === null || data === undefined) return { elements: new Map(), files: new Map(), background: undefined };
  if (!isRecord(data) || !Array.isArray(data.elements)) return null;
  const elements: Items = new Map();
  for (const element of data.elements) {
    if (!isRecord(element) || typeof element.id !== 'string') return null;
    if (!element.isDeleted) elements.set(element.id, element);
  }
  const files = itemsOf(data.files ?? {});
  if (!files) return null;
  const background = isRecord(data.appState) ? data.appState.viewBackgroundColor : undefined;
  return { elements, files, background };
}

/** This window's order, with each id only the server has behind the one it follows there. */
export function orderOf(local: Items, server: Items, merged: Items): string[] {
  const order = [...local.keys()].filter((id) => merged.has(id));
  let after = -1;
  for (const id of server.keys()) {
    if (!merged.has(id)) continue;
    const at = order.indexOf(id);
    if (at >= 0) after = at;
    else order.splice(++after, 0, id);
  }
  return order;
}

function mergeDrawing(base: unknown, local: unknown, server: unknown): unknown {
  const mine = drawingOf(local);
  const theirs = drawingOf(server);
  if (!mine || !theirs) return local;
  const common = drawingOf(base) ?? drawingOf(null)!;
  const elements = mergeItems(common.elements, mine.elements, theirs.elements, sameElement);
  const files = mergeItems(common.files, mine.files, theirs.files);
  // An element that survived needs its file, whichever side still has it.
  for (const { fileId } of elements.values()) {
    if (typeof fileId !== 'string' || files.has(fileId)) continue;
    const file = mine.files.get(fileId) ?? theirs.files.get(fileId) ?? common.files.get(fileId);
    if (file) files.set(fileId, file);
  }
  const background = pick(common.background, mine.background, theirs.background, Object.is);
  return {
    elements: orderOf(mine.elements, theirs.elements, elements).map((id) => elements.get(id)),
    appState: { viewBackgroundColor: background ?? '#FFFFFF' },
    files: Object.fromEntries(files),
  };
}

type Snapshot = { records: Items; schema: unknown };

function snapshotOf(data: unknown): Snapshot | null {
  if (!isRecord(data) || !isRecord(data.schema)) return null;
  const records = itemsOf(data.store);
  return records && { records, schema: data.schema };
}

/** Brings back what the merged records refer to, and drops what refers to nothing. */
function repair(records: Items, sources: Items[]): void {
  const find = (id: unknown): boolean => {
    if (typeof id !== 'string') return false;
    if (records.has(id)) return true;
    const found = sources.map((source) => source.get(id)).find((record) => record !== undefined);
    if (found) records.set(id, found);
    return found !== undefined;
  };
  // A Map's iteration also visits what is added during it: a parent's own parent follows.
  for (const [id, record] of records) {
    if (record.typeName !== 'shape') continue;
    if (!find(record.parentId)) records.delete(id);
    else if (isRecord(record.props) && typeof record.props.assetId === 'string') find(record.props.assetId);
  }
  // Children of a dropped shape.
  for (let dropped = true; dropped; ) {
    dropped = false;
    for (const [id, record] of records) {
      if (record.typeName !== 'shape' || records.has(String(record.parentId))) continue;
      records.delete(id);
      dropped = true;
    }
  }
  for (const [id, record] of records) {
    if (record.typeName !== 'binding') continue;
    if (!records.has(String(record.fromId)) || !records.has(String(record.toId))) records.delete(id);
  }
}

/** True when a record is its own ancestor. */
function hasParentCycle(records: Items): boolean {
  return [...records.keys()].some((id) => {
    const seen = new Set<string>();
    let current: unknown = id;
    while (typeof current === 'string') {
      if (seen.has(current)) return true;
      seen.add(current);
      current = records.get(current)?.parentId;
    }
    return false;
  });
}

function mergeStore(base: unknown, local: unknown, server: unknown): unknown {
  const mine = snapshotOf(local);
  const theirs = snapshotOf(server);
  if (!mine || !theirs || !sameJson(mine.schema, theirs.schema)) return local;
  const common = snapshotOf(base)?.records ?? new Map();
  const records = mergeItems(common, mine.records, theirs.records);
  repair(records, [mine.records, theirs.records, common]);
  if (hasParentCycle(records)) return local;
  return { store: Object.fromEntries(records), schema: mine.schema };
}

/** True when two saved contents hold the same; the layering of Excalidraw elements aside. */
export function sameContent(type: BoardType, a: unknown, b: unknown): boolean {
  // As they arrive at the server: without keys that have no value.
  const [left, right] = [a, b].map((data) => JSON.parse(JSON.stringify(data ?? null)) as unknown);
  if (type !== 'excalidraw') return sameJson(left, right);
  const one = drawingOf(left);
  const other = drawingOf(right);
  if (!one || !other) return sameJson(left, right);
  const same = (x: Items, y: Items, equal: Same) => x.size === y.size && [...x].every(([id, item]) => equal(item, y.get(id)));
  return (
    same(one.elements, other.elements, sameElement) &&
    same(one.files, other.files, sameJson) &&
    (one.background ?? '#FFFFFF') === (other.background ?? '#FFFFFF')
  );
}

/** Something this window deleted: an Excalidraw element with its version, or a tldraw id. */
export type Tombstone = { id: string; version?: number };

/** The records of a tldraw content that another one no longer has; none for other content. */
export function removedRecords(before: unknown, after: unknown): string[] {
  const old = snapshotOf(before)?.records;
  const next = snapshotOf(after)?.records;
  return old && next ? [...old.keys()].filter((id) => !next.has(id)) : [];
}

function tombstonesIn(data: unknown): Tombstone[] {
  if (!isRecord(data) || !Array.isArray(data.elements)) return [];
  return data.elements.filter((element): element is Tombstone => isRecord(element) && element.isDeleted === true);
}

/**
 * The server's content without what this window has deleted; `server` itself when that hides
 * nothing. An Excalidraw element changed after the deletion, so with a higher version, stays.
 * A tldraw record has no version: one the base has is left to the merge.
 */
export function withoutDeleted(
  type: BoardType,
  server: unknown,
  deleted: readonly Tombstone[],
  base: unknown,
  local: unknown
): unknown {
  if (type === 'excalidraw') {
    const mine = drawingOf(local);
    if (!mine || !isRecord(server) || !Array.isArray(server.elements)) return server;
    const versions = new Map<unknown, number>();
    for (const { id, version = Infinity } of [...deleted, ...tombstonesIn(local)]) {
      // Back on the canvas, by an undo.
      if (!mine.elements.has(id)) versions.set(id, Math.max(version, versions.get(id) ?? 0));
    }
    const elements = server.elements.filter((element) => {
      const version = isRecord(element) ? versions.get(element.id) : undefined;
      return version === undefined || (isRecord(element) && Number(element.version) > version);
    });
    return elements.length === server.elements.length ? server : { ...server, elements };
  }
  const theirs = snapshotOf(server);
  const mine = snapshotOf(local);
  if (!theirs || !mine) return server;
  const common = snapshotOf(base)?.records;
  const hidden = deleted.filter(({ id }) => theirs.records.has(id) && !mine.records.has(id) && !common?.has(id));
  if (hidden.length === 0) return server;
  for (const { id } of hidden) theirs.records.delete(id);
  return { store: Object.fromEntries(theirs.records), schema: theirs.schema };
}

/**
 * The content of both sides. This window's content, unchanged, when the two sides cannot be
 * merged: another schema, or content that is not understood.
 */
export function mergeBoard(
  type: BoardType,
  base: unknown,
  local: unknown,
  server: unknown,
  deleted: readonly Tombstone[] = []
): unknown {
  const theirs = withoutDeleted(type, server, deleted, base, local);
  return type === 'excalidraw' ? mergeDrawing(base, local, theirs) : mergeStore(base, local, theirs);
}
