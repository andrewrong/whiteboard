import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fsp, { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { injector } from './inject.mjs';

const dataDir = await mkdtemp(path.join(os.tmpdir(), 'wb-errors-'));
process.env.DATA_DIR = dataDir;
const { app } = await import('../server/index.mjs');
const send = injector(app);
after(() => rm(dataDir, { recursive: true, force: true }));

await writeFile(path.join(dataDir, 'assets', 'stored'), 'bytes');
await writeFile(path.join(dataDir, 'assets-meta', 'stored.json'), '{"contentType":"image/png"}');

const board = '/api/boards/welcome-demo';
const json = (body) => ({ headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const bytes = (type) => ({ headers: { 'content-type': type }, body: 'new bytes' });
const item = { id: 'item-1', status: 'published', created: 1, elements: [{ id: 'el-1', type: 'rectangle' }] };

// Operation: the file system call that fails, and the request.
const operations = {
  'creating a board': ['writeFile', 'POST', '/api/boards', json({})],
  'reading a board': ['readFile', 'GET', board],
  'saving a board': ['writeFile', 'PUT', board, json({ title: 'renamed' })],
  'a beacon save': ['writeFile', 'POST', `${board}/beacon`, json({ title: 'renamed' })],
  'duplicating a board': ['writeFile', 'POST', `${board}/duplicate`],
  'deleting a board': ['unlink', 'DELETE', board],
  'uploading an asset': ['writeFile', 'POST', '/api/assets', bytes('image/png')],
  'looking up an asset': ['stat', 'GET', '/api/assets/stored'],
  'reading asset metadata': ['readFile', 'GET', '/api/assets/stored'],
  'rendering a PDF': ['mkdtemp', 'POST', '/api/pdf/render', bytes('application/pdf')],
  'reading the library': ['readFile', 'GET', '/api/library'],
  'saving the library': ['writeFile', 'PUT', '/api/library', json({ libraryItems: [item] })],
  'importing into the library': ['writeFile', 'POST', '/api/library/import', json({ libraryData: { libraryItems: [item] } })],
};

for (const [name, [method, verb, url, options]] of Object.entries(operations)) {
  test(`${name} that fails inside the server returns 500 without server paths`, { timeout: 10_000 }, async (t) => {
    // covers: A4
    const failing = path.join(dataDir, 'failing-file');
    const injected = t.mock.method(fsp, method, async () => {
      throw Object.assign(new Error(`EIO: i/o error, ${method} '${failing}'`), { code: 'EIO' });
    });
    const logged = t.mock.method(console, 'error', () => {});

    const response = await send(verb, url, options);
    injected.mock.restore();

    assert.equal(response.status, 500);
    const text = response.body.toString('utf8');
    assert.ok(!text.includes(dataDir) && !text.includes('EIO'), text);
    assert.ok(text.length < 100, text);
    assert.ok(logged.mock.callCount() > 0, 'the failure is not logged');
  });
}
