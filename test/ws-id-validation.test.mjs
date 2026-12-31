import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { connect, injector } from './inject.mjs';

const dataDir = await mkdtemp(path.join(os.tmpdir(), 'wb-ws-ids-'));
process.env.DATA_DIR = dataDir;
const { app, server } = await import('../server/index.mjs');
after(() => rm(dataDir, { recursive: true, force: true }));

const created = await injector(app)('POST', '/api/boards', {
  headers: { 'content-type': 'application/json' },
  body: '{}',
});
const otherBoard = JSON.parse(created.body).board.id;

// Connects in memory and queues messages, so that the test runs where listening is forbidden.
async function open(t, query = '') {
  const socket = new WebSocket(`ws://example.com/ws${query}`, { createConnection: () => connect(server) });
  t.after(() => socket.terminate());
  const queue = [];
  let wake = () => {};
  socket.on('message', (data) => {
    queue.push(JSON.parse(data));
    wake();
  });
  // Resolves with the first message of one of these types, dropping the ones before it.
  async function next(...types) {
    for (;;) {
      while (queue.length) {
        const message = queue.shift();
        if (types.includes(message.type)) return message;
      }
      await new Promise((resolve) => (wake = resolve));
    }
  }
  await next('welcome');
  return { next, send: (message) => socket.send(JSON.stringify(message)) };
}

// All but the last two would be rewritten to "room".
const longRoom = 'r'.repeat(64);
const badIds = ['ro.om', 'room!', 'room ', '../room', `${longRoom}r`, ''];
const types = ['laser', 'viewport', 'tldraw-diff', 'excalidraw-sync'];

test('a message with a bad board id reaches no board', { timeout: 10_000 }, async (t) => {
  // covers: A2
  const sender = await open(t, '?boardId=room');
  const viewers = [await open(t, '?boardId=room'), await open(t, `?boardId=${longRoom}`)];

  for (const type of types) {
    for (const boardId of badIds) sender.send({ type, boardId, mark: 'bad' });
  }
  sender.send({ type: 'laser', boardId: 'room', mark: 'good' });
  sender.send({ type: 'laser', boardId: longRoom, mark: 'good' });
  for (const viewer of viewers) {
    assert.equal((await viewer.next(...types)).mark, 'good');
  }
});

test('a bad board id does not change the stage or the board of a connection', { timeout: 10_000 }, async (t) => {
  // covers: A2
  const sender = await open(t);
  const member = await open(t, '?boardId=room');

  sender.send({ type: 'present-board', boardId: 'welcome-demo!' });
  sender.send({ type: 'present-board', boardId: otherBoard });
  assert.equal((await member.next('stage-change')).boardId, otherBoard);

  member.send({ type: 'join-board', role: 'tv', boardId: 'welcome.-demo' });
  // An accepted role change would be answered with tv-status before this stage change.
  member.send({ type: 'present-board', boardId: otherBoard });
  assert.equal((await member.next('stage-change', 'tv-status')).type, 'stage-change');

  sender.send({ type: 'laser', boardId: 'room', mark: 'still here' });
  assert.equal((await member.next('laser')).mark, 'still here');
});

test('a connection with a bad board id is on no board and keeps working', { timeout: 10_000 }, async (t) => {
  // covers: A2
  const stray = await open(t, '?boardId=ro.om');
  const viewer = await open(t, '?boardId=room');
  const sender = await open(t);

  // Without an id of its own, a message goes to the board of the connection.
  stray.send({ type: 'laser', mark: 'no board' });
  stray.send({ type: 'laser', boardId: 'room', mark: 'named' });
  assert.equal((await viewer.next('laser')).mark, 'named');

  sender.send({ type: 'laser', boardId: 'room' });
  // A stage change reaches everyone, so it arrives after any laser still sent to the stray.
  sender.send({ type: 'present-board', boardId: otherBoard });
  sender.send({ type: 'present-board', boardId: 'welcome-demo' });
  assert.equal((await stray.next('laser', 'stage-change')).type, 'stage-change');
});

test('join-board with a null board id still leaves the board', { timeout: 10_000 }, async (t) => {
  const sender = await open(t);
  const leaver = await open(t, '?boardId=room');

  leaver.send({ type: 'join-board', role: 'tv', boardId: null });
  await leaver.next('tv-status');
  sender.send({ type: 'laser', boardId: 'room' });
  sender.send({ type: 'present-board', boardId: otherBoard });
  assert.equal((await leaver.next('laser', 'stage-change')).type, 'stage-change');
});
