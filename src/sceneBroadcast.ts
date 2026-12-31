// Decides when a scene is sent to the other windows: at most one send per interval, the
// last change once the user stops, and only when the content differs from what the others
// have. No React or DOM here: everything outside is passed in.

export type SceneElement = {
  id: string;
  version?: number;
  versionNonce?: number;
  fileId?: string | null;
  isDeleted?: boolean;
};

/** What the other windows see of a scene: no cursor, selection or scroll position. */
export type Scene<E extends SceneElement = SceneElement, F = unknown> = {
  elements: readonly E[];
  files: Record<string, F>;
  background: string;
};

/** The scene without deleted elements and unused files. */
export function compactScene<E extends SceneElement, F>(
  elements: readonly E[],
  files: Record<string, F> | null | undefined,
  background: string
): Scene<E, F> {
  const visible = elements.filter((element) => !element.isDeleted);
  const used = new Set(visible.flatMap((element) => element.fileId ?? []));
  const usedFiles = Object.entries(files ?? {}).filter(([id]) => used.has(id));
  return { elements: visible, files: Object.fromEntries(usedFiles), background };
}

/** Equal for two scenes with the same content. */
export function sceneFingerprint({ elements, files, background }: Scene): string {
  const content = compactScene(elements, files, background);
  return JSON.stringify([
    content.elements.map((element) => [element.id, element.version, element.versionNonce]),
    Object.keys(content.files).sort(),
    background,
  ]);
}

const SEND_INTERVAL_MS = 55;

export type SceneBroadcastDeps<E extends SceneElement, F> = {
  /** The scene the editor opened with: the other windows have it. */
  initial: Scene<E, F>;
  /** The scene now; null when it cannot be read. */
  read: () => Scene<E, F> | null;
  send: (scene: Scene<E, F>) => void;
  now: () => number;
  setTimer: (run: () => void, ms: number) => number;
  clearTimer: (id: number) => void;
};

export function createSceneBroadcast<E extends SceneElement, F>(deps: SceneBroadcastDeps<E, F>) {
  let known = sceneFingerprint(deps.initial);
  let sentAt = -Infinity;
  let timer: number | null = null;
  let reported = deps.initial;

  function cancel() {
    if (timer !== null) deps.clearTimer(timer);
    timer = null;
  }

  function sendNow(scene = deps.read()) {
    cancel();
    if (!scene) return;
    const fingerprint = sceneFingerprint(scene);
    if (fingerprint === known) return;
    known = fingerprint;
    sentAt = deps.now();
    deps.send(scene);
  }

  return {
    /** The editor reports a change, which may be of the cursor or the view only. */
    changed(scene: Scene<E, F>): void {
      reported = scene;
      if (timer !== null) return;
      const wait = sentAt + SEND_INTERVAL_MS - deps.now();
      if (wait <= 0) sendNow();
      else timer = deps.setTimer(() => sendNow(), wait);
    },
    /** A scene from elsewhere is shown now: what was waiting is older than it. */
    applied(scene: Scene<E, F>): void {
      cancel();
      reported = scene;
      known = sceneFingerprint(scene);
    },
    /** Sends what is waiting, before the page is hidden. */
    flush(): void {
      if (timer !== null) sendNow();
    },
    /** The editor closes: its scene cannot be read any more, so what waits is the one last reported. */
    close(): void {
      if (timer !== null) sendNow(reported);
    },
  };
}
