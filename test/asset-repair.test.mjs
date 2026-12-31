import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { injector } from './inject.mjs';

const dataDir = await mkdtemp(path.join(os.tmpdir(), 'wb-repair-'));
process.env.DATA_DIR = dataDir;
const { app } = await import('../server/index.mjs');
const send = injector(app);
after(() => rm(dataDir, { recursive: true, force: true }));

const goodMeta = JSON.stringify({ contentType: 'image/png', size: 4096, createdAt: 1 });

// What is on disk before the upload: how much of the asset, and the metadata text.
const damaged = {
  'a truncated file and no metadata': { keep: 100, meta: null },
  'a truncated file and good metadata': { keep: 100, meta: goodMeta },
  'an empty file and no metadata': { keep: 0, meta: null },
  'a complete file and no metadata': { keep: 4096, meta: null },
  'a complete file and truncated metadata': { keep: 4096, meta: goodMeta.slice(0, 10) },
  'a complete file and metadata that is null': { keep: 4096, meta: 'null' },
  'a complete file and metadata without a content type': { keep: 4096, meta: '{"size":4096}' },
};

for (const [seed, [name, { keep, meta }]] of Object.entries(damaged).entries()) {
  test(`uploading over ${name} repairs the asset`, async () => {
    // covers: A1
    const bytes = Buffer.from(Array.from({ length: 4096 }, (_, i) => (i + seed) % 256));
    const id = createHash('sha256').update(bytes).digest('hex').slice(0, 24);
    const assetFile = path.join(dataDir, 'assets', id);
    const metaFile = path.join(dataDir, 'assets-meta', `${id}.json`);
    await writeFile(assetFile, bytes.subarray(0, keep));
    if (meta !== null) await writeFile(metaFile, meta);

    const upload = await send('POST', '/api/assets', { headers: { 'content-type': 'image/png' }, body: bytes });
    assert.equal(upload.status, 201);
    assert.deepEqual(JSON.parse(upload.body), { id, url: `/api/assets/${id}`, contentType: 'image/png' });

    const read = await send('GET', `/api/assets/${id}`);
    assert.equal(read.status, 200);
    assert.equal(read.headers['content-type'], 'image/png');
    assert.deepEqual(read.body, bytes);
    assert.equal(JSON.parse(await readFile(metaFile, 'utf8')).contentType, 'image/png');
  });
}
