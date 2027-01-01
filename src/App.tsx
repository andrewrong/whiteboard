import React, { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import {
  backupStorage,
  beaconBoard,
  createBoard,
  deleteBoard,
  duplicateBoard,
  fetchBoard,
  fetchBoards,
  importExcalidrawLibraryUrl,
  updateBoard,
  uploadPdfAndRender,
  type RenderedPdfPage,
} from './api';
import { isRecord } from './backupReplay';
import { boardReplay, connectBoardPage } from './boardPageEvents';
import { createBoardSaves, type BoardEdit, type Leftover } from './boardSave';
import { createReconnectSync, type BoardContent, type RegisterContent } from './reconnectSync';
import { flushLibrary } from './librarySync';
import { claimTabId } from './tabId';
import { realtime } from './realtime';
import type { BoardMeta, BoardRecord, BoardType, SaveStatus } from './types';
import { Bookshelf } from './components/Bookshelf';
import { DeletedBanner, DeletedScreen } from './components/DeletedBoard';
import { ArrowLeftIcon, CheckIcon, DiagramIcon, FilePdfIcon, GridIcon, PalmShieldIcon, TvIcon } from './icons';

const TldrawEditor = lazy(() => import('./editors/TldrawEditor'));
const ExcalidrawEditor = lazy(() => import('./editors/ExcalidrawEditor'));

const SAVE_AS_NEW_FAILED = '另存失败，本机备份还在，可以再试';

function readRoute(): { mode: 'bookshelf' | 'board' | 'tv'; boardId: string | null } {
  const params = new URLSearchParams(window.location.search);
  const path = window.location.pathname || '/';
  const hash = window.location.hash || '';

  if (params.get('tv') === '1' || path === '/tv' || hash === '#/tv') {
    return { mode: 'tv', boardId: null };
  }
  const pathMatch = /^\/board\/([a-zA-Z0-9_-]+)$/.exec(path);
  if (pathMatch) {
    return { mode: 'board', boardId: pathMatch[1] };
  }
  const hashMatch = /^#\/board\/([a-zA-Z0-9_-]+)$/.exec(hash);
  if (hashMatch) {
    // Upgrade legacy hash URL to clean path URL so #addLibrary redirects keep boardId!
    window.history.replaceState(null, '', `/board/${hashMatch[1]}`);
    return { mode: 'board', boardId: hashMatch[1] };
  }
  return { mode: 'bookshelf', boardId: null };
}

export function App() {
  const initialRoute = readRoute();
  const [routeMode, setRouteMode] = useState<'bookshelf' | 'board' | 'tv'>(initialRoute.mode);
  const [activeBoardId, setActiveBoardId] = useState<string | null>(initialRoute.boardId);
  const [tvStageBoardId, setTvStageBoardId] = useState<string | null>(null);
  const [tvClients, setTvClients] = useState(0);
  const [wsConnected, setWsConnected] = useState(false);

  const [boards, setBoards] = useState<BoardMeta[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);

  const [currentBoard, setCurrentBoard] = useState<BoardRecord | null>(null);
  const [boardLoading, setBoardLoading] = useState(false);
  const [boardError, setBoardError] = useState<string | null>(null);

  const [palmRejection, setPalmRejection] = useState(false);
  const [penDetectedOnce, setPenDetectedOnce] = useState(false);
  const [gridEnabled, setGridEnabled] = useState(true);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>('saved');
  const [editingHeaderTitle, setEditingHeaderTitle] = useState(false);
  const [headerTitleDraft, setHeaderTitleDraft] = useState('');
  const [libraryModalOpen, setLibraryModalOpen] = useState(false);
  const [pdfImporting, setPdfImporting] = useState(false);
  const pdfInputRef = useRef<HTMLInputElement | null>(null);
  const pdfInserterRef = useRef<((pages: RenderedPdfPage[], fileName: string) => Promise<void>) | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  const toastTimerRef = useRef<number | null>(null);

  // Boards deleted elsewhere while this page had them.
  const [goneIds, setGoneIds] = useState<ReadonlySet<string>>(new Set<string>());
  // The backup offered for a board that was found deleted on opening it.
  const [leftover, setLeftover] = useState<Leftover | null>(null);
  const [savingAsNew, setSavingAsNew] = useState(false);

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToastMsg(null), 3500);
  }, []);

  // Read by the save callbacks, which outlive the render that created them.
  const activeBoardIdRef = useRef(activeBoardId);
  activeBoardIdRef.current = activeBoardId;

  const showSaveStatus = useCallback((status: SaveStatus) => {
    setSaveStatus(status === 'error' && !navigator.onLine ? 'offline' : status);
  }, []);

  // Read by the reconnect sync, which outlives the render that created it.
  const contentRef = useRef<{ boardId: string; type: BoardType; content: BoardContent } | null>(null);
  const isTvRef = useRef(routeMode === 'tv');
  isTvRef.current = routeMode === 'tv';

  const [{ saves, reconnect }] = useState(() => {
    const saves = createBoardSaves({
      holds: (boardId) => reconnect.holds(boardId),
      tabId: claimTabId(),
      send: updateBoard,
      beacon: beaconBoard,
      storage: backupStorage,
      now: () => Date.now(),
      setTimer: (run, ms) => window.setTimeout(run, ms),
      clearTimer: (id) => window.clearTimeout(id),
      isVisible: () => document.visibilityState === 'visible',
      notify: showToast,
      onDeleted: (boardId) => {
        realtime.drop(boardId);
        setGoneIds((prev) => new Set(prev).add(boardId));
      },
      // A TV only shows the board: nothing of it is merged.
      content: (boardId) =>
        !isTvRef.current && contentRef.current?.boardId === boardId ? contentRef.current.content : null,
      behind: (boardId, contentRev) => reconnect.saved(boardId, contentRev),
      onStatus: (boardId, status) => {
        if (boardId === activeBoardIdRef.current) showSaveStatus(status);
      },
      onSaved: (meta) => setBoards((prev) => [meta, ...prev.filter((b) => b.id !== meta.id)]),
    });
    const reconnect = createReconnectSync({
      current: () => {
        const shown = contentRef.current;
        return shown && { ...shown, isTv: isTvRef.current, save: saves.board(shown.boardId) };
      },
      read: fetchBoard,
    });
    return { saves, reconnect };
  });

  const registerContent = useCallback<RegisterContent>(
    (boardId, type, content) => {
      contentRef.current = { boardId, type, content };
      reconnect.shown(boardId);
      return () => {
        if (contentRef.current?.content === content) contentRef.current = null;
      };
    },
    [reconnect]
  );

  // Asked by the editors before they apply a live message.
  const unsavedIds = useCallback(
    (boardId: string, arriving?: readonly string[]) => reconnect.unsaved(boardId, arriving),
    [reconnect]
  );

  useEffect(() => {
    const unsubscribe = realtime.onStatus(reconnect.status);
    window.addEventListener('online', reconnect.online);
    return () => {
      unsubscribe();
      window.removeEventListener('online', reconnect.online);
    };
  }, [reconnect]);

  const effectiveBoardId = routeMode === 'tv' ? tvStageBoardId : activeBoardId;

  const loadBoardsList = useCallback(async () => {
    setListError(null);
    try {
      const list = await fetchBoards();
      setBoards(list);
      return list;
    } catch (err: any) {
      setListError(err?.message || 'Unable to connect to whiteboard server');
      return [];
    } finally {
      setListLoading(false);
    }
  }, []);

  const openBoard = useCallback((id: string, preserveHash = false) => {
    const suffix = preserveHash ? window.location.hash : '';
    window.history.pushState(null, '', `/board/${id}${suffix}`);
    setRouteMode('board');
    setActiveBoardId(id);
    realtime.send({ type: 'present-board', boardId: id });
  }, []);

  // Handle initial load + if #addLibrary=... landed on "/" Bookshelf!
  useEffect(() => {
    loadBoardsList().then(async (list) => {
      const hash = window.location.hash || '';
      if (readRoute().mode === 'bookshelf' && hash.includes('addLibrary=')) {
        const params = new URLSearchParams(hash.replace(/^#/, ''));
        const libUrl = params.get('addLibrary');
        window.history.replaceState(null, '', window.location.pathname);
        if (libUrl) {
          try {
            await flushLibrary();
            const res = await importExcalidrawLibraryUrl(libUrl);
            showToast(`Installed ${res.importedCount} library items`);
            const existingExcal = list.find((b) => b.type === 'excalidraw');
            if (existingExcal) {
              openBoard(existingExcal.id);
            } else {
              const created = await createBoard('excalidraw');
              setBoards((prev) => [created, ...prev]);
              openBoard(created.id);
            }
          } catch (err: any) {
            showToast(err?.message || 'Failed to import library');
          }
        }
      }
    });
  }, [loadBoardsList, openBoard, showToast]);

  useEffect(() => {
    const onNavChange = () => {
      // Back and forward hand unsaved changes over before the board changes.
      saves.flushAll();
      // Do NOT leave board view if hash changed to #addLibrary=...
      if ((window.location.hash || '').includes('addLibrary=') && activeBoardId) {
        return;
      }
      const next = readRoute();
      setRouteMode(next.mode);
      setActiveBoardId(next.boardId);
    };
    window.addEventListener('popstate', onNavChange);
    window.addEventListener('hashchange', onNavChange);
    return () => {
      window.removeEventListener('popstate', onNavChange);
      window.removeEventListener('hashchange', onNavChange);
    };
  }, [activeBoardId, saves]);

  useEffect(() => {
    const role = routeMode === 'tv' ? 'tv' : 'presenter';
    realtime.connect(role, effectiveBoardId);
  }, [routeMode, effectiveBoardId]);

  useEffect(() => {
    const unsubStatus = realtime.onStatus(setWsConnected);
    const unsubMsg = realtime.subscribe((msg) => {
      if (msg.type === 'welcome' || msg.type === 'tv-status') {
        if (typeof msg.tvClients === 'number') setTvClients(msg.tvClients);
        if (msg.activeStageBoardId !== undefined) {
          setTvStageBoardId(msg.activeStageBoardId);
        }
      } else if (msg.type === 'stage-change') {
        setTvStageBoardId(msg.boardId || null);
      } else if (msg.type === 'board-saved' && typeof msg.boardId === 'string' && typeof msg.contentRev === 'number') {
        reconnect.saved(msg.boardId, msg.contentRev);
      } else if (msg.type === 'board-deleted' && typeof msg.boardId === 'string') {
        // A TV saves nothing, so it has nothing to stop.
        if (!isTvRef.current) saves.board(msg.boardId).deleted();
      } else if (msg.type === 'board-meta' && msg.boardId === effectiveBoardId) {
        if (typeof msg.gridEnabled === 'boolean') setGridEnabled(msg.gridEnabled);
        if (typeof msg.title === 'string') {
          setCurrentBoard((prev) => (prev ? { ...prev, title: msg.title } : prev));
        }
      }
    });
    return () => {
      unsubStatus();
      unsubMsg();
    };
  }, [effectiveBoardId, saves, reconnect]);

  useEffect(() => {
    setLeftover(null);
    if (!effectiveBoardId) {
      setCurrentBoard(null);
      setBoardError(null);
      return;
    }

    let cancelled = false;
    setBoardLoading(true);
    setBoardError(null);

    const replay = boardReplay<BoardRecord>(routeMode === 'tv', {
      storage: backupStorage,
      save: updateBoard,
      duplicate: duplicateBoard,
      onSaved: (meta) => setBoards((prev) => [meta, ...prev.filter((b) => b.id !== meta.id)]),
      notify: showToast,
    });

    saves
      .open(effectiveBoardId, fetchBoard, replay)
      .then((rec) => {
        if (cancelled) return;
        setCurrentBoard(rec);
        setGridEnabled(Boolean(rec.gridEnabled));
        setHeaderTitleDraft(rec.title);
        showSaveStatus(saves.board(rec.id).status());
      })
      .catch((err: any) => {
        if (cancelled) return;
        setBoardError(err?.message || 'Failed to load board');
        if (routeMode !== 'tv' && isRecord(err) && err.status === 404) {
          setLeftover(saves.leftover(effectiveBoardId));
        }
      })
      .finally(() => {
        if (!cancelled) setBoardLoading(false);
      });

    return () => {
      cancelled = true;
      void saves.board(effectiveBoardId).flush();
    };
  }, [effectiveBoardId, routeMode, saves, showSaveStatus, showToast]);

  const flushPendingSaveNow = useCallback(async () => {
    if (routeMode === 'tv' || !activeBoardId) return;
    await saves.board(activeBoardId).flush();
  }, [routeMode, activeBoardId, saves]);

  useEffect(() => connectBoardPage({ window, document, saves }), [saves]);

  const handleSnapshotChange = useCallback(
    (boardId: string, data: unknown, pageCount: number, itemCount: number, edit?: BoardEdit) => {
      if (routeMode === 'tv') return;
      saves.board(boardId).change({ data, pageCount, itemCount }, edit);
    },
    [routeMode, saves]
  );

  const handleAutoActivatePen = useCallback(() => {
    if (!penDetectedOnce) {
      setPenDetectedOnce(true);
      setPalmRejection(true);
    }
  }, [penDetectedOnce]);

  const handleToggleGrid = useCallback(async () => {
    const next = !gridEnabled;
    setGridEnabled(next);
    if (activeBoardId) {
      saves.board(activeBoardId).change({ gridEnabled: next });
      await saves.board(activeBoardId).flush();
    }
  }, [activeBoardId, gridEnabled, saves]);

  const handleBackToBookshelf = useCallback(async () => {
    // A stroke of a deleted board not reported yet still belongs in its backup.
    const shown = contentRef.current;
    if (shown && goneIds.has(shown.boardId)) shown.content.report?.();
    await flushPendingSaveNow();
    setLibraryModalOpen(false);
    window.history.pushState(null, '', '/');
    setRouteMode('bookshelf');
    setActiveBoardId(null);
    loadBoardsList();
  }, [flushPendingSaveNow, loadBoardsList, goneIds]);

  /** Runs a save of a deleted board to a new board, and opens that if the user is still there. */
  const openSavedAsNew = useCallback(
    async (sourceId: string, save: () => Promise<BoardMeta>) => {
      setSavingAsNew(true);
      try {
        const meta = await save();
        setBoards((prev) => [meta, ...prev.filter((b) => b.id !== meta.id)]);
        if (activeBoardIdRef.current === sourceId) {
          // Back leads to the list, not to the board that is gone.
          window.history.replaceState(null, '', '/');
          openBoard(meta.id);
        }
      } catch (error) {
        console.warn('The new board was not saved', error);
        showToast(SAVE_AS_NEW_FAILED);
      } finally {
        setSavingAsNew(false);
      }
    },
    [openBoard, showToast]
  );

  const handleSaveShownAsNew = useCallback(() => {
    if (!currentBoard) return;
    const save = saves.board(currentBoard.id);
    const shown = contentRef.current?.boardId === currentBoard.id ? contentRef.current.content : null;
    shown?.report?.();
    const content = shown ? shown.read() : { data: save.unconfirmed()?.data ?? currentBoard.data };
    void openSavedAsNew(currentBoard.id, () =>
      save.saveAsNew({ ...content, title: currentBoard.title, gridEnabled }, createBoard)
    );
  }, [currentBoard, gridEnabled, saves, openSavedAsNew]);

  const handleSaveLeftoverAsNew = useCallback(() => {
    if (!leftover) return;
    void openSavedAsNew(leftover.boardId, () => saves.saveLeftover(leftover, createBoard));
  }, [leftover, saves, openSavedAsNew]);

  const handleHeaderRename = useCallback(async () => {
    setEditingHeaderTitle(false);
    const trimmed = headerTitleDraft.trim();
    if (!activeBoardId || !currentBoard || !trimmed || trimmed === currentBoard.title) {
      if (currentBoard) setHeaderTitleDraft(currentBoard.title);
      return;
    }
    setCurrentBoard({ ...currentBoard, title: trimmed });
    saves.board(activeBoardId).change({ title: trimmed });
    await saves.board(activeBoardId).flush();
  }, [activeBoardId, currentBoard, headerTitleDraft, saves]);


  const handlePdfFileChange = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      if (pdfInputRef.current) pdfInputRef.current.value = '';
      if (!file || pdfImporting) return;
      setPdfImporting(true);
      showToast(`Rendering PDF "${file.name}"…`);
      try {
        const res = await uploadPdfAndRender(file);
        if (pdfInserterRef.current) {
          await pdfInserterRef.current(res.pages, file.name);
        }
        const suffix = res.truncated
          ? ` (first ${res.renderedPages} of ${res.totalPages} pages)`
          : ` (${res.renderedPages} ${res.renderedPages === 1 ? 'page' : 'pages'}, locked for drawing)`;
        showToast(`Imported PDF${suffix}`);
      } catch (err: any) {
        showToast(err?.message || 'Failed to import PDF');
      } finally {
        setPdfImporting(false);
      }
    },
    [pdfImporting, showToast]
  );

  const enterTvMode = useCallback(() => {
    window.history.pushState(null, '', '/tv');
    setRouteMode('tv');
    setActiveBoardId(null);
    document.documentElement.requestFullscreen?.().catch(() => {});
  }, []);

  if (routeMode === 'tv') {
    return (
      <div className="workspace-shell tv-stage-shell">
        <div className="tv-floating-badge">
          <span className={`status-dot ${wsConnected ? '' : 'offline-dot'}`} />
          <span>{currentBoard ? `Live: ${currentBoard.title}` : 'Waiting for iPad…'}</span>
          <button
            type="button"
            className="tv-exit-btn"
            onClick={handleBackToBookshelf}
          >
            Exit TV
          </button>
        </div>

        <main className="workspace-canvas-area">
          {!effectiveBoardId || boardLoading || !currentBoard ? (
            <div className="workspace-placeholder">
              <p>
                {effectiveBoardId
                  ? 'Syncing board from iPad…'
                  : 'TV Stage Ready — Open or create any board on iPad'}
              </p>
            </div>
          ) : (
            <Suspense
              fallback={
                <div className="workspace-placeholder">
                  <p>Loading canvas…</p>
                </div>
              }
            >
              {currentBoard.type === 'tldraw' ? (
                <TldrawEditor
                  boardId={currentBoard.id}
                  initialData={currentBoard.data}
                  isTvViewer={true}
                  palmRejection={false}
                  gridEnabled={gridEnabled}
                  onAutoActivatePen={handleAutoActivatePen}
                  registerContent={registerContent}
                  unsavedIds={unsavedIds}
                  onChangeSnapshot={(data, pageCount, itemCount, edit) =>
                    handleSnapshotChange(currentBoard.id, data, pageCount, itemCount, edit)
                  }
                />
              ) : (
                <ExcalidrawEditor
                  boardId={currentBoard.id}
                  initialData={currentBoard.data}
                  isTvViewer={true}
                  palmRejection={false}
                  gridEnabled={gridEnabled}
                  onAutoActivatePen={handleAutoActivatePen}
                  registerContent={registerContent}
                  unsavedIds={unsavedIds}
                  onChangeSnapshot={(data, pageCount, itemCount, edit) =>
                    handleSnapshotChange(currentBoard.id, data, pageCount, itemCount, edit)
                  }
                />
              )}
            </Suspense>
          )}
        </main>
      </div>
    );
  }

  if (routeMode === 'bookshelf' || !activeBoardId) {
    return (
      <>
        {toastMsg && <div className="floating-toast">{toastMsg}</div>}
        <Bookshelf
          boards={boards}
          loading={listLoading}
          error={listError}
          tvClients={tvClients}
          onOpen={(id) => openBoard(id)}
          onEnterTvMode={enterTvMode}
          onCreate={async (type: BoardType) => {
            const created = await createBoard(type);
            setBoards((prev) => [created, ...prev]);
            openBoard(created.id);
          }}
          onRename={async (id, title) => {
            // So that a backup of a failed rename knows the version it is based on.
            const listed = boards.find((b) => b.id === id);
            if (listed) saves.board(id).basedOn(listed);
            saves.board(id).change({ title });
            await saves.board(id).flush();
          }}
          onDuplicate={async (id) => {
            const copy = await duplicateBoard(id);
            setBoards((prev) => [copy, ...prev]);
          }}
          onDelete={async (id) => {
            await saves.remove(id, deleteBoard);
            setBoards((prev) => prev.filter((b) => b.id !== id));
          }}
          onRefresh={loadBoardsList}
        />
      </>
    );
  }

  const deletedLeftover = leftover?.boardId === activeBoardId ? leftover : null;
  const readOnly = currentBoard?.id === activeBoardId && goneIds.has(activeBoardId);

  return (
    <div className="workspace-shell">
      {toastMsg && <div className="floating-toast">{toastMsg}</div>}

      <header className="workspace-topbar">
        <div className="topbar-left">
          <button
            type="button"
            className="topbar-back-btn"
            onClick={handleBackToBookshelf}
          >
            <ArrowLeftIcon size={18} />
            <span>Boards</span>
          </button>

          <span className="topbar-divider" aria-hidden="true" />

          {deletedLeftover ? (
            <span className="topbar-title-btn">{deletedLeftover.title || '画板'}</span>
          ) : editingHeaderTitle ? (
            <form
              className="topbar-rename-form"
              onSubmit={(e) => {
                e.preventDefault();
                handleHeaderRename();
              }}
            >
              <input
                type="text"
                value={headerTitleDraft}
                autoFocus
                maxLength={80}
                onChange={(e) => setHeaderTitleDraft(e.target.value)}
                onBlur={handleHeaderRename}
              />
              <button type="submit" className="icon-btn primary-tint" aria-label="Save">
                <CheckIcon size={15} />
              </button>
            </form>
          ) : (
            <button
              type="button"
              className="topbar-title-btn"
              onClick={() => {
                if (currentBoard && !readOnly) {
                  setHeaderTitleDraft(currentBoard.title);
                  setEditingHeaderTitle(true);
                }
              }}
              title="Tap to rename board"
            >
              {currentBoard?.title || 'Loading…'}
            </button>
          )}
        </div>

        <div className="topbar-right" style={deletedLeftover ? { display: 'none' } : undefined}>
          {tvClients > 0 && (
            <button
              type="button"
              className="pill-toggle active"
              onClick={() => realtime.send({ type: 'present-board', boardId: activeBoardId })}
              title="TV screen is mirroring this board live"
            >
              <TvIcon size={15} />
              <span>TV Live ({tvClients})</span>
            </button>
          )}


          <input
            ref={pdfInputRef}
            type="file"
            accept="application/pdf,.pdf"
            style={{ display: 'none' }}
            onChange={handlePdfFileChange}
          />
          <button
            type="button"
            className="pill-toggle"
            disabled={pdfImporting || readOnly}
            onClick={() => pdfInputRef.current?.click()}
            title="Import PDF pages as locked background images for handwriting annotation"
          >
            <FilePdfIcon size={15} />
            <span>{pdfImporting ? 'Importing PDF…' : '+ PDF'}</span>
          </button>

          {currentBoard?.type === 'excalidraw' && (
            <button
              type="button"
              className="pill-toggle"
              disabled={readOnly}
              onClick={() => setLibraryModalOpen(true)}
              title="Browse & install Excalidraw shape libraries"
            >
              <DiagramIcon size={15} />
              <span>+ Libraries</span>
            </button>
          )}

          <button
            type="button"
            className={`pill-toggle ${palmRejection ? 'active' : ''}`}
            onClick={() => {
              setPenDetectedOnce(true);
              setPalmRejection((v) => !v);
            }}
            title="When ON, only Apple Pencil draws; palm and finger touches will not leave stray marks"
          >
            <PalmShieldIcon size={15} />
            <span>{palmRejection ? 'Palm Reject: ON' : 'Auto Palm Reject'}</span>
          </button>

          <button
            type="button"
            className={`pill-toggle ${gridEnabled ? 'active' : ''}`}
            onClick={handleToggleGrid}
            title="Toggle background grid"
          >
            <GridIcon size={15} />
            <span>Grid</span>
          </button>

          {saveStatus !== 'gone' && <button
            type="button"
            className={`save-indicator status-${saveStatus}`}
            onClick={flushPendingSaveNow}
            title="Tap to sync immediately"
          >
            <span className="status-dot" />
            <span>
              {saveStatus === 'saved' && 'Saved'}
              {saveStatus === 'saving' && 'Saving…'}
              {saveStatus === 'offline' && 'Offline'}
              {saveStatus === 'error' && 'Retry Save'}
            </span>
          </button>}
        </div>
      </header>

      {readOnly && (
        <DeletedBanner saving={savingAsNew} onSaveAsNew={handleSaveShownAsNew} onBack={handleBackToBookshelf} />
      )}

      <main className="workspace-canvas-area">
        {deletedLeftover ? (
          <DeletedScreen saving={savingAsNew} onSaveAsNew={handleSaveLeftoverAsNew} onBack={handleBackToBookshelf} />
        ) : boardLoading || !currentBoard ? (
          boardError ? (
            <div className="workspace-placeholder">
              <p>{boardError}</p>
              <button type="button" className="btn btn-primary" onClick={handleBackToBookshelf}>
                Back to Boards
              </button>
            </div>
          ) : (
            <div className="workspace-placeholder">
              <p>Opening board…</p>
            </div>
          )
        ) : (
          <Suspense
            fallback={
              <div className="workspace-placeholder">
                <p>Loading canvas…</p>
              </div>
            }
          >
            {currentBoard.type === 'tldraw' ? (
              <TldrawEditor
                boardId={currentBoard.id}
                initialData={currentBoard.data}
                isTvViewer={false}
                readOnly={readOnly}
                palmRejection={palmRejection}
                gridEnabled={gridEnabled}
                onAutoActivatePen={handleAutoActivatePen}
                registerContent={registerContent}
                unsavedIds={unsavedIds}
                onChangeSnapshot={(data, pageCount, itemCount, edit) =>
                  handleSnapshotChange(currentBoard.id, data, pageCount, itemCount, edit)
                }
                registerPdfInserter={(fn) => {
                  pdfInserterRef.current = fn;
                }}
              />
            ) : (
              <ExcalidrawEditor
                boardId={currentBoard.id}
                initialData={currentBoard.data}
                isTvViewer={false}
                readOnly={readOnly}
                palmRejection={palmRejection}
                gridEnabled={gridEnabled}
                libraryModalOpen={libraryModalOpen}
                onCloseLibraryModal={() => setLibraryModalOpen(false)}
                onToast={showToast}
                onAutoActivatePen={handleAutoActivatePen}
                registerContent={registerContent}
                unsavedIds={unsavedIds}
                onChangeSnapshot={(data, pageCount, itemCount, edit) =>
                  handleSnapshotChange(currentBoard.id, data, pageCount, itemCount, edit)
                }
                registerPdfInserter={(fn) => {
                  pdfInserterRef.current = fn;
                }}
              />
            )}
          </Suspense>
        )}
      </main>
    </div>
  );
}
