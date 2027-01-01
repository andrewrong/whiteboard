import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchExcalidrawLibrary, saveExcalidrawLibrary } from '../src/api.ts';

const answer = (t, respond) => t.mock.method(globalThis, 'fetch', async () => respond());
const jsonResponse = (body, status = 200) => () => new Response(JSON.stringify(body), { status });
const offline = () => {
  throw new TypeError('fetch failed');
};
const item = { id: 'item-1', status: 'published', elements: [{ id: 'el-1', type: 'rectangle' }] };

test('reading the library returns the saved items', async (t) => {
  answer(t, jsonResponse({ libraryItems: [item] }));
  assert.deepEqual((await fetchExcalidrawLibrary()).items, [item]);
});

const badReads = {
  'the request fails': offline,
  'the status is 500': jsonResponse({ error: 'Failed to read library' }, 500),
  'the status is 404 with a list': jsonResponse({ libraryItems: [] }, 404),
  'the body is not JSON': () => new Response('<html></html>'),
  'the body is null': jsonResponse(null),
  'there is no list': jsonResponse({}),
  'libraryItems is not a list': jsonResponse({ libraryItems: 'abc' }),
};

for (const [name, respond] of Object.entries(badReads)) {
  test(`reading the library throws when ${name}`, async (t) => {
    // covers: A5
    answer(t, respond);
    await assert.rejects(fetchExcalidrawLibrary());
  });
}

const badSaves = {
  'the request fails': offline,
  'the status is 400': jsonResponse({ error: 'No valid Excalidraw library items found' }, 400),
  'the status is 500': jsonResponse({ error: 'injected' }, 500),
};

for (const [name, respond] of Object.entries(badSaves)) {
  test(`saving the library throws when ${name}`, async (t) => {
    // covers: A5
    answer(t, respond);
    await assert.rejects(saveExcalidrawLibrary([item]));
  });
}
