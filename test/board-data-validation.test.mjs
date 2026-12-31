import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { injector } from './inject.mjs';

const dataDir = await mkdtemp(path.join(os.tmpdir(), 'wb-data-'));
process.env.DATA_DIR = dataDir;
const { app } = await import('../server/index.mjs');
const send = injector(app);
after(() => rm(dataDir, { recursive: true, force: true }));

const id = 'welcome-demo';
const boardFile = path.join(dataDir, 'boards', `${id}.json`);
const stored = async () => JSON.parse(await readFile(boardFile, 'utf8'));
const request = (method, url, body, contentType = 'application/json') =>
  send(method, url, { headers: { 'content-type': contentType }, body: JSON.stringify(body) });

const saves = {
  PUT: (body) => request('PUT', `/api/boards/${id}`, body),
  'beacon as JSON': (body) => request('POST', `/api/boards/${id}/beacon`, body),
  'beacon as text': (body) => request('POST', `/api/boards/${id}/beacon`, body, 'text/plain'),
};
const badData = { null: null, 'an array': [{ id: 'el' }], 'a string': 'drawing', 'a number': 0, 'a boolean': false };

assert.equal((await saves.PUT({ data: { text: 'kept' } })).status, 200);

for (const [how, save] of Object.entries(saves)) {
  for (const [name, data] of Object.entries(badData)) {
    test(`${how} with data that is ${name} returns 400 and leaves the board alone`, async () => {
      // covers: A5
      const before = await readFile(boardFile);
      assert.equal((await save({ title: 'overwritten', gridEnabled: false, data })).status, 400);
      assert.deepEqual(await readFile(boardFile), before);
    });
  }

  test(`${how} without data saves the other fields and keeps the content`, async () => {
    assert.equal((await saves.PUT({ data: { text: 'kept' } })).status, 200);
    assert.ok((await save({ title: `Titled by ${how}`, gridEnabled: false })).status < 300);
    const board = await stored();
    assert.equal(board.title, `Titled by ${how}`);
    assert.deepEqual(board.data, { text: 'kept' });
  });
}

test('a board that never had content can still be duplicated', async () => {
  const created = JSON.parse((await request('POST', '/api/boards', { data: null })).body).board;
  assert.equal((await request('POST', `/api/boards/${created.id}/duplicate`, {})).status, 201);
});
