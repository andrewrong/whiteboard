// What the page's own beacon saved is the common base of the next merge.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBoard, el, ids, openWindow, quiet, stored } from './two-windows.mjs';

// The page is hidden with `gone` unsaved, its beacon arrives, and the page comes back.
async function comeBackAfterBeacon(options) {
  const id = await createBoard(el('a'));
  const window = await openWindow(id, 'tab-1', options);
  window.draw(el('gone'), el('kept'));
  window.page.visible = false;
  window.save.pagehide();
  await Promise.all(window.page.beacons);
  window.page.visible = true;
  return { id, window };
}

async function settle(window) {
  for (let round = 0; round < 5; round++) {
    await quiet();
    window.tick();
  }
  await quiet();
}

for (const [how, notified] of [
  ['a refused save', false],
  ['the notice of the beacon’s save', true],
]) {
  test(`an element deleted after the beacon stays deleted, merged after ${how}`, async () => {
    // covers: A4
    const { id, window } = await comeBackAfterBeacon({ notified });
    window.erase('gone');
    await settle(window);
    assert.deepEqual(ids((await stored(id)).data), ['a', 'kept']);
    assert.deepEqual(window.shown(), ['a', 'kept']);
  });
}
