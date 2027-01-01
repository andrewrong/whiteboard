// A board deleted elsewhere: nothing more is sent to it, and the changes stay on this device.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { settle, setup } from './board-save.mjs';

const record = { updatedAt: 100, contentRev: 1, type: 'excalidraw', title: 'Plan', data: { elements: [] } };

/** Every way of sending is tried. */
async function trySending({ saves, tick }) {
  await tick();
  void saves.board('b1').flush();
  saves.flushAll();
  saves.hide();
  saves.pagehide();
  await settle();
}

test('changes that arrive after the deletion go to the backup, with the type and title of the board', async () => {
  // covers: A1
  const context = setup();
  const { world, saves, backup } = context;
  const board = saves.board('b1');
  board.basedOn(record);
  board.change({ data: { n: 1 } });
  board.deleted();
  assert.deepEqual(backup('b1').payload, { data: { n: 1 } });
  board.change({ data: { n: 2 } });
  assert.deepEqual(backup('b1').payload, { data: { n: 2 } });
  assert.equal(backup('b1').type, 'excalidraw');
  assert.equal(backup('b1').title, 'Plan');
  await trySending(context);
  assert.equal(world.sends.length, 0);
  assert.equal(world.beacons.length, 0);
  assert.deepEqual(backup('b1').payload, { data: { n: 2 } });
  assert.equal(board.status(), 'gone');
});

test('a save under way when the board goes does not clear the backup, even when confirmed', async () => {
  // covers: A1
  const context = setup();
  const { world, saves, backup } = context;
  const board = saves.board('b1');
  board.basedOn(record);
  board.change({ data: { n: 1 } });
  void board.flush();
  board.deleted();
  board.change({ gridEnabled: false });
  await world.sends[0].ok();
  await trySending(context);
  assert.equal(world.sends.length, 1);
  assert.deepEqual(backup('b1').payload, { data: { n: 1 }, gridEnabled: false });
  assert.deepEqual(board.unconfirmed(), { data: { n: 1 }, gridEnabled: false });
  assert.equal(board.status(), 'gone');
});
