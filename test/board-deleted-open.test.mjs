// What this page does when a board it has open is deleted elsewhere.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { realtime } from '../src/realtime.ts';
import { createReconnectSync } from '../src/reconnectSync.ts';
import { settle, setup } from './board-save.mjs';

const gone = () => Object.assign(new Error('HTTP 404'), { status: 404 });

/** Everything that could still send or write is tried. */
async function tryEverything({ saves, tick }) {
  saves.board('b1').change({ data: { n: 'later' } });
  await tick();
  void saves.board('b1').flush();
  saves.flushAll();
  saves.hide();
  saves.pagehide();
  await settle();
}

test('told of the deletion, the page keeps one backup, reports it once and sends nothing more', async () => {
  // covers: A4
  const reported = [];
  const context = setup({ onDeleted: (boardId) => reported.push(boardId) });
  const { world, saves, backup } = context;
  saves.board('b1').change({ data: { n: 1 } });
  saves.board('b1').deleted();
  saves.board('b1').deleted();
  assert.deepEqual(backup('b1').payload, { data: { n: 1 } });
  await tryEverything(context);
  assert.deepEqual(reported, ['b1']);
  assert.deepEqual(world.notices, []);
  assert.equal(world.sends.length, 0);
  assert.equal(world.beacons.length, 0);
  assert.deepEqual(backup('b1').payload, { data: { n: 'later' } });
  assert.equal(world.storage.map.size, 1);
});

test('a save answered with 404 stops the same way', async () => {
  // covers: A4
  const sends = [];
  const reported = [];
  const context = setup({
    onDeleted: (boardId) => reported.push(boardId),
    send: async (boardId) => {
      sends.push(boardId);
      throw gone();
    },
  });
  const { world, saves, backup } = context;
  saves.board('b1').change({ data: { n: 1 } });
  await saves.board('b1').flush();
  await tryEverything(context);
  assert.deepEqual(reported, ['b1']);
  assert.deepEqual(world.notices, []);
  assert.equal(sends.length, 1);
  assert.equal(world.beacons.length, 0);
  assert.deepEqual(backup('b1').payload, { data: { n: 'later' } });
});

test('with nothing unconfirmed, no backup is written', () => {
  // covers: A4
  const reported = [];
  const { world, saves } = setup({ onDeleted: (boardId) => reported.push(boardId) });
  saves.board('b1').deleted();
  assert.deepEqual(reported, ['b1']);
  assert.deepEqual(world.notices, []);
  assert.equal(world.storage.map.size, 0);
});

test('a reconnect that finds the board gone stops saving it', async () => {
  // covers: A4
  let sync;
  const reported = [];
  const context = setup({ holds: (id) => sync.holds(id), onDeleted: (boardId) => reported.push(boardId) });
  const { world, saves, backup } = context;
  const save = saves.board('b1');
  const content = { whenIdle: () => Promise.resolve() };
  sync = createReconnectSync({
    current: () => ({ boardId: 'b1', type: 'excalidraw', isTv: false, content, save }),
    read: async () => {
      throw gone();
    },
  });
  sync.status(true);
  save.change({ data: { n: 1 } });
  sync.status(false);
  sync.status(true);
  await settle();
  await tryEverything(context);
  assert.deepEqual(reported, ['b1']);
  assert.deepEqual(world.notices, []);
  assert.equal(world.sends.length, 0);
  assert.deepEqual(backup('b1').payload, { data: { n: 'later' } });
});

test('deleting a board from this page says nothing, even if told or answered 404 meanwhile', async () => {
  // covers: A4
  const reported = [];
  const { world, saves } = setup({ onDeleted: (boardId) => reported.push(boardId) });
  saves.board('b1').change({ data: { n: 1 } });
  void saves.board('b1').flush();
  await saves.remove('b1', async () => {
    saves.board('b1').deleted();
    await world.sends[0].fail();
  });
  saves.board('b1').deleted();
  assert.deepEqual(reported, []);
  assert.deepEqual(world.notices, []);
  assert.equal(world.storage.map.size, 0);
});

test('a board whose deletion failed is saved as before', async () => {
  const { world, saves } = setup();
  await assert.rejects(
    saves.remove('b1', async () => {
      throw new Error('injected: delete failed');
    })
  );
  saves.board('b1').change({ data: { n: 1 } });
  void saves.board('b1').flush();
  assert.equal(world.sends.length, 1);
});

test('a TV that finds its board gone on reconnect gives no notice', async () => {
  // covers: A4
  let sync;
  const reported = [];
  const context = setup({ holds: (id) => sync.holds(id), onDeleted: (boardId) => reported.push(boardId) });
  const { world, saves } = context;
  const content = { whenIdle: () => Promise.resolve() };
  sync = createReconnectSync({
    current: () => ({ boardId: 'b1', type: 'excalidraw', isTv: true, content, save: saves.board('b1') }),
    read: async () => {
      throw gone();
    },
  });
  sync.status(true);
  sync.status(false);
  sync.status(true);
  await settle();
  assert.deepEqual(reported, []);
  assert.deepEqual(world.notices, []);
});

test('no scene of a deleted board is sent to other windows any more', async (t) => {
  // covers: A4
  const frames = [];
  class FakeSocket {
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = 1;
    send(frame) {
      frames.push(JSON.parse(frame));
    }
  }
  globalThis.window = { location: { protocol: 'http:', host: 'example.com' } };
  globalThis.WebSocket = FakeSocket;
  t.after(() => {
    delete globalThis.window;
    delete globalThis.WebSocket;
  });
  realtime.connect('presenter', 'b1');
  const { saves } = setup({ onDeleted: (boardId) => realtime.drop(boardId) });
  saves.board('b1').deleted();
  realtime.send({ type: 'excalidraw-sync', boardId: 'b1' });
  realtime.send({ type: 'tldraw-diff', boardId: 'b1' });
  realtime.send({ type: 'excalidraw-sync', boardId: 'b2' });
  realtime.send({ type: 'join-board', boardId: 'b1' });
  assert.deepEqual(
    frames.map((frame) => [frame.type, frame.boardId]),
    [['excalidraw-sync', 'b2'], ['join-board', 'b1']]
  );
});
