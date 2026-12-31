import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { injector } from './inject.mjs';

const dataDir = await mkdtemp(path.join(os.tmpdir(), 'wb-junk-'));
process.env.DATA_DIR = dataDir;
const { app } = await import('../server/index.mjs');
const send = injector(app);
after(() => rm(dataDir, { recursive: true, force: true }));

const libraryFile = path.join(dataDir, 'excalidraw-library.json');
const rectangle = (id) => ({ id, type: 'rectangle' });
const kept = { id: 'item-kept', status: 'published', created: 1, elements: [rectangle('el-kept')] };

beforeEach(() => writeFile(libraryFile, JSON.stringify({ libraryItems: [kept] })));

const stored = async () => JSON.parse(await readFile(libraryFile, 'utf8')).libraryItems;
const json = (method, url, body) =>
  send(method, url, { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const importLibrary = (libraryData) => json('POST', '/api/library/import', { libraryData });
const putLibrary = (libraryData) => json('PUT', '/api/library', libraryData);

const junk = {
  null: null,
  'a number': 7,
  'a string': 'x',
  'a list': [rectangle('el-nested')],
  'an object without a type': { id: 'el-untyped' },
  'an object with an empty type': { id: 'el-empty', type: '' },
  'an object whose type is not a string': { id: 'el-num', type: 3 },
};

// Each builds a library with one item holding the junk and one good item.
const formats = {
  'v2 item': (bad) => ({
    libraryItems: [
      { id: 'item-kept', elements: [rectangle('el-new'), bad] },
      { id: 'item-good', elements: [rectangle('el-good')] },
    ],
  }),
  'v2 group': (bad) => ({ libraryItems: [[rectangle('el-new'), bad], [rectangle('el-good')]] }),
  'v1 group': (bad) => ({ library: [[rectangle('el-new'), bad], [rectangle('el-good')]] }),
};

const elementIds = (items) => items.map((item) => item.elements.map((element) => element.id));

for (const [format, build] of Object.entries(formats)) {
  for (const [name, bad] of Object.entries(junk)) {
    test(`importing a ${format} with ${name} drops the whole item and saves the others`, async () => {
      // covers: A5
      const response = await importLibrary(build(bad));
      assert.equal(response.status, 200);
      assert.equal(JSON.parse(response.body).importedCount, 1);
      const [first, ...added] = await stored();
      assert.deepEqual(first, kept);
      assert.deepEqual(elementIds(added), [['el-good']]);
    });
  }
}

for (const [name, bad] of Object.entries(junk)) {
  test(`PUT drops an item with ${name} and saves the others`, async () => {
    // covers: A5
    const response = await putLibrary(formats['v2 item'](bad));
    assert.equal(response.status, 200);
    assert.deepEqual(elementIds(await stored()), [['el-good']]);
  });

  test(`an import with only an item with ${name} returns 400 and changes nothing`, async () => {
    // covers: A5
    const before = await readFile(libraryFile);
    const response = await importLibrary({ libraryItems: [{ id: 'item-kept', elements: [bad] }] });
    assert.equal(response.status, 400);
    assert.deepEqual(await readFile(libraryFile), before);
  });
}

test('deleted elements are removed from a group before it is checked', async () => {
  const response = await importLibrary({ library: [[rectangle('el-live'), { id: 'el-gone', isDeleted: true }]] });
  assert.equal(response.status, 200);
  assert.deepEqual(elementIds((await stored()).slice(1)), [['el-live']]);
});

test('an element type the server does not know is kept', async () => {
  const response = await importLibrary({ libraryItems: [{ id: 'item-old', elements: [{ id: 'el-1', type: 'draw' }] }] });
  assert.equal(response.status, 200);
  assert.deepEqual(elementIds((await stored()).slice(1)), [['el-1']]);
});
