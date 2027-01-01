// What this window deleted stays deleted when the server's content is merged in.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeBoard } from '../src/boardMerge.ts';
import { createBoard, drawing, el, ids, openWindow, quiet, stored } from './two-windows.mjs';

const gone = (id, version) => ({ ...el(id, version), isDeleted: true });

async function settle(...windows) {
  for (let round = 0; round < 6; round++) {
    await quiet();
    for (const window of windows) window.tick();
  }
  await quiet();
}

// The second window holds `live`, received from the first before the server had it.
async function deletedBeforeSaved() {
  const id = await createBoard(el('a'));
  const first = await openWindow(id, 'tab-1');
  const second = await openWindow(id, 'tab-2');
  first.draw(el('live'));
  second.canvas.elements.push(el('live'));
  second.erase('live');
  return { id, first, second };
}

test('an element received live and deleted stays deleted when the other window’s save comes in', async () => {
  // covers: A5
  const { id, first, second } = await deletedBeforeSaved();
  await first.flush();
  await settle(first, second);
  assert.deepEqual(ids((await stored(id)).data), ['a']);
  assert.deepEqual(second.shown(), ['a']);
});

test('the deletion also holds when it was saved before the element itself', async () => {
  // covers: A5
  const { id, first, second } = await deletedBeforeSaved();
  await second.flush();
  await first.flush();
  await settle(first, second);
  assert.deepEqual(ids((await stored(id)).data), ['a']);
  assert.deepEqual(first.shown(), ['a']);
  assert.deepEqual(second.shown(), ['a']);
});

test('a deleted element hides the server’s of the same or an older version only', () => {
  // covers: A5
  const local = drawing(el('a'), gone('same', 2), gone('older', 3), gone('newer', 2));
  const server = drawing(el('a'), el('same', 2), el('older', 2), el('newer', 3));
  assert.deepEqual(ids(mergeBoard('excalidraw', drawing(el('a')), local, server)), ['a', 'newer']);
});

test('tldraw: a record received live and removed is not taken from the server', () => {
  // covers: A5
  const page = { id: 'page:1', typeName: 'page' };
  const shape = (id) => ({ id, typeName: 'shape', parentId: 'page:1', props: {} });
  const store = (...records) => ({ store: Object.fromEntries(records.map((r) => [r.id, r])), schema: { v: 1 } });
  const merged = mergeBoard('tldraw', store(page), store(page), store(page, shape('shape:live')), [{ id: 'shape:live' }]);
  assert.deepEqual(Object.keys(merged.store), ['page:1']);
});
