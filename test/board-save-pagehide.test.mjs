import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './board-save.mjs';

// What the save number adds to a body: a session of 17 characters, and the first number.
const SAVE = { session: 'x'.repeat(17), seq: 1 };

// A change whose JSON body, with its save number, is exactly `bytes` long in UTF-8, mostly
// 3-byte characters.
function changeOfBytes(bytes) {
  const rest = bytes - Buffer.byteLength(JSON.stringify({ data: '', save: SAVE }));
  return { data: '板'.repeat(Math.floor(rest / 3)) + 'a'.repeat(rest % 3) };
}

test('pagehide sends a body of up to 60000 bytes by beacon, and again until confirmed', async () => {
  // covers: A2
  const { world, saves, tick, backup } = setup();
  const board = saves.board('b1');
  const change = changeOfBytes(60000);
  board.change(change);
  saves.pagehide();
  assert.equal(world.beacons.length, 1);
  const { save, ...sent } = JSON.parse(world.beacons[0].body);
  assert.equal(world.beacons[0].boardId, 'b1');
  assert.deepEqual(sent, change);
  assert.equal(Buffer.byteLength(world.beacons[0].body), 60000);
  // The beacon is not a confirmation.
  assert.deepEqual(backup('b1').save, save);

  // Restored from the back-forward cache: the beacon confirmed nothing, so it is saved again.
  await tick();
  assert.equal(world.sends.length, 0);
  void board.flush();
  assert.deepEqual(world.sends.map((s) => s.save), [save]);
  await world.sends[0].ok();
  assert.equal(backup('b1'), null);
  saves.pagehide();
  assert.equal(world.beacons.length, 1);
  board.change({ title: 'Later' });
  await tick();
  assert.deepEqual(world.sends.slice(1).map((s) => s.payload), [{ title: 'Later' }]);
});

test('pagehide covers an unconfirmed request, and its failure does not bring old content back', async () => {
  // covers: A2
  const { world, saves } = setup();
  const board = saves.board('b1');
  board.change({ data: { n: 1 } });
  void board.flush();
  board.change({ title: 'Plan' });
  saves.pagehide();
  const { save, ...body } = JSON.parse(world.beacons[0].body);
  assert.deepEqual(body, { data: { n: 1 }, title: 'Plan' });
  assert.deepEqual(save, world.sends[0].save);

  await world.sends[0].fail();
  void board.flush();
  assert.deepEqual(world.sends[1].payload, { data: { n: 1 }, title: 'Plan' });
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
  const { save } = world.sends[0];
  assert.deepEqual(backup('b1'), { savedAt: 1000, baseUpdatedAt: 0, baseContentUpdatedAt: 0, payload: { data: { n: 1 } }, save });
});

test('a hidden page saves with a normal request at once', async () => {
  const { world, saves } = setup();
  saves.board('b1').change({ data: { n: 1 } });
  saves.flushAll();
  assert.equal(world.sends.length, 1);
  assert.equal(world.beacons.length, 0);
});
