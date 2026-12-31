import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { serveServer } from './listen.mjs';
import { connect } from './ws-client.mjs';

const dataDir = await mkdtemp(path.join(os.tmpdir(), 'wb-frame-'));
process.env.DATA_DIR = dataDir;
const { server } = await import('../server/index.mjs');
const http = await serveServer(server);
after(async () => {
  http.close();
  await rm(dataDir, { recursive: true, force: true });
});

// Upgrades a raw TCP connection, sends the bytes as they are, and waits for the server to drop it.
async function sendRawFrame(bytes) {
  const socket = net.connect(Number(new URL(http.base).port), '127.0.0.1');
  const closed = once(socket, 'close');
  socket.write(
    'GET /ws HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\n\r\n',
  );
  const [reply] = await once(socket, 'data');
  assert.match(String(reply), /^HTTP\/1\.1 101/);
  socket.resume();
  socket.end(bytes);
  await closed;
}

const badFrames = {
  'unmasked': [0x81, 0x02, 0x68, 0x69],
  'invalid opcode': [0x83, 0x80, 0, 0, 0, 0],
  'invalid UTF-8': [0x81, 0x82, 0, 0, 0, 0, 0xff, 0xfe],
};

test('a malformed frame ends only its own connection', { skip: http.skip, timeout: 10_000 }, async (t) => {
  // covers: A2
  const logged = t.mock.method(console, 'error', () => {});
  const sender = await connect(http.base, '?boardId=room');
  const viewer = await connect(http.base, '?boardId=room');
  t.after(() => {
    sender.close();
    viewer.close();
  });

  for (const [name, bytes] of Object.entries(badFrames)) {
    await sendRawFrame(Buffer.from(bytes));
    sender.send({ type: 'laser', boardId: 'room', mark: name });
    assert.equal((await viewer.next('laser')).mark, name);
    assert.equal((await fetch(`${http.base}/api/health`)).status, 200, name);
  }

  const lines = logged.mock.calls.map((call) => call.arguments.join(' '));
  assert.equal(lines.length, Object.keys(badFrames).length);
});
