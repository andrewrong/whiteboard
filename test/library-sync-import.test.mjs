import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as librarySync from '../src/librarySync.ts';
import { item, setup } from './library-sync.mjs';

const a = item('a');
const mine = item('mine');
const imported = item('imported');
const down = new Error('injected: read failed');

// What every import does: save what is waiting, then let the server merge the new items in.
async function importItems({ world, sync }, flush = () => sync.flush()) {
  await flush();
  world.server = [...world.server, imported];
  await sync.replace(world.server);
}

for (const echo of ['during', 'later']) {
  test(`an import right after adding an item keeps both (change reported ${echo})`, async (t) => {
    // covers: A2
    const context = setup(t, { server: [a], echo });
    const { world, sync, settle, edit } = context;
    await sync.refresh();
    await settle();
    edit([mine, a]);
    await importItems(context);
    await settle();
    await settle();

    assert.deepEqual(world.server, [mine, a, imported]);
    assert.deepEqual(world.editor, [mine, a, imported]);
    assert.deepEqual(world.saves, [[mine, a]]);
  });
}

test('flush reads again first when the library was never loaded', async (t) => {
  // covers: A2
  const context = setup(t, { server: [a] });
  const { world, sync, settle, edit } = context;
  world.readError = down;
  await sync.refresh();
  edit([mine]);
  world.readError = null;
  await importItems(context);
  await settle();

  assert.deepEqual(world.server, [mine, a, imported]);
  assert.deepEqual(world.editor, [mine, a, imported]);
});

test('flush waits for a save that is already under way', async (t) => {
  // covers: A2
  const { world, sync, settle, edit } = setup(t, { server: [a] });
  await sync.refresh();
  let release;
  world.holdSave = new Promise((resolve) => (release = resolve));
  edit([mine, a]);
  await settle(); // the debounced save has started

  let flushed = false;
  const flushing = sync.flush().then(() => (flushed = true));
  await new Promise(setImmediate);
  assert.equal(flushed, false);

  release();
  await flushing;
  assert.deepEqual(world.saves, [[mine, a]]);
});

for (const [what, fail] of [
  ['reading', (world) => (world.readError = down)],
  ['saving', (world) => (world.saveError = new Error('injected: save failed'))],
]) {
  test(`when ${what} fails, flush rejects so nothing is imported and the item is kept`, async (t) => {
    // covers: A2
    const context = setup(t, { server: [a] });
    const { world, sync, settle, edit } = context;
    await sync.refresh();
    fail(world);
    if (what === 'reading') await sync.refresh();
    edit([mine, a]);

    await assert.rejects(importItems(context), /import/);
    assert.deepEqual(world.server, [a]);
    assert.deepEqual(world.editor, [mine, a]);

    world.readError = world.saveError = null;
    await sync.flush();
    await settle();
    assert.deepEqual(world.server, [mine, a]);
  });
}

test('the shared flush saves the open editor\'s changes, and does nothing once it is closed', async (t) => {
  // covers: A2
  const { world, sync, edit } = setup(t, { server: [a] });
  await sync.refresh();
  edit([mine, a]);
  await librarySync.flushLibrary();
  assert.deepEqual(world.server, [mine, a]);

  sync.dispose();
  world.saveError = new Error('injected: save failed');
  await librarySync.flushLibrary();
});
