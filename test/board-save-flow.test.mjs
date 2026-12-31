import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './board-save.mjs';

test('one request at a time; changes made meanwhile are saved after it', async () => {
  // covers: A1
  const { world, saves, tick } = setup();
  const board = saves.board('b1');
  board.change({ data: { n: 1 } });
  assert.equal(world.sends.length, 0);
  await tick();
  board.change({ data: { n: 2 } });
  await tick();
  board.change({ data: { n: 3 } });
  void board.flush();
  assert.deepEqual(world.sends.map((s) => s.payload), [{ data: { n: 1 } }]);

  await world.sends[0].ok();
  assert.equal(board.status(), 'saving');
  assert.deepEqual(world.sends.map((s) => s.payload), [{ data: { n: 1 } }, { data: { n: 3 } }]);
  await world.sends[1].ok();
  assert.equal(board.status(), 'saved');
  assert.equal(world.saved.length, 2);
});

test('a failed save stays unsaved and is sent again, merged with newer changes', async () => {
  // covers: A1
  const { world, saves } = setup();
  const board = saves.board('b1');
  board.change({ data: { n: 1 } });
  const first = board.flush();
  board.change({ title: 'Plan' });
  await world.sends[0].fail();
  assert.equal(await first, false);
  assert.equal(board.status(), 'error');

  const second = board.flush();
  assert.deepEqual(world.sends[1].payload, { data: { n: 1 }, title: 'Plan' });
  await world.sends[1].ok();
  assert.equal(await second, true);
  assert.equal(board.status(), 'saved');
});

test('each board has its own queue', async () => {
  // covers: A1
  const { world, saves } = setup();
  saves.board('b1').change({ title: 'One' });
  saves.board('b2').change({ title: 'Two' });
  saves.flushAll();
  assert.deepEqual(world.sends.map((s) => s.boardId), ['b1', 'b2']);
  assert.equal(saves.board('b1'), saves.board('b1'));
});
