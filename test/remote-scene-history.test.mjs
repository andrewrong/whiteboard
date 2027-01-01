// Content from elsewhere and Excalidraw's undo history: a real applyRemoteScene and a fake
// editor whose history behaves as that of Excalidraw 0.17.6.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyRemoteScene } from '../src/remoteScene.ts';

const WHITE = '#FFFFFF';
const el = (id, version = 1) => ({ id, version, versionNonce: version, isDeleted: false });

function editor(...initial) {
  let elements = initial;
  let background = WHITE;
  let recording = false;
  let rendered = true;
  const done = [{ elements, background }];
  // The history takes the scene at the render after it was asked to, not at once.
  const render = () => {
    if (!rendered && recording) {
      done.push({ elements, background });
      recording = false;
    }
    rendered = true;
  };
  return {
    api: {
      getSceneElementsIncludingDeleted: () => elements,
      getAppState: () => ({ viewBackgroundColor: background }),
      updateScene: (update) => {
        if (update.commitToHistory) recording = true;
        elements = update.elements;
        background = update.appState.viewBackgroundColor ?? background;
        rendered = false;
      },
      history: { clear: () => { done.length = 0; } },
    },
    draw(element) {
      render();
      elements = [...elements, element];
      recording = true;
      rendered = false;
      render();
    },
    undo() {
      render();
      if (done.length < 2) return;
      done.pop();
      ({ elements, background } = done.at(-1));
    },
    shown: () => elements.filter((e) => !e.isDeleted).map((e) => e.id),
    background: () => background,
  };
}

const remote = (elements, background) => ({
  elements,
  appState: background ? { viewBackgroundColor: background } : {},
});

// covers: A1
test('undo after content from elsewhere leaves that content', () => {
  const board = editor();
  board.draw(el('mine'));
  applyRemoteScene(board.api, remote([el('mine'), el('theirs')]));
  board.undo();
  assert.deepEqual(board.shown(), ['mine', 'theirs']);
});

// covers: A1
test('what is drawn right after content from elsewhere can be undone', () => {
  const board = editor();
  applyRemoteScene(board.api, remote([el('theirs')]));
  board.draw(el('mine'));
  board.undo();
  assert.deepEqual(board.shown(), ['theirs']);
});

// covers: A1
test('content that changes nothing shown leaves the history', () => {
  const board = editor();
  board.draw(el('mine'));
  applyRemoteScene(board.api, remote([el('mine'), { ...el('gone'), isDeleted: true }], WHITE));
  board.undo();
  assert.deepEqual(board.shown(), []);
});

for (const [change, scene] of [
  ['an edited element', remote([el('a', 2), el('b')])],
  ['a removed element', remote([{ ...el('a', 2), isDeleted: true }, el('b')])],
  ['another order', remote([el('b'), el('a')])],
  ['another background', remote([el('a'), el('b')], '#000000')],
]) {
  test(`${change} from elsewhere is not undone`, () => {
    const board = editor(el('a'));
    board.draw(el('b'));
    applyRemoteScene(board.api, scene);
    const after = [board.shown(), board.background()];
    board.undo();
    assert.deepEqual([board.shown(), board.background()], after);
  });
}
