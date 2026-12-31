import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { injector } from './inject.mjs';
import { hold } from './stall.mjs';

const dataDir = await mkdtemp(path.join(os.tmpdir(), 'wb-concurrency-'));
process.env.DATA_DIR = dataDir;
const { app } = await import('../server/index.mjs');
const send = injector(app);
after(() => rm(dataDir, { recursive: true, force: true }));

const json = { 'content-type': 'application/json' };
const create = async (title) => {
  const response = await send('POST', '/api/boards', { headers: json, body: JSON.stringify({ title }) });
  return JSON.parse(response.body).board.id;
};
const boardFile = (id) => path.join(dataDir, 'boards', `${id}.json`);
const stored = async (id) => JSON.parse(await readFile(boardFile(id), 'utf8'));
const put = (id, body) => send('PUT', `/api/boards/${id}`, { headers: json, body: JSON.stringify(body) });
const beacon = (id, body) => send('POST', `/api/boards/${id}/beacon`, { headers: json, body: JSON.stringify(body) });

const bystander = await create('Bystander');

// Saves to another board: they finish while a save is held, and take long enough for
// a request sent before them to get as far as it can.
async function saveElsewhere() {
  for (let i = 0; i < 10; i++) assert.equal((await put(bystander, { itemCount: i })).status, 200);
}

const holdWrite = (t, id) => hold(t, 'rename', (_from, to) => to === boardFile(id));

test('saves arriving together each keep the fields they changed', async (t) => {
  // covers: A1
  const id = await create('Original');
  const write = holdWrite(t, id);

  const first = put(id, { title: 'Renamed' });
  await write.entered;
  const second = put(id, { data: { text: 'drawn' } });
  const third = beacon(id, { itemCount: 7 });
  await saveElsewhere();
  write.release();

  assert.deepEqual(
    (await Promise.all([first, second, third])).map((r) => r.status),
    [200, 200, 204],
  );
  const board = await stored(id);
  assert.equal(board.title, 'Renamed');
  assert.deepEqual(board.data, { text: 'drawn' });
  assert.equal(board.itemCount, 7);
});

test('a failed save does not stop the saves behind it', async (t) => {
  const id = await create('Original');
  const write = holdWrite(t, id);

  const first = put(id, { title: 'Lost' });
  await write.entered;
  const second = put(id, { data: { text: 'drawn' } });
  write.fail(Object.assign(new Error('injected: no space left on device'), { code: 'ENOSPC' }));

  assert.equal((await first).status, 500);
  assert.equal((await second).status, 200);
  const board = await stored(id);
  assert.equal(board.title, 'Original');
  assert.deepEqual(board.data, { text: 'drawn' });
});
