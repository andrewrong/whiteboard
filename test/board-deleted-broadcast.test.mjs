// The server tells every connection on a board that it has been deleted. The connections
// are in memory, so that this also runs in sandboxes that forbid listening.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { connect, injector } from './inject.mjs';
import { hold } from './stall.mjs';

const dataDir = await mkdtemp(path.join(os.tmpdir(), 'wb-deleted-'));
process.env.DATA_DIR = dataDir;
const { app, server } = await import('../server/index.mjs');
const send = injector(app);
after(() => rm(dataDir, { recursive: true, force: true }));

const create = async () => JSON.parse((await send('POST', '/api/boards')).body).board.id;
const remove = async (id) => (await send('DELETE', `/api/boards/${id}`)).status;
const boardFile = (id) => path.join(dataDir, 'boards', `${id}.json`);

// A connection that collects what it receives. `marked` resolves with everything up to
// the laser message of that mark.
async function open(t, query) {
  const socket = new WebSocket(`ws://localhost/ws${query}`, { createConnection: () => connect(server) });
  const received = [];
  let wake = () => {};
  socket.on('message', (data) => {
    received.push(JSON.parse(data));
    wake();
  });
  await new Promise((resolve, reject) => socket.once('open', resolve).once('error', reject));
  t.after(() => socket.terminate());
  const marked = async (mark) => {
    while (!received.some((message) => message.mark === mark)) await new Promise((resolve) => (wake = resolve));
    return received.filter((message) => message.type === 'board-deleted');
  };
  return { marked, send: (message) => socket.send(JSON.stringify(message)) };
}

test('every connection on the deleted board is told, and no other', { timeout: 10_000 }, async (t) => {
  // covers: A5
  const id = await create();
  const other = await create();
  const first = await open(t, `?boardId=${id}`);
  const tv = await open(t, `?role=tv&boardId=${id}`);
  const elsewhere = await open(t, `?boardId=${other}`);
  const sender = await open(t, '');

  assert.equal(await remove(id), 200);
  // Sent after the delete, so it arrives after anything the delete sent.
  for (const boardId of [id, other]) sender.send({ type: 'laser', boardId, mark: 'done' });
  for (const client of [first, tv]) {
    assert.deepEqual(await client.marked('done'), [{ type: 'board-deleted', boardId: id }]);
  }
  assert.deepEqual(await elsewhere.marked('done'), []);
});

test('a failed delete tells nobody', { timeout: 10_000 }, async (t) => {
  const id = await create();
  const viewer = await open(t, `?boardId=${id}`);
  const sender = await open(t, '');
  const removal = hold(t, 'unlink', (target) => target === boardFile(id));
  const failed = remove(id);
  await removal.entered;
  removal.fail(Object.assign(new Error('injected: permission denied'), { code: 'EACCES' }));
  assert.equal(await failed, 500);
  sender.send({ type: 'laser', boardId: id, mark: 'done' });
  assert.deepEqual(await viewer.marked('done'), []);
});
