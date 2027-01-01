import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { injector } from './inject.mjs';

const dataDir = await mkdtemp(path.join(os.tmpdir(), 'wb-save-seq-'));
process.env.DATA_DIR = dataDir;
const { app } = await import('../server/index.mjs');
const send = injector(app);
after(() => rm(dataDir, { recursive: true, force: true }));

const json = { 'content-type': 'application/json' };
const create = async () => {
  const response = await send('POST', '/api/boards', { headers: json, body: JSON.stringify({ title: 'Plan' }) });
  return JSON.parse(response.body).board.id;
};
const stored = async (id) => JSON.parse(await readFile(path.join(dataDir, 'boards', `${id}.json`), 'utf8'));
const put = (id, body) => send('PUT', `/api/boards/${id}`, { headers: json, body: JSON.stringify(body) });
const beacon = (id, body) => send('POST', `/api/boards/${id}/beacon`, { headers: json, body: JSON.stringify(body) });
const save = (session, seq) => ({ session, seq });

test('a numbered content save records the highest number of its source in the board', async () => {
  // covers: A1
  const id = await create();
  assert.equal((await put(id, { data: { n: 1 }, save: save('tab-a', 3) })).status, 200);
  assert.equal((await beacon(id, { data: { n: 2 }, save: save('tab-a', 5) })).status, 204);

  const expected = [{ session: 'tab-a', seq: 5, rev: 2, since: 1 }];
  assert.deepEqual((await stored(id)).recentSaves, expected);
  assert.deepEqual(JSON.parse((await send('GET', `/api/boards/${id}`)).body).recentSaves, expected);
  const list = JSON.parse((await send('GET', '/api/boards')).body).boards;
  assert.equal('recentSaves' in list.find((board) => board.id === id), false);
});

test('a repeated or late save of a source does not replace newer content', async () => {
  // covers: A1
  const id = await create();
  await put(id, { data: { n: 5 }, pageCount: 5, itemCount: 50, save: save('tab-a', 5) });
  const newest = await stored(id);

  for (const seq of [5, 4]) {
    const late = { data: { n: seq - 10 }, pageCount: 1, itemCount: 1, save: save('tab-a', seq) };
    assert.equal((await put(id, late)).status, 200);
    assert.equal((await beacon(id, late)).status, 204);
  }
  assert.deepEqual(await stored(id), newest);

  // The title and the grid of a late save are still applied.
  await put(id, { data: { n: 1 }, title: 'Renamed', gridEnabled: true, save: save('tab-a', 1) });
  const renamed = await stored(id);
  assert.equal(renamed.title, 'Renamed');
  assert.equal(renamed.gridEnabled, true);
  assert.deepEqual(renamed.data, { n: 5 });
  assert.equal(renamed.contentUpdatedAt, newest.contentUpdatedAt);
  assert.deepEqual(renamed.recentSaves, [{ session: 'tab-a', seq: 5, rev: 1 }]);

  // Another source has numbers of its own.
  await put(id, { data: { n: 'b' }, save: save('tab-b', 1) });
  assert.deepEqual((await stored(id)).data, { n: 'b' });
  assert.deepEqual((await stored(id)).recentSaves, [
    { session: 'tab-a', seq: 5, rev: 1 },
    { session: 'tab-b', seq: 1, rev: 2 },
  ]);
});
