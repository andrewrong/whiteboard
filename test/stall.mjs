// Fixes the order of concurrent requests: one file operation is held until the test releases it.
import fsp from 'node:fs/promises';

// Holds the first call of fsp[method] that `matches`. `entered` resolves once it is held;
// `release` lets it run, `fail` makes it throw instead.
export function hold(t, method, matches) {
  const real = fsp[method];
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  let held = false;
  const injected = t.mock.method(fsp, method, async (...args) => {
    if (!held && matches(...args)) {
      held = true;
      entered.resolve();
      await gate.promise;
    }
    return real.apply(fsp, args);
  });
  return {
    entered: entered.promise,
    release: gate.resolve,
    fail: gate.reject,
    restore: () => injected.mock.restore(),
  };
}
