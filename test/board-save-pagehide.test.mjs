import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './board-save.mjs';

// A change whose JSON body is exactly `bytes` long in UTF-8, mostly 3-byte characters.
function changeOfBytes(bytes) {
  const rest = bytes - Buffer.byteLength(JSON.stringify({ data: '' }));
  return { data: '板'.repeat(Math.floor(rest / 3)) + 'a'.repeat(rest % 3) };
}

test('pagehide sends a body of up to 60000 bytes by beacon and does not send it again', async () => {
  // covers: A2
  const { world, saves, tick, backup } = setup();
  const board = saves.board('b1');
  const change = changeOfBytes(60000);
  board.change(change);
  saves.pagehide();
  assert.deepEqual(world.beacons, [{ boardId: 'b1', body: JSON.stringify(change) }]);
  assert.equal(backup('b1'), null);

  // Restored from the back-forward cache.
  await tick();
  void board.flush();
  saves.pagehide();
  assert.equal(world.sends.length, 0);
  assert.equal(world.beacons.length, 1);
  board.change({ title: 'Later' });
  await tick();
  assert.deepEqual(world.sends.map((s) => s.payload), [{ title: 'Later' }]);
});

test('pagehide covers an unconfirmed request, and its failure does not bring old content back', async () => {
  // covers: A2
  const { world, saves } = setup();
  const board = saves.board('b1');
  board.change({ data: { n: 1 } });
  void board.flush();
  board.change({ title: 'Plan' });
  saves.pagehide();
  assert.deepEqual(JSON.parse(world.beacons[0].body), { data: { n: 1 }, title: 'Plan' });

  await world.sends[0].fail();
  void board.flush();
  assert.equal(world.sends.length, 1);
});

test('a body over 60000 bytes is backed up first and then sent, without a beacon', async () => {
  // covers: A2
  const { world, saves, backup } = setup();
  const change = changeOfBytes(60001);
  saves.board('b1').change(change);
  saves.pagehide();
  assert.equal(world.beacons.length, 0);
  assert.deepEqual(backup('b1').payload, change);
  assert.deepEqual(world.sends.map((s) => s.payload), [change]);
});

test('a refused beacon is backed up and then sent; sending alone keeps the backup', async () => {
  // covers: A2
  const { world, saves, backup } = setup();
  world.beaconAccepts = false;
  saves.board('b1').change({ data: { n: 1 } });
  saves.pagehide();
  assert.equal(world.sends.length, 1);
  assert.deepEqual(backup('b1'), { savedAt: 1000, baseUpdatedAt: 0, baseContentUpdatedAt: 0, payload: { data: { n: 1 } } });
});

test('a hidden page saves with a normal request at once', async () => {
  const { world, saves } = setup();
  saves.board('b1').change({ data: { n: 1 } });
  saves.flushAll();
  assert.equal(world.sends.length, 1);
  assert.equal(world.beacons.length, 0);
});
