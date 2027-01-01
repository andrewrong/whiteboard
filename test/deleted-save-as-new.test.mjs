// Saving the content of a board deleted elsewhere as a new board.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { key, settle, setup } from './board-save.mjs';

const current = { title: 'Plan', data: { elements: [{ id: 'a' }] }, pageCount: 1, itemCount: 1, gridEnabled: false };

/** A page with unsaved changes on a board that has just been deleted, and the boards it creates. */
function gone() {
  const context = setup();
  const board = context.saves.board('b1');
  board.basedOn({ updatedAt: 100, contentRev: 1, type: 'excalidraw', title: 'Plan', data: { elements: [] } });
  board.change({ data: current.data });
  board.deleted();
  const created = [];
  const create = async (type, title) => {
    created.push({ type, title });
    return { id: `new${created.length}`, type, title };
  };
  return { ...context, board, created, create };
}

test('the content goes to a new board of the same type; the backup goes once the server has it', async () => {
  // covers: A2
  const { world, saves, board, created, create } = gone();
  let result;
  void board.saveAsNew(current, create).then((meta) => (result = meta));
  await settle();
  assert.deepEqual(created, [{ type: 'excalidraw', title: 'Plan' }]);
  assert.equal(world.sends.length, 1);
  assert.equal(world.sends[0].boardId, 'new1');
  assert.deepEqual(world.sends[0].payload, current);
  assert.ok(world.storage.getItem(key('b1')), 'the backup stays until the server confirms');
  assert.equal(result, undefined);

  await world.sends[0].ok();
  assert.equal(result.id, 'new1');
  assert.equal(world.storage.map.size, 0);
  saves.hide();
  saves.pagehide();
  assert.equal(world.storage.map.size, 0);
  assert.equal(world.beacons.length, 0);
});

test('a change that arrives while the new board is written is written to it too', async () => {
  // covers: A2
  const { world, board, created, create } = gone();
  void board.saveAsNew(current, create);
  await settle();
  board.change({ data: { elements: [{ id: 'a' }, { id: 'b' }] } });
  await world.sends[0].ok();
  assert.ok(world.storage.getItem(key('b1')), 'the later change is not on the server yet');
  assert.equal(world.sends.length, 2);
  assert.equal(world.sends[1].boardId, 'new1');
  assert.deepEqual(world.sends[1].payload.data, { elements: [{ id: 'a' }, { id: 'b' }] });
  await world.sends[1].ok();
  assert.equal(created.length, 1);
  assert.equal(world.storage.map.size, 0);
});
