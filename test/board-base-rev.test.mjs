// The content of a board has a version; a save based on an older one is refused.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { injector } from './inject.mjs';

const dataDir = await mkdtemp(path.join(os.tmpdir(), 'wb-base-rev-'));
process.env.DATA_DIR = dataDir;
const { app } = await import('../server/index.mjs');
const send = injector(app);
after(() => rm(dataDir, { recursive: true, force: true }));

const json = { 'content-type': 'application/json' };
const parsed = (response) => JSON.parse(response.body);
const create = async () => parsed(await send('POST', '/api/boards')).board.id;
const boardFile = (id) => path.join(dataDir, 'boards', `${id}.json`);
const stored = async (id) => JSON.parse(await readFile(boardFile(id), 'utf8'));
const read = async (id) => parsed(await send('GET', `/api/boards/${id}`));
const listed = async (id) => parsed(await send('GET', '/api/boards')).boards.find((board) => board.id === id);
const put = (id, body) => send('PUT', `/api/boards/${id}`, { headers: json, body: JSON.stringify(body) });
const beacon = (id, body) => send('POST', `/api/boards/${id}/beacon`, { headers: json, body: JSON.stringify(body) });

test('each content write adds one to the version of the board', async () => {
  // covers: A1
  const id = await create();
  assert.equal((await read(id)).contentRev, 0);
  assert.equal((await listed(id)).contentRev, 0);

  assert.equal(parsed(await put(id, { data: { n: 1 } })).board.contentRev, 1);
  assert.equal((await beacon(id, { data: { n: 2 } })).status, 204);
  await put(id, { title: 'Renamed', gridEnabled: true, pageCount: 2 });

  assert.equal((await read(id)).contentRev, 2);
  assert.equal((await listed(id)).contentRev, 2);
});

test('a record written without a version has version 0, and a copy starts over', async () => {
  // covers: A1
  const id = await create();
  const { contentRev: _, ...old } = { ...(await stored(id)), data: { n: 'old' } };
  await writeFile(boardFile(id), JSON.stringify(old));
  assert.equal((await read(id)).contentRev, 0);
  assert.equal('contentRev' in (await stored(id)), false);
  assert.equal(parsed(await put(id, { data: { n: 'new' }, save: { session: 'tab-a', seq: 1 } })).board.contentRev, 1);

  const copy = parsed(await send('POST', `/api/boards/${id}/duplicate`)).board;
  assert.equal(copy.contentRev, 0);
  assert.equal((await read(copy.id)).contentRev, 0);
  assert.equal('recentSaves' in (await stored(copy.id)), false);
});

test('a save based on another version is refused and changes nothing', async () => {
  // covers: A1
  const id = await create();
  assert.equal((await put(id, { data: { n: 1 }, baseRev: 0 })).status, 200);
  const before = await readFile(boardFile(id), 'utf8');

  for (const baseRev of [0, 2]) {
    const late = { data: { n: 'late' }, baseRev, title: 'Late', gridEnabled: true, pageCount: 9, itemCount: 9, save: { session: 'tab-b', seq: 1 } };
    const response = await put(id, late);
    assert.equal(response.status, 409);
    assert.equal(typeof parsed(response).error, 'string');
    assert.deepEqual(parsed(response).board, JSON.parse(before));
    assert.equal((await beacon(id, late)).status, 409);
  }
  assert.equal(await readFile(boardFile(id), 'utf8'), before);
  assert.equal((await listed(id)).title, parsed({ body: before }).title);

  assert.equal((await put(id, { data: { n: 2 }, baseRev: 1 })).status, 200);
  assert.equal((await beacon(id, { data: { n: 3 }, baseRev: 2 })).status, 204);
  assert.equal((await read(id)).contentRev, 3);
  // Only content is checked.
  assert.equal((await put(id, { title: 'Renamed', baseRev: 0 })).status, 200);
  assert.equal((await read(id)).title, 'Renamed');
});

test('a base version that is not a non-negative integer is refused', async () => {
  // covers: A1
  const id = await create();
  for (const baseRev of [-1, 1.5, '0', null]) {
    const body = { data: { n: 1 }, baseRev };
    assert.equal((await put(id, body)).status, 400, `put ${baseRev}`);
    assert.equal((await beacon(id, body)).status, 400, `beacon ${baseRev}`);
  }
  assert.equal((await read(id)).contentRev, 0);
});
