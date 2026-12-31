// Three-way merge of a board's content by id: the common base, this window's content and
// the server's. A change of one side is taken; where both changed, this window wins; a
// delete stands unless the other side changed what was deleted. No React or DOM here.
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
function orderOf(local: Items, server: Items, merged: Items): string[] {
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

/**
 * The content of both sides. This window's content, unchanged, when the two sides cannot be
 * merged: another schema, or content that is not understood.
 */
export function mergeBoard(type: BoardType, base: unknown, local: unknown, server: unknown): unknown {
  return type === 'excalidraw' ? mergeDrawing(base, local, server) : mergeStore(base, local, server);
}
