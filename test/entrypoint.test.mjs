import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { skipReason } from './listen.mjs';

const dataDir = await mkdtemp(path.join(os.tmpdir(), 'wb-entry-'));
process.env.DATA_DIR = dataDir;
after(() => rm(dataDir, { recursive: true, force: true }));

const entry = fileURLToPath(new URL('../server/index.mjs', import.meta.url));

// The server does not report which port it got for PORT=0, so reserve a free one first.
async function freePort() {
  const probe = net.createServer().listen(0, '0.0.0.0');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  await once(probe, 'close');
  return port;
}

let port;
let skip = false;
try {
  port = await freePort();
} catch (error) {
  skip = skipReason(error);
}

test('node server/index.mjs listens on PORT and serves the board list', { skip, timeout: 20_000 }, async (t) => {
  const child = spawn(process.execPath, [entry], {
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const exited = once(child, 'exit');
  t.after(async () => {
    child.kill();
    await exited;
  });

  let listening = false;
  for await (const line of createInterface({ input: child.stdout })) {
    if (line.includes(`listening on http://0.0.0.0:${port}`)) {
      listening = true;
      break;
    }
  }
  assert.ok(listening, 'server exited before it started listening');
  child.stdout.resume();

  const response = await fetch(`http://127.0.0.1:${port}/api/boards`);
  assert.equal(response.status, 200);
  assert.ok(Array.isArray((await response.json()).boards));
});
