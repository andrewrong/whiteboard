// A failed write of the new board: nothing is lost, and a retry makes no second board.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { settle, setup } from './board-save.mjs';

const current = { title: 'Plan', data: { elements: [{ id: 'a' }] }, pageCount: 1, itemCount: 1, gridEnabled: false };

function gone(extra) {
  const context = setup(extra);
  const board = context.saves.board('b1');
  board.basedOn({ updatedAt: 100, contentRev: 1, type: 'excalidraw', title: 'Plan', data: { elements: [] } });
  board.change({ data: current.data });
  board.deleted();
  const created = [];
  const create = async (type, title) => {
    created.push({ type, title });
    return { id: `new${created.length}`, type, title };
  };
  /** Starts a try; `outcome` is filled in when it ends. */
  const attempt = async () => {
    const outcome = {};
    void board.saveAsNew(current, create).then(
      (meta) => (outcome.meta = meta),
      (error) => (outcome.error = error)
    );
    await settle();
    return outcome;
  };
  return { ...context, board, created, create, attempt };
}

test('after a failed write the backup stays, and the next try writes the board already made', async () => {
  // covers: A3
  const { world, created, attempt, backup } = gone();
  const first = await attempt();
  await world.sends[0].fail();
  assert.ok(first.error);
  assert.deepEqual(backup('b1').payload.data, current.data);
  // Noted on the device, for a try after a reload.
  assert.equal(backup('b1').copyId, 'new1');

  const second = await attempt();
  assert.equal(created.length, 1);
  assert.equal(world.sends[1].boardId, 'new1');
  await world.sends[1].ok();
  assert.equal(second.meta.id, 'new1');
  assert.equal(world.storage.map.size, 0);
});

test('a second try while one is under way joins it', async () => {
  // covers: A3
  const { world, created, attempt } = gone();
  const first = await attempt();
  const second = await attempt();
  assert.equal(created.length, 1);
  assert.equal(world.sends.length, 1);
  await world.sends[0].ok();
  assert.equal(first.meta.id, 'new1');
  assert.equal(second.meta.id, 'new1');
});

test('a retry does not note the board again where storage is full, and still reuses it', async () => {
  // covers: A3
  const { world, created, attempt } = gone();
  world.storage.full = true;
  await attempt();
  await world.sends[0].fail();
  await attempt();
  assert.equal(created.length, 1);
  assert.equal(world.sends[1].boardId, 'new1');
});

test('a new board that has since been deleted is replaced by another one', async () => {
  const sends = [];
  const { board, created, create } = gone({
    send: async (boardId) => {
      sends.push(boardId);
      if (sends.length === 1) throw new Error('injected: save failed');
      if (boardId === 'new1') throw Object.assign(new Error('HTTP 404'), { status: 404 });
      return { id: boardId, updatedAt: 200 };
    },
  });
  await assert.rejects(board.saveAsNew(current, create));
  assert.equal((await board.saveAsNew(current, create)).id, 'new2');
  assert.equal(created.length, 2);
});
