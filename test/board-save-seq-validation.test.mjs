import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { injector } from './inject.mjs';

const dataDir = await mkdtemp(path.join(os.tmpdir(), 'wb-save-seq-validation-'));
process.env.DATA_DIR = dataDir;
const { app } = await import('../server/index.mjs');
const send = injector(app);
after(() => rm(dataDir, { recursive: true, force: true }));

const json = { 'content-type': 'application/json' };
const create = async () => {
  const response = await send('POST', '/api/boards', { headers: json, body: JSON.stringify({ title: 'Plan' }) });
  return JSON.parse(response.body).board.id;
};
const fileBytes = (id) => readFile(path.join(dataDir, 'boards', `${id}.json`));
const stored = async (id) => JSON.parse((await fileBytes(id)).toString('utf8'));
const put = (id, body) => send('PUT', `/api/boards/${id}`, { headers: json, body: JSON.stringify(body) });
const beacon = (id, body) => send('POST', `/api/boards/${id}/beacon`, { headers: json, body: JSON.stringify(body) });

test('a badly formed save number is refused and the board file is not touched', async () => {
  // covers: A2
  const id = await create();
  await put(id, { data: { n: 1 }, save: { session: 'tab-a', seq: 1 } });
  const before = await fileBytes(id);
  const bad = [
    null,
    'tab-a',
    [],
    {},
    { session: 'tab-a' },
    { seq: 2 },
    { session: '', seq: 2 },
    { session: 'a'.repeat(65), seq: 2 },
    { session: 'tab a', seq: 2 },
    { session: 7, seq: 2 },
    { session: 'tab-a', seq: 0 },
    { session: 'tab-a', seq: -1 },
    { session: 'tab-a', seq: 1.5 },
    { session: 'tab-a', seq: '2' },
    { session: 'tab-a', seq: Number.MAX_SAFE_INTEGER + 1 },
  ];
  for (const save of bad) {
    const body = { data: { n: 2 }, title: 'Renamed', save };
    assert.equal((await put(id, body)).status, 400, `PUT ${JSON.stringify(save)}`);
    assert.equal((await beacon(id, body)).status, 400, `beacon ${JSON.stringify(save)}`);
  }
  assert.deepEqual(await fileBytes(id), before);
});

test('a save without a number still succeeds', async () => {
  const id = await create();
  assert.equal((await put(id, { data: { n: 1 } })).status, 200);
  assert.equal((await beacon(id, { data: { n: 2 } })).status, 204);
  const board = await stored(id);
  assert.deepEqual(board.data, { n: 2 });
  assert.equal('recentSaves' in board, false);
});

test('a board keeps the 20 most recently used sources, whatever their names', async () => {
  // covers: A2
  const id = await create();
  const names = ['constructor', '__proto__', '1', ...Array.from({ length: 17 }, (_, i) => `tab-${i}`)];
  for (const session of names) {
    assert.equal((await put(id, { data: { session }, save: { session, seq: 2 } })).status, 200);
  }
  // Using the oldest source again, even with a late save, keeps it; the next oldest goes.
  await put(id, { data: { late: true }, save: { session: 'constructor', seq: 1 } });
  await put(id, { data: { late: true }, save: { session: 'newcomer', seq: 1 } });

  const { recentSaves } = await stored(id);
  assert.deepEqual(
    recentSaves.map((entry) => entry.session),
    [...names.slice(2), 'constructor', 'newcomer'],
  );
  assert.deepEqual(recentSaves.at(-2), { session: 'constructor', seq: 2, rev: 1 });
});

test('a duplicated board does not carry the save records of its source board', async () => {
  // covers: A2
  const id = await create();
  await put(id, { data: { n: 1 }, save: { session: 'tab-a', seq: 9 } });
  const response = await send('POST', `/api/boards/${id}/duplicate`);
  assert.equal(response.status, 201);
  const copy = await stored(JSON.parse(response.body).board.id);
  assert.equal('recentSaves' in copy, false);
  assert.deepEqual(copy.data, { n: 1 });
});
