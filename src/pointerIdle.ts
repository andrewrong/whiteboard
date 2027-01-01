// Tells when the user is not drawing, so that content is not replaced under a stroke.

export function createPointerIdle(
  target: EventTarget,
  defer: (run: () => void) => void,
  /** True while the editor has something unfinished, also with no pointer down. */
  busy: () => boolean = () => false
) {
  const down = new Set<number>();
  let waiting: (() => void)[] = [];
  // A look at `busy` is already due.
  let polling = false;
  let disposed = false;

  const release = () => {
    if (down.size > 0 || waiting.length === 0) return;
    // A key can finish what is unfinished, so it is looked at again and again.
    if (!disposed && busy()) return poll();
    for (const resolve of waiting.splice(0)) resolve();
  };
  const poll = () => {
    if (polling) return;
    polling = true;
    defer(() => {
      polling = false;
      release();
    });
  };
  const onDown = (event: Event) => {
    if ('pointerId' in event && typeof event.pointerId === 'number') down.add(event.pointerId);
  };
  // The editor finishes the stroke in its own listeners: it is waited for.
  const onUp = (event: Event) => {
    if (!('pointerId' in event && typeof event.pointerId === 'number')) return;
    down.delete(event.pointerId);
    if (down.size === 0) defer(release);
  };
  // A pointer lifted while the window is away is never reported.
  const onBlur = () => {
    down.clear();
    defer(release);
  };

  const listeners = { pointerdown: onDown, pointerup: onUp, pointercancel: onUp, blur: onBlur };
  for (const [type, listener] of Object.entries(listeners)) target.addEventListener(type, listener, true);

  return {
    whenIdle(): Promise<void> {
      if (down.size === 0 && !busy()) return Promise.resolve();
      return new Promise((resolve) => {
        waiting.push(resolve);
        if (down.size === 0) poll();
      });
    },
    dispose(): void {
      for (const [type, listener] of Object.entries(listeners)) target.removeEventListener(type, listener, true);
      down.clear();
      disposed = true;
      release();
    },
  };
}
