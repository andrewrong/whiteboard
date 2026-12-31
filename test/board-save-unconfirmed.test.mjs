// An accepted beacon is not a confirmation, and what the page tells the user meanwhile.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './board-save.mjs';

const BACKUP_FAILED = '改动太大，无法在本机备份，请等保存完成再关闭';
const LARGE = '画板较大，请等保存完成再关闭';

// The page goes into the back-forward cache, and comes back from it.
function close(world, saves) {
  world.visible = false;
  saves.pagehide();
}
function resume(world, saves) {
  world.visible = true;
  saves.flushAll();
}

test('after an accepted beacon the change is saved again under its number, then shown as saved', async () => {
  // covers: A2
  const { world, saves, tick, backup } = setup();
  const board = saves.board('b1');
  board.change({ data: { n: 1 } });
  close(world, saves);
  assert.equal(board.status(), 'saving');
  await tick();
  assert.equal(world.sends.length, 0);

  resume(world, saves);
  assert.equal(world.sends.length, 1);
  assert.deepEqual(world.sends[0].payload, { data: { n: 1 } });
  assert.deepEqual(world.sends[0].save, JSON.parse(world.beacons[0].body).save);
  assert.notEqual(board.status(), 'saved');
  assert.deepEqual(backup('b1').payload, { data: { n: 1 } });

  await world.sends[0].ok();
  assert.equal(board.status(), 'saved');
  assert.equal(backup('b1'), null);
});

test('a request under way at the beacon that then fails after the page is back is sent again', async () => {
  // covers: A2
  const { world, saves, backup } = setup();
  const board = saves.board('b1');
  board.change({ data: { n: 1 } });
  void board.flush();
  close(world, saves);
  resume(world, saves);
  await world.sends[0].fail();
  assert.equal(world.sends.length, 2);
  assert.deepEqual(world.sends[1].save, world.sends[0].save);
  await world.sends[1].ok();
  assert.equal(board.status(), 'saved');
  assert.equal(backup('b1'), null);
});

test('a backup that could not be written while hidden is told once, when the page is back', async () => {
  // covers: A2
  const { world, saves } = setup();
  world.storage.full = true;
  saves.board('b1').change({ data: { n: 1 } });
  close(world, saves);
  assert.deepEqual(world.notices, []);
  resume(world, saves);
  assert.deepEqual(world.notices, [BACKUP_FAILED]);

  await world.sends[0].fail();
  close(world, saves);
  resume(world, saves);
  assert.deepEqual(world.notices, [BACKUP_FAILED]);
});

test('nothing is told when the save was confirmed before the page is back', async () => {
  const { world, saves } = setup();
  world.storage.full = true;
  saves.board('b1').change({ data: { n: 1 } });
  world.visible = false;
  saves.hide();
  await world.sends[0].ok();
  resume(world, saves);
  assert.deepEqual(world.notices, []);
});

// Content whose JSON is `length` characters long.
const contentOf = (length) => 'a'.repeat(length - 2);

test('a board over 4,000,000 characters is told about once, while it is being saved', async () => {
  // covers: A2
  const { world, saves } = setup();
  const board = saves.board('b1');
  board.change({ data: contentOf(4_000_000) });
  void board.flush();
  await world.sends[0].ok();
  assert.deepEqual(world.notices, []);

  for (const [index, length] of [4_000_001, 4_000_002].entries()) {
    board.change({ data: contentOf(length) });
    void board.flush();
    assert.deepEqual(world.notices, [LARGE]);
    await world.sends[index + 1].ok();
  }
});

test('a large board sent from a hidden page is told about only when the page is back', () => {
  // covers: A2
  const { world, saves } = setup();
  saves.board('b1').change({ data: contentOf(4_000_001) });
  world.visible = false;
  saves.hide();
  assert.ok(!world.notices.includes(LARGE));
  resume(world, saves);
  assert.ok(world.notices.includes(LARGE));
});

test('each open of a board may tell again', async () => {
  // covers: A2
  const { world, saves } = setup();
  const read = async () => ({ id: 'b1', updatedAt: 100, data: { n: 0 }, title: 'Plan' });
  for (const sent of [1, 2]) {
    await saves.open('b1', read);
    saves.board('b1').change({ data: contentOf(4_000_001) });
    void saves.board('b1').flush();
    assert.equal(world.notices.length, sent);
    await world.sends.at(-1).ok();
  }
});
