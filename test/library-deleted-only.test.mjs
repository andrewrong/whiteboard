import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { injector } from './inject.mjs';

const dataDir = await mkdtemp(path.join(os.tmpdir(), 'wb-deleted-'));
process.env.DATA_DIR = dataDir;
const { app } = await import('../server/index.mjs');
const send = injector(app);
after(() => rm(dataDir, { recursive: true, force: true }));

const libraryFile = path.join(dataDir, 'excalidraw-library.json');
const rectangle = (id) => ({ id, type: 'rectangle' });
const deleted = (id) => ({ ...rectangle(id), isDeleted: true });
const kept = { id: 'item-kept', status: 'published', created: 1, elements: [rectangle('el-kept')] };
const gone = { id: 'item-kept', elements: [deleted('el-gone'), deleted('el-gone-2')] };
const good = { id: 'item-good', elements: [rectangle('el-good')] };

beforeEach(() => writeFile(libraryFile, JSON.stringify({ libraryItems: [kept] })));

const stored = async () => JSON.parse(await readFile(libraryFile, 'utf8')).libraryItems;
const json = (method, url, body) =>
  send(method, url, { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

const writers = {
  import: (libraryItems) => json('POST', '/api/library/import', { libraryData: { libraryItems } }),
  PUT: (libraryItems) => json('PUT', '/api/library', { libraryItems }),
};

for (const [writer, write] of Object.entries(writers)) {
  test(`${writer} of only deleted elements returns 400 and keeps the item with the same id`, async () => {
    // covers: A2
    assert.equal((await write([gone])).status, 400);
    assert.deepEqual(await stored(), [kept]);
  });

  test(`${writer} drops an item of only deleted elements and saves the others`, async () => {
    // covers: A2
    assert.equal((await write([gone, good])).status, 200);
    const items = await stored();
    assert.deepEqual(
      items.map((item) => [item.id, item.elements.map((element) => element.id)]),
      writer === 'PUT' ? [['item-good', ['el-good']]] : [['item-kept', ['el-kept']], ['item-good', ['el-good']]],
    );
  });
}
