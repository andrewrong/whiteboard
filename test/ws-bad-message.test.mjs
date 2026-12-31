import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { serveServer } from './listen.mjs';
import { connect } from './ws-client.mjs';

const dataDir = await mkdtemp(path.join(os.tmpdir(), 'wb-message-'));
process.env.DATA_DIR = dataDir;
const { server } = await import('../server/index.mjs');
const http = await serveServer(server);
after(async () => {
  http.close();
  await rm(dataDir, { recursive: true, force: true });
});

// The first two cannot be converted to a string; 5 can, and must not reach board "5".
const badIds = [{ toString: 1, valueOf: 1 }, [{ toString: 1 }], 5];

test('a message with a non-string boardId is ignored and the connection keeps working', { skip: http.skip, timeout: 10_000 }, async (t) => {
  // covers: A3
  const sender = await connect(http.base);
  const viewer = await connect(http.base, '?boardId=5');
  t.after(() => {
    sender.close();
    viewer.close();
  });

  for (const type of ['join-board', 'present-board', 'laser']) {
    for (const boardId of badIds) {
      sender.send({ type, boardId, mark: 'bad' });
      sender.send({ type: 'laser', boardId: '5', mark: `${type} ${JSON.stringify(boardId)}` });
      assert.equal((await viewer.next('laser')).mark, `${type} ${JSON.stringify(boardId)}`);
    }
  }
});

// The web client sends boardId: null when it has no board open.
test('join-board with a null boardId leaves the board', { skip: http.skip, timeout: 10_000 }, async (t) => {
  const sender = await connect(http.base);
  const leaver = await connect(http.base, '?boardId=room');
  t.after(() => {
    sender.close();
    leaver.close();
  });

  // The role change is answered with tv-status, which shows the join was handled.
  leaver.send({ type: 'join-board', role: 'tv', boardId: null });
  await leaver.next('tv-status');
  sender.send({ type: 'laser', boardId: 'room' });
  // A stage change reaches everyone, so it arrives after any laser still sent to the leaver.
  sender.send({ type: 'present-board', boardId: 'welcome-demo' });
  const seen = (await leaver.next('laser', 'stage-change')).type;
  assert.equal(seen, 'stage-change');
});
