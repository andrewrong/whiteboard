// Shows content from another window or the server in Excalidraw. No React or DOM here.
import type { SceneElement } from './sceneBroadcast.ts';

export type RemoteScene<E extends SceneElement> = {
  /** The whole scene, deleted elements included. */
  elements: readonly E[];
  appState: { viewBackgroundColor?: string };
};

/** What of Excalidraw's API is used. */
export type SceneApi<E extends SceneElement> = {
  updateScene(scene: RemoteScene<E> & { commitToHistory: boolean }): void;
  getSceneElementsIncludingDeleted(): readonly E[];
  getAppState(): { viewBackgroundColor?: string };
  history: { clear(): void };
};

/** The elements as they are seen: which, in which state, in which order. */
function shownOf(elements: readonly SceneElement[]): string {
  return JSON.stringify(
    elements.filter((element) => !element.isDeleted).map(({ id, version, versionNonce }) => [id, version, versionNonce])
  );
}

/**
 * Updates the scene and, if that changes what is shown, empties the undo history: its entries are whole scenes from before,
 * and undoing to one would remove what came from elsewhere.
 */
export function applyRemoteScene<E extends SceneElement>(api: SceneApi<E>, scene: RemoteScene<E>): void {
  const background = scene.appState.viewBackgroundColor;
  const changed =
    shownOf(scene.elements) !== shownOf(api.getSceneElementsIncludingDeleted()) ||
    (background !== undefined && background !== api.getAppState().viewBackgroundColor);
  // An emptied history needs the new scene as its first entry, or the next change could not
  // be undone. Excalidraw records it when it renders, which is after the clear below.
  api.updateScene({ ...scene, commitToHistory: changed });
  if (changed) api.history.clear();
}
