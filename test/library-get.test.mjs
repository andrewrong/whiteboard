import { test, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fsp, { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { injector } from './inject.mjs';

const dataDir = await mkdtemp(path.join(os.tmpdir(), 'wb-get-'));
process.env.DATA_DIR = dataDir;
const { app } = await import('../server/index.mjs');
const send = injector(app);
after(() => rm(dataDir, { recursive: true, force: true }));

const libraryFile = path.join(dataDir, 'excalidraw-library.json');
const rectangle = (id) => ({ id, type: 'rectangle' });
const get = async () => {
  const response = await send('GET', '/api/library');
  return { status: response.status, text: response.body.toString('utf8') };
};

test('a library file that cannot be read gives 500 without the server path', async (t) => {
  // covers: A1
  const originalReadFile = fsp.readFile;
  const injected = mock.method(fsp, 'readFile', async (target, ...rest) => {
    if (target === libraryFile) throw Object.assign(new Error(`EIO: i/o error, read '${libraryFile}'`), { code: 'EIO' });
    return originalReadFile(target, ...rest);
  });
  t.after(() => injected.mock.restore());
  t.mock.method(console, 'error', () => {});

  const response = await get();
  assert.equal(response.status, 500);
  assert.ok(!response.text.includes(dataDir));
});

test('a missing or corrupt library file gives 200 and an empty list', async (t) => {
  t.mock.method(console, 'error', () => {});
  await rm(libraryFile, { force: true });
  assert.deepEqual(await get(), { status: 200, text: '{"libraryItems":[]}' });
  await writeFile(libraryFile, '{"libraryItems":[');
  assert.deepEqual(await get(), { status: 200, text: '{"libraryItems":[]}' });
});

test('only the valid parts of saved items are returned and the file is not rewritten', async () => {
  // covers: A1
  const junk = [null, 7, 'x', [rectangle('el-nested')], { id: 'el-untyped' }, { id: 'el-empty', type: '' }, { type: 3 }];
  const stored = JSON.stringify({
    libraryItems: [
      { id: 'item-mixed', status: 'published', elements: [rectangle('el-1'), ...junk] },
      { id: 'item-junk-only', status: 'published', elements: junk },
      { id: 'item-no-elements', status: 'published' },
      null,
      { id: 'item-good', status: 'published', elements: [rectangle('el-2')] },
    ],
  });
  await writeFile(libraryFile, stored);

  const response = await get();
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(response.text).libraryItems, [
    { id: 'item-mixed', status: 'published', elements: [rectangle('el-1')] },
    { id: 'item-good', status: 'published', elements: [rectangle('el-2')] },
  ]);
  assert.equal(await readFile(libraryFile, 'utf8'), stored);
});
