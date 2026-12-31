import { test, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fsp, { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { injector } from './inject.mjs';

const dataDir = await mkdtemp(path.join(os.tmpdir(), 'wb-asset-failure-'));
process.env.DATA_DIR = dataDir;
const { app } = await import('../server/index.mjs');
const send = injector(app);
after(() => rm(dataDir, { recursive: true, force: true }));

const assetsDir = path.join(dataDir, 'assets');
const diskFull = () => Object.assign(new Error('injected: no space left on device'), { code: 'ENOSPC' });
const originalWriteFile = fsp.writeFile;

const faults = {
  'writing the bytes fails': ['writeFile', async () => { throw diskFull(); }],
  'the bytes are only partly written': [
    'writeFile',
    async (target, content, options) => {
      await originalWriteFile(target, content.subarray(0, content.length / 2), options);
      throw diskFull();
    },
  ],
  'renaming into place fails': ['rename', async () => { throw diskFull(); }],
};

for (const [seed, [name, [method, fault]]] of Object.entries(faults).entries()) {
  test(`when ${name}, the upload fails without leaving a partial asset and a retry works`, async (t) => {
    // covers: A2
    const bytes = Buffer.from(Array.from({ length: 4096 }, (_, i) => (i + seed) % 256));
    const id = createHash('sha256').update(bytes).digest('hex').slice(0, 24);
    const upload = () => send('POST', '/api/assets', { headers: { 'content-type': 'image/png' }, body: bytes });
    const before = await readdir(assetsDir);

    const injected = mock.method(fsp, method, fault);
    t.after(() => injected.mock.restore());
    assert.equal((await upload()).status, 500);
    injected.mock.restore();
    // Neither the asset nor a leftover temp file.
    assert.deepEqual(await readdir(assetsDir), before);

    assert.equal((await upload()).status, 201);
    assert.deepEqual((await send('GET', `/api/assets/${id}`)).body, bytes);
  });
}
