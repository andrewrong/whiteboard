import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { serveApp } from './listen.mjs';

const dataDir = await mkdtemp(path.join(os.tmpdir(), 'wb-library-'));
process.env.DATA_DIR = dataDir;
const { app, saveBoardUpdate, mergeAndSaveLibrary } = await import('../server/index.mjs');
const http = await serveApp(app);
after(async () => {
  http.close();
  await rm(dataDir, { recursive: true, force: true });
});

await saveBoardUpdate('welcome-demo', { data: { text: '示例' } });
await mergeAndSaveLibrary([{ id: 'item-kept', status: 'published', created: 1, elements: [{ id: 'el-1' }] }]);

async function snapshot() {
  const files = {};
  for (const entry of await readdir(dataDir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    files[path.relative(dataDir, file)] = await readFile(file);
  }
  return files;
}

const badLibraries = {
  'an empty object': {},
  'an empty list': [],
  'empty libraryItems': { libraryItems: [] },
  'an empty v1 library': { library: [] },
  'a number': 42,
  'a string': 'not a library',
  'libraryItems as a string': { libraryItems: 'abc' },
  'libraryItems as an object': { libraryItems: {} },
  'a v1 library as a number': { library: 5 },
  'v1 groups that are not arrays': { library: [{ id: 'el-2' }, 'x'] },
  'items that are not objects': { libraryItems: [null, 7, 'x'] },
  'an item without elements': { libraryItems: [{ id: 'item-new' }] },
  'an item with empty elements': { libraryItems: [{ id: 'item-kept', elements: [] }] },
  'an item whose elements are not a list': { libraryItems: [{ id: 'item-new', elements: 'abc' }] },
  'an empty v2 group': { libraryItems: [[]] },
  'an empty v1 group': { library: [[]] },
  'truncated JSON text as the library': '{"type":"excalidrawlib","libraryItems":[',
};

const requestBodies = {
  ...Object.fromEntries(
    Object.entries(badLibraries).map(([name, libraryData]) => [name, JSON.stringify({ libraryData })]),
  ),
  'a truncated request body': '{"libraryData":{"libraryItems":[{"id":"item-new","elements":[',
};

for (const [name, body] of Object.entries(requestBodies)) {
  test(`importing ${name} returns 400 and changes no file`, { skip: http.skip }, async () => {
    const before = await snapshot();
    const response = await fetch(`${http.base}/api/library/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });
    assert.equal(response.status, 400);
    await response.arrayBuffer();
    assert.deepEqual(await snapshot(), before);
  });
}
