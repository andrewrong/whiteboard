// What a page does with unconfirmed changes when it is hidden or closed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './board-save.mjs';

function hide(world, saves) {
  world.visible = false;
  saves.hide();
}

test('hiding writes the backup first and then sends; only a confirmation clears it', async () => {
  // covers: A1
  const { world, saves, backup } = setup();
  saves.board('b1').change({ data: { n: 1 } });
  hide(world, saves);
  assert.equal(world.sends.length, 1);
  const [sent] = world.sends;
  assert.deepEqual(sent.backupAtSend.payload, { data: { n: 1 } });
  assert.match(sent.save.session, /^[a-zA-Z0-9_-]{1,64}$/);
  assert.equal(sent.save.seq, 1);
  assert.deepEqual(sent.backupAtSend.save, sent.save);
  assert.equal(sent.keepalive, true);

  await sent.ok();
  assert.equal(backup('b1'), null);
});

test('a save already under way is backed up too, and stays backed up when it fails', async () => {
  // covers: A1
  const { world, saves, backup } = setup();
  const board = saves.board('b1');
  board.change({ data: { n: 1 } });
  void board.flush();
  assert.equal(world.sends[0].keepalive, false);
  hide(world, saves);
  assert.deepEqual(backup('b1').payload, { data: { n: 1 } });
  assert.deepEqual(backup('b1').save, world.sends[0].save);
  await world.sends[0].fail();
  assert.deepEqual(backup('b1').payload, { data: { n: 1 } });
});

test('a change made while the page is hidden is backed up at once', () => {
  // covers: A1
  const { world, saves, backup } = setup();
  world.visible = false;
  saves.board('b1').change({ data: { n: 1 } });
  assert.deepEqual(backup('b1').payload, { data: { n: 1 } });
});

test('a hidden page adds keepalive only to a body of up to 60000 bytes', async () => {
  // covers: A1
  const bodyBytes = async (length) => {
    const { world, saves } = setup();
    saves.board('b1').change({ data: 'a'.repeat(length) });
    hide(world, saves);
    const { payload, save, keepalive } = world.sends[0];
    return { bytes: Buffer.byteLength(JSON.stringify({ ...payload, save })), keepalive };
  };
  const spare = 60000 - (await bodyBytes(0)).bytes;
  assert.deepEqual(await bodyBytes(spare), { bytes: 60000, keepalive: true });
  assert.deepEqual(await bodyBytes(spare + 1), { bytes: 60001, keepalive: false });
});

test('closing writes the backup before the beacon and keeps it', () => {
  // covers: A1
  const { world, saves, backup } = setup();
  saves.board('b1').change({ data: { n: 1 } });
  saves.pagehide();
  const [sent] = world.beacons;
  assert.deepEqual(sent.backupAtSend.payload, { data: { n: 1 } });
  assert.deepEqual(JSON.parse(sent.body), { data: { n: 1 }, save: sent.backupAtSend.save });
  assert.deepEqual(backup('b1').payload, { data: { n: 1 } });
});

test('content keeps its number when sent again, and new content gets the next one', async () => {
  // covers: A1
  const { world, saves } = setup();
  const board = saves.board('b1');
  board.change({ data: { n: 1 } });
  void board.flush();
  await world.sends[0].fail();
  board.change({ title: 'Plan' });
  void board.flush();
  await world.sends[1].ok();
  board.change({ data: { n: 2 } });
  void board.flush();
  board.change({ gridEnabled: false });

  const [first, retry, next] = world.sends.map((s) => s.save);
  assert.equal(first.seq, 1);
  assert.deepEqual(retry, first);
  assert.deepEqual(next, { session: first.session, seq: 2 });
});

test('each open of a board numbers its saves afresh', async () => {
  // covers: A1
  const { world, saves } = setup();
  const read = async () => ({ id: 'b1', updatedAt: 100, data: { n: 0 }, title: 'Plan' });
  const editAfterOpen = async (n) => {
    await saves.open('b1', read);
    saves.board('b1').change({ data: { n } });
    void saves.board('b1').flush();
    await world.sends.at(-1).ok();
    return world.sends.at(-1).save;
  };
  const first = await editAfterOpen(1);
  const second = await editAfterOpen(2);
  assert.notEqual(second.session, first.session);
  assert.equal(second.seq, 1);
});
