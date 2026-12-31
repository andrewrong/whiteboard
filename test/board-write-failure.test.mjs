import { test, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fsp, { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { serveApp } from './listen.mjs';

const dataDir = await mkdtemp(path.join(os.tmpdir(), 'wb-failure-'));
process.env.DATA_DIR = dataDir;
const { app, saveBoardUpdate } = await import('../server/index.mjs');
const http = await serveApp(app);
after(async () => {
  http.close();
  await rm(dataDir, { recursive: true, force: true });
});

// The starter board that the server creates in an empty DATA_DIR.
const id = 'welcome-demo';
const boardFile = path.join(dataDir, 'boards', `${id}.json`);
const diskFull = () => Object.assign(new Error('injected: no space left on device'), { code: 'ENOSPC' });
const originalWriteFile = fsp.writeFile;

const faults = {
  'writing the temp file fails': ['writeFile', async () => { throw diskFull(); }],
  'the temp file is only partly written': [
    'writeFile',
    async (target, content, options) => {
      await originalWriteFile(target, content.slice(0, content.length / 2), options);
      throw diskFull();
    },
  ],
  'renaming the temp file fails': ['rename', async () => { throw diskFull(); }],
};

async function assertSaveFailsSafely(t, method, fault, save) {
  await saveBoardUpdate(id, { data: { version: 'old', text: '旧内容' } });
  const before = await readFile(boardFile);

  const injected = mock.method(fsp, method, fault);
  t.after(() => injected.mock.restore());
  await save({ data: { version: 'new', text: '新内容'.repeat(1000) } });
  assert.equal(injected.mock.callCount(), 1);
  injected.mock.restore();

  assert.deepEqual(await readFile(boardFile), before);
}

for (const [name, [method, fault]] of Object.entries(faults)) {
  test(`when ${name}, the save is rejected and the old board survives`, async (t) => {
    await assertSaveFailsSafely(t, method, fault, (payload) =>
      assert.rejects(saveBoardUpdate(id, payload), { code: 'ENOSPC' }),
    );
    assert.deepEqual(JSON.parse(await readFile(boardFile, 'utf8')).data, { version: 'old', text: '旧内容' });

    await saveBoardUpdate(id, { data: { version: 'retried' } });
    assert.deepEqual(JSON.parse(await readFile(boardFile, 'utf8')).data, { version: 'retried' });
  });

  test(`when ${name}, the HTTP save reports the failure`, { skip: http.skip }, async (t) => {
    const url = `${http.base}/api/boards/${id}`;
    const request = (method, body) =>
      fetch(url, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

    await assertSaveFailsSafely(t, method, fault, async (payload) => {
      assert.equal((await request('PUT', payload)).status, 500);
    });
    assert.deepEqual((await (await fetch(url)).json()).data, { version: 'old', text: '旧内容' });

    assert.equal((await request('PUT', { data: { version: 'retried' } })).status, 200);
    assert.deepEqual((await (await fetch(url)).json()).data, { version: 'retried' });
  });
}
