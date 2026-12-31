import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const dataDir = await mkdtemp(path.join(os.tmpdir(), 'wb-import-'));
process.env.DATA_DIR = dataDir;
after(() => rm(dataDir, { recursive: true, force: true }));

const serverUrl = new URL('../server/index.mjs', import.meta.url).href;

// The importer counts listen() calls and never calls process.exit(), so it only ends
// if the imported module leaves nothing holding the event loop open.
const importer = `
  import http from 'node:http';
  let listenCalls = 0;
  const listen = http.Server.prototype.listen;
  http.Server.prototype.listen = function (...args) {
    listenCalls++;
    return listen.apply(this, args);
  };
  await import(${JSON.stringify(serverUrl)});
  process.on('exit', () => process.stdout.write('listenCalls=' + listenCalls));
`;

test('importing the server does not listen and lets the importer exit', async () => {
  // covers: A1
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '--eval', importer], {
    env: { ...process.env, PORT: '0' },
    timeout: 10_000,
  });
  assert.match(stdout, /listenCalls=0$/);
});
