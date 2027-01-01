// The server tells every connection on a board which version a content write produced. The
// connections are in memory, so that this also runs in sandboxes that forbid listening.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { connect, injector } from './inject.mjs';

const dataDir = await mkdtemp(path.join(os.tmpdir(), 'wb-saved-'));
process.env.DATA_DIR = dataDir;
const { app, server } = await import('../server/index.mjs');
const send = injector(app);
after(() => rm(dataDir, { recursive: true, force: true }));

const json = { 'content-type': 'application/json' };
const create = async () => JSON.parse((await send('POST', '/api/boards')).body).board.id;
const put = async (id, body) =>
  (await send('PUT', `/api/boards/${id}`, { headers: json, body: JSON.stringify(body) })).status;
const beacon = async (id, body) =>
  (await send('POST', `/api/boards/${id}/beacon`, { headers: json, body: JSON.stringify(body) })).status;

// A connection that collects what it receives. `marked` resolves with the board-saved
// messages that arrived before the laser message of that mark.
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
    return received.filter((message) => message.type === 'board-saved');
  };
  return { marked, send: (message) => socket.send(JSON.stringify(message)) };
}

test('every connection on the board is told the new version of a content write', { timeout: 10_000 }, async (t) => {
  // covers: A3
  const id = await create();
  const other = await create();
  const presenter = await open(t, `?boardId=${id}`);
  const tv = await open(t, `?role=tv&boardId=${id}`);
  const elsewhere = await open(t, `?boardId=${other}`);
  const sender = await open(t, '');

  const first = { data: { n: 1 }, baseRev: 0, save: { session: 'tab-a', seq: 1 } };
  assert.equal(await put(id, first), 200);
  assert.equal(await beacon(id, { data: { n: 2 }, baseRev: 1 }), 204);
  // Refused, resent, and without content: none of these is a write of the content.
  assert.equal(await put(id, { data: { n: 'late' }, baseRev: 0 }), 409);
  assert.equal(await beacon(id, { data: { n: 'late' }, baseRev: 0 }), 409);
  assert.equal(await put(id, first), 200);
  assert.equal(await beacon(id, first), 204);
  assert.equal(await put(id, { title: 'Renamed', gridEnabled: true }), 200);

  // Sent after the saves, so it arrives after anything they sent.
  for (const boardId of [id, other]) sender.send({ type: 'laser', boardId, mark: 'done' });
  for (const client of [presenter, tv]) {
    assert.deepEqual(await client.marked('done'), [
      { type: 'board-saved', boardId: id, contentRev: 1 },
      { type: 'board-saved', boardId: id, contentRev: 2 },
    ]);
  }
  assert.deepEqual(await elsewhere.marked('done'), []);
});
