// A save based on an older version is accepted when only its own session has saved since.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { injector } from './inject.mjs';

const dataDir = await mkdtemp(path.join(os.tmpdir(), 'wb-same-session-'));
process.env.DATA_DIR = dataDir;
const { app } = await import('../server/index.mjs');
const send = injector(app);
after(() => rm(dataDir, { recursive: true, force: true }));

const json = { 'content-type': 'application/json' };
const create = async () => JSON.parse((await send('POST', '/api/boards')).body).board.id;
const stored = async (id) => JSON.parse(await readFile(path.join(dataDir, 'boards', `${id}.json`), 'utf8'));
const put = (id, body) => send('PUT', `/api/boards/${id}`, { headers: json, body: JSON.stringify(body) });
const beacon = (id, body) => send('POST', `/api/boards/${id}/beacon`, { headers: json, body: JSON.stringify(body) });
const write = (n, baseRev, seq, session = 'tab-a') => ({ data: { n }, baseRev, save: { session, seq } });

test('a beacon based on the version before its own unanswered save is written', async () => {
  // covers: A1
  const id = await create();
  assert.equal((await put(id, write('first', 0, 1))).status, 200);
  assert.equal((await beacon(id, write('last stroke', 0, 2))).status, 204);
  assert.deepEqual((await stored(id)).data, { n: 'last stroke' });
  assert.equal((await stored(id)).contentRev, 2);
});

test('every version since the base may be from the same session, over PUT and beacon', async () => {
  // covers: A1
  const id = await create();
  await put(id, write('other', 0, 1, 'tab-b'));
  assert.equal((await put(id, write(1, 1, 1))).status, 200);
  assert.equal((await beacon(id, write(2, 1, 2))).status, 204);
  const response = await put(id, write(3, 1, 3));
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(response.body).savedRev, 4);
  assert.equal((await beacon(id, write(4, 2, 4))).status, 204);
  assert.deepEqual((await stored(id)).data, { n: 4 });

  // A late save with an older number is still not written.
  assert.equal((await beacon(id, write('late', 1, 3))).status, 204);
  assert.deepEqual((await stored(id)).data, { n: 4 });
});
