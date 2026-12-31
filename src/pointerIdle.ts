// Tells when no pointer is down on the target, so that content is not replaced under a stroke.

export function createPointerIdle(target: EventTarget, defer: (run: () => void) => void) {
  const down = new Set<number>();
  let waiting: (() => void)[] = [];

  const release = () => {
    if (down.size > 0) return;
    for (const resolve of waiting.splice(0)) resolve();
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
      if (down.size === 0) return Promise.resolve();
      return new Promise((resolve) => waiting.push(resolve));
    },
    dispose(): void {
      for (const [type, listener] of Object.entries(listeners)) target.removeEventListener(type, listener, true);
      down.clear();
      release();
    },
  };
}
