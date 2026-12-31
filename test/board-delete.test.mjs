import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { injector } from './inject.mjs';
import { hold } from './stall.mjs';

const dataDir = await mkdtemp(path.join(os.tmpdir(), 'wb-delete-'));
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
const listed = async (id) => JSON.parse((await send('GET', '/api/boards')).body).boards.some((b) => b.id === id);
const put = (id, body) => send('PUT', `/api/boards/${id}`, { headers: json, body: JSON.stringify(body) });
const beacon = (id, body) => send('POST', `/api/boards/${id}/beacon`, { headers: json, body: JSON.stringify(body) });
const remove = (id) => send('DELETE', `/api/boards/${id}`);

const bystander = await create('Bystander');

// Saves to another board: they finish while a request is held, and take long enough for
// a request sent before them to get as far as it can.
async function saveElsewhere() {
  for (let i = 0; i < 10; i++) assert.equal((await put(bystander, { itemCount: i })).status, 200);
}

async function assertGone(id) {
  assert.equal(existsSync(boardFile(id)), false);
  assert.equal(await listed(id), false);
}

test('a delete arriving during a save leaves no board behind', async (t) => {
  // covers: A2
  const id = await create('Doomed');
  const write = hold(t, 'rename', (_from, to) => to === boardFile(id));

  const save = put(id, { data: { text: 'late' } });
  await write.entered;
  const deletion = remove(id);
  await saveElsewhere();
  write.release();

  assert.equal((await save).status, 200);
  assert.equal((await deletion).status, 200);
  await assertGone(id);
});

test('saves arriving during a delete do not bring the board back', async (t) => {
  // covers: A2
  const id = await create('Doomed');
  const removal = hold(t, 'unlink', (target) => target === boardFile(id));

  const deletion = remove(id);
  await removal.entered;
  const save = put(id, { data: { text: 'late' } });
  const lastWords = beacon(id, { data: { text: 'later' } });
  await saveElsewhere();
  removal.release();

  assert.equal((await deletion).status, 200);
  assert.equal((await save).status, 404);
  await lastWords;
  await assertGone(id);
});

test('a board whose file cannot be deleted stays in the list', async (t) => {
  // covers: A2
  const id = await create('Stubborn');
  const removal = hold(t, 'unlink', (target) => target === boardFile(id));

  const deletion = remove(id);
  await removal.entered;
  removal.fail(Object.assign(new Error('injected: permission denied'), { code: 'EACCES' }));

  assert.equal((await deletion).status, 500);
  assert.equal(existsSync(boardFile(id)), true);
  assert.equal(await listed(id), true);
});

test('deleting a board whose file is already gone succeeds', async () => {
  const id = await create('Vanished');
  await unlink(boardFile(id));

  assert.equal((await remove(id)).status, 200);
  await assertGone(id);
});
