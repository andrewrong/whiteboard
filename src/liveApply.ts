// Takes another window's live messages into this one without touching what this window has
// not saved. No React or DOM here.
import { orderOf } from './boardMerge.ts';
import type { Tombstone } from './boardMerge.ts';
import type { BoardEdit } from './boardSave.ts';
import type { SceneElement } from './sceneBroadcast.ts';

/** Stands among the unsaved ids for the background colour of an Excalidraw board. */
export const BACKGROUND_ID = 'appState:background';

/** Of two states of one element the higher version counts, of equal ones the lower nonce. */
function isNewer(a: SceneElement, b: SceneElement): boolean {
  const [one, other] = [a.version ?? 0, b.version ?? 0];
  return one > other || (one === other && (a.versionNonce ?? 0) < (b.versionNonce ?? 0));
}

/**
 * This window's elements, deleted ones included, with those of a live message taken element
 * by element. What the message leaves out stays.
 */
export function applyElements<E extends SceneElement>(
  local: readonly E[],
  incoming: readonly E[],
  unsaved: ReadonlySet<string>
): E[] {
  const mine = new Map(local.map((element) => [element.id, element]));
  const theirs = new Map(incoming.map((element) => [element.id, element]));
  const merged = new Map(mine);
  for (const [id, element] of theirs) {
    const own = mine.get(id);
    if (!unsaved.has(id) && (!own || isNewer(element, own))) merged.set(id, element);
  }
  return orderOf(mine, theirs, merged).map((id) => merged.get(id)!);
}

/** A tldraw diff without the records this window has not saved. */
export function applyDiff<R extends { id: string }, I extends string>(
  toPut: readonly R[],
  toRemove: readonly I[],
  unsaved: ReadonlySet<string>
): { toPut: R[]; toRemove: I[] } {
  return {
    toPut: toPut.filter((record) => !unsaved.has(record.id)),
    toRemove: toRemove.filter((id) => !unsaved.has(id)),
  };
}

/** The parts of Excalidraw's app state that name an unfinished element. */
export type ElementsInHandState = {
  draggingElement?: SceneElement | null;
  resizingElement?: SceneElement | null;
  /** A text being typed. */
  editingElement?: SceneElement | null;
  /** A line or arrow drawn click by click: no pointer is down between the clicks. */
  multiElement?: SceneElement | null;
};

/** The elements the user is drawing or editing this moment. */
export function elementsInHand(state: ElementsInHandState): SceneElement[] {
  const held = [state.draggingElement, state.resizingElement, state.editingElement, state.multiElement];
  return held.filter((element): element is SceneElement => Boolean(element));
}

/** Tells which Excalidraw elements the user has changed, from one scene to the next. */
export function createEditTracker(initial: readonly SceneElement[], initialBackground: string) {
  const stateOf = (element: SceneElement) => `${element.version}:${element.versionNonce}`;
  const known = new Map(initial.map((element) => [element.id, stateOf(element)]));
  let background = initialBackground;
  return {
    /** The user's scene now, deleted elements included: what differs from the last one. */
    edited(elements: readonly SceneElement[], nextBackground: string): BoardEdit {
      const ids: string[] = [];
      const deleted: Tombstone[] = [];
      for (const element of elements) {
        if (known.get(element.id) === stateOf(element)) continue;
        known.set(element.id, stateOf(element));
        ids.push(element.id);
        if (element.isDeleted) deleted.push({ id: element.id, version: element.version });
      }
      if (nextBackground !== background) ids.push(BACKGROUND_ID);
      background = nextBackground;
      return { ids, deleted };
    },
    /** A scene from elsewhere is shown now: none of it is the user's doing. */
    applied(elements: readonly SceneElement[], nextBackground: string): void {
      for (const element of elements) known.set(element.id, stateOf(element));
      background = nextBackground;
    },
  };
}
