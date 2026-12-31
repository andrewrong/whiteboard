import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { connect, injector } from './inject.mjs';

const dataDir = await mkdtemp(path.join(os.tmpdir(), 'wb-put-'));
process.env.DATA_DIR = dataDir;
const { app, server } = await import('../server/index.mjs');
const send = injector(app);

// A connected client, to observe what a request broadcasts.
const client = new WebSocket('ws://localhost/ws', { createConnection: () => connect(server) });
const received = [];
client.on('message', (data) => received.push(JSON.parse(data)));
await once(client, 'open');

after(async () => {
  client.terminate();
  await rm(dataDir, { recursive: true, force: true });
});

const libraryFile = path.join(dataDir, 'excalidraw-library.json');
const item = (id) => ({ id, status: 'published', created: 1, elements: [{ id: `${id}-el`, type: 'rectangle' }] });
// Spacing that the server would not write itself, so any rewrite shows.
const saved = Buffer.from(JSON.stringify({ type: 'excalidrawlib', version: 2, libraryItems: [item('item-kept')] }, null, 2));

beforeEach(async () => {
  await updates(); // drop what an earlier test left unread
  await writeFile(libraryFile, saved);
});

const put = (body, contentType = 'application/json') =>
  send('PUT', '/api/library', { headers: { 'content-type': contentType }, body });

// Resolves once every message the server has sent so far has arrived.
async function updates() {
  // Listen first: over an in-memory connection the reply can arrive during ping().
  const answered = once(client, 'pong');
  client.ping();
  await answered;
  return received.splice(0).filter((message) => message.type === 'library-updated');
}

const rejected = {
  'an empty object': ['{}'],
  'no libraryItems': ['{"items":[]}'],
  'libraryItems that is null': ['{"libraryItems":null}'],
  'libraryItems that is a string': ['{"libraryItems":""}'],
  'libraryItems that is a number': ['{"libraryItems":0}'],
  'libraryItems that is false': ['{"libraryItems":false}'],
  'libraryItems that is an object': ['{"libraryItems":{}}'],
  'a body that is a list': ['[]'],
  'a body that is not JSON': ['{"libraryItems":[]}', 'text/plain'],
  'only items that are not items': ['{"libraryItems":[null,7,"x"]}'],
  'only items without elements': ['{"libraryItems":[{"id":"item-kept","elements":[]}]}'],
};

for (const [name, [body, contentType]] of Object.entries(rejected)) {
  test(`PUT with ${name} returns 400 and changes nothing`, async () => {
    // covers: A4
    assert.equal((await put(body, contentType)).status, 400);
    assert.deepEqual(await readFile(libraryFile), saved);
    assert.deepEqual(await updates(), []);
  });
}

test('PUT with an empty list clears the library', async () => {
  const response = await put('{"libraryItems":[]}');
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(await readFile(libraryFile, 'utf8')).libraryItems, []);
  assert.deepEqual(await updates(), [{ type: 'library-updated', count: 0 }]);
});

test('PUT with items replaces the library', async () => {
  const response = await put(JSON.stringify({ libraryItems: [item('item-new')] }));
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(await readFile(libraryFile, 'utf8')).libraryItems, [item('item-new')]);
  assert.deepEqual(await updates(), [{ type: 'library-updated', count: 1 }]);
});
