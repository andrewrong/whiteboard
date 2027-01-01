// Saves made from content the server no longer has are refused, merged and sent again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBoard, drawing, el, ids, openWindow, quiet, stored, until } from './two-windows.mjs';
import { updateBoard } from '../src/api.ts';

const both = ['a', 'first', 'second'];

test('two windows with unsaved changes reconnect at once: all three end with both', async () => {
  // covers: A1
  const id = await createBoard(el('a'));
  const first = await openWindow(id, 'tab-1');
  const second = await openWindow(id, 'tab-2');
  first.disconnect();
  second.disconnect();
  first.draw(el('first'));
  second.draw(el('second'));
  first.connect();
  second.connect();

  await until(async () => ids((await stored(id)).data).length === 3, 'the server to have both');
  await quiet();
  first.tick();
  second.tick();
  await quiet();
  assert.deepEqual(ids((await stored(id)).data), both);
  assert.deepEqual(first.shown(), both);
  assert.deepEqual(second.shown(), both);
});

test('a refused save is retried three times, then kept in a backup and tried again later', async () => {
  // covers: A1
  const id = await createBoard(el('a'));
  let others = 0;
  // Another window gets its save in ahead of every one of this window's.
  const window = await openWindow(id, 'tab-1', {
    send: async (boardId, payload, options) => {
      others += 1;
      await updateBoard(boardId, { data: drawing(el('a'), el('other', others)) });
      return updateBoard(boardId, payload, options);
    },
  });
  window.draw(el('mine'));

  assert.equal(await window.flush(), false);
  assert.equal(window.page.puts, 4);
  assert.equal(window.save.status(), 'error');
  assert.equal(window.storage.map.size, 1);
  assert.deepEqual(ids(JSON.parse([...window.storage.map.values()][0]).payload.data), ['a', 'mine', 'other']);
  assert.deepEqual(ids((await stored(id)).data), ['a', 'other']);
  const [retry] = window.page.timers.values();
  assert.ok(retry.ms >= 2000 && retry.ms <= 3000, `retried after ${retry.ms} ms`);
});

test('a board reopened shows what was merged while it was being opened', async () => {
  // covers: A1
  const id = await createBoard(el('a'));
  let offline = 2;
  // No editor shows the board while it is opened.
  const window = await openWindow(id, 'tab-1', {
    mounted: false,
    notified: false,
    send: async (...request) => {
      if (offline-- > 0) throw new Error('injected: offline');
      return updateBoard(...request);
    },
  });
  window.draw(el('mine'));
  await window.flush();
  await updateBoard(id, { data: drawing(el('a'), el('theirs')), baseRev: 1 });

  const record = await window.saves.open(id, stored);
  assert.deepEqual(ids(record.data), ['a', 'mine', 'theirs']);
});
