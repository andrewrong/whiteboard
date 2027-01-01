// A save whose answer was lost, or that comes from an old backup, does not overwrite what
// others have saved since.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBoard, createTldrawBoard, drawing, el, ids, openWindow, quiet, shape, stored, until } from './two-windows.mjs';
import { fakeStorage } from './board-save.mjs';
import { duplicateBoard, fetchBoard, fetchBoards, updateBoard } from '../src/api.ts';
import { replayBackups } from '../src/backupReplay.ts';

// Loses the answer to the first save, after the server has written it; `meanwhile` runs then.
function losingFirstAnswer(meanwhile) {
  let lost = false;
  return async (boardId, payload, options) => {
    const meta = await updateBoard(boardId, payload, options);
    if (lost) return meta;
    lost = true;
    await meanwhile(boardId);
    throw new Error('injected: the answer was lost');
  };
}

const otherAdds = async (boardId) => {
  const record = await fetchBoard(boardId);
  await updateBoard(boardId, { data: drawing(...record.data.elements, el('theirs')), baseRev: record.contentRev });
};

test('sent again after a lost answer, a save takes in what another window saved since', async () => {
  // covers: A6
  const id = await createBoard(el('a'));
  // The connection that lost the answer lost the notice of the other window's save too.
  const window = await openWindow(id, 'tab-1', { send: losingFirstAnswer(otherAdds), notified: false });
  window.draw(el('mine'));
  assert.equal(await window.flush(), false);

  assert.equal(await window.flush(), true);
  await until(() => window.shown().includes('theirs'), 'the other window’s content');
  // The next save is made from the merged content.
  window.draw(el('later'));
  await window.flush();
  await quiet();
  assert.deepEqual(ids((await stored(id)).data), ['a', 'later', 'mine', 'theirs']);
});

test('a change made before the resend keeps the other window’s content too', async () => {
  const id = await createBoard(el('a'));
  const window = await openWindow(id, 'tab-1', { send: losingFirstAnswer(otherAdds) });
  window.draw(el('mine'));
  await window.flush();

  window.draw(el('later'));
  await window.flush();
  await quiet();
  window.tick();
  await quiet();
  assert.deepEqual(ids((await stored(id)).data), ['a', 'later', 'mine', 'theirs']);
});

test('a restored backup whose version is out of date becomes a copy', async () => {
  // covers: A6
  const id = await createBoard(el('a'));
  const storage = fakeStorage();
  const window = await openWindow(id, 'tab-1', {
    storage,
    notified: false,
    send: async () => {
      throw new Error('injected: offline');
    },
  });
  window.draw(el('mine'));
  await window.flush();
  const [backup] = [...storage.map.values()].map((text) => JSON.parse(text));
  assert.equal(backup.baseRev, 1);

  // Another window saves between the read of the record and the replay.
  const record = await fetchBoard(id);
  await otherAdds(id);
  await replayBackups(record, {
    storage,
    save: updateBoard,
    duplicate: duplicateBoard,
    onSaved: () => {},
    notify: () => {},
  });
  assert.deepEqual(ids((await stored(id)).data), ['a', 'theirs']);
  const copy = (await fetchBoards()).find((board) => board.title.startsWith(record.title) && board.id !== id);
  assert.deepEqual(ids((await stored(copy.id)).data), ['a', 'mine']);
  assert.equal(storage.map.size, 0);
});

test('tldraw: a change kept over a deletion whose answer was lost survives the resend', async () => {
  // covers: A6
  const id = await createTldrawBoard(shape('shape:x'));
  // Another window, which had changed the shape, merges and saves it again.
  const otherKeeps = async (boardId) => {
    const record = await fetchBoard(boardId);
    const data = { ...record.data, store: { ...record.data.store, 'shape:x': shape('shape:x', 5) } };
    await updateBoard(boardId, { data, baseRev: record.contentRev });
  };
  const window = await openWindow(id, 'tab-1', { send: losingFirstAnswer(otherKeeps), notified: false });
  window.remove('shape:x');
  assert.equal(await window.flush(), false);

  assert.equal(await window.flush(), true);
  await quiet();
  assert.equal((await stored(id)).data.store['shape:x']?.x, 5);
  assert.equal(window.record('shape:x')?.x, 5);
});
