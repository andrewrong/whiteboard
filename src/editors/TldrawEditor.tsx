import React, { useCallback, useEffect, useRef } from 'react';
import { AssetRecordType, PageRecordType, Tldraw, createShapeId, type Editor, type TLRecord } from 'tldraw';
import 'tldraw/tldraw.css';
import assetUrls from '../tldrawAssetUrls.json';
import { uploadDataUrlAsset, type RenderedPdfPage } from '../api';
import { isRecord, sameJson } from '../backupReplay';
import type { BoardEdit } from '../boardSave';
import { applyDiff } from '../liveApply';
import { createPointerIdle } from '../pointerIdle';
import type { BoardContent, RegisterContent } from '../reconnectSync';
import { realtime } from '../realtime';
import { LaserOverlay } from '../components/LaserOverlay';

interface TldrawEditorProps {
  boardId: string;
  initialData: any;
  isTvViewer: boolean;
  /** The board was deleted elsewhere: it is only shown. */
  readOnly?: boolean;
  palmRejection: boolean;
  gridEnabled: boolean;
  onAutoActivatePen: () => void;
  onChangeSnapshot: (snapshot: any, pageCount: number, itemCount: number, edit?: BoardEdit) => void;
  registerPdfInserter?: (fn: ((pages: RenderedPdfPage[], fileName: string) => Promise<void>) | null) => void;
  registerContent: RegisterContent;
  /** See `unsaved` of the reconnect sync. */
  unsavedIds: (boardId: string, arriving?: readonly string[]) => ReadonlySet<string> | null;
}

/** The content as it is saved. */
function snapshotOf(editor: Editor) {
  const snapshot = editor.store.getSnapshot();
  const records = Object.values(snapshot.store || {}) as any[];
  const pageCount = records.filter((r) => r.typeName === 'page').length || 1;
  const itemCount = records.filter((r) => r.typeName === 'shape').length || 0;
  return { data: snapshot, pageCount, itemCount };
}

/** The store reports changes a frame later; a new listener makes it report what is waiting. */
function reportNow(editor: Editor): void {
  editor.store.listen(() => {})();
}

/** The content for a reconnect to read and replace. */
function contentOf(editor: Editor, whenIdle: () => Promise<void>): BoardContent {
  return {
    read: () => snapshotOf(editor),
    report: () => reportNow(editor),
    // As remote changes these are not saved or sent back; the camera and selection stay.
    apply: (data) => {
      if (isRecord(data) && isRecord(data.store)) {
        const next = data.store;
        editor.store.mergeRemoteChanges(() => {
          const current: Record<string, unknown> = editor.store.getSnapshot().store;
          const toPut = Object.entries(next).filter(([id, record]) => !sameJson(current[id], record));
          const toRemove = Object.keys(current).filter((id) => !(id in next));
          // The store validates each record.
          editor.store.put(toPut.map(([, record]) => record as TLRecord));
          editor.store.remove(toRemove as TLRecord['id'][]);
        });
      }
      return snapshotOf(editor);
    },
    normalize: (data) => {
      try {
        return editor.store.migrateSnapshot(data as Parameters<Editor['store']['migrateSnapshot']>[0]);
      } catch {
        // No content yet, or of another schema: the merge sees that for itself.
        return data;
      }
    },
    whenIdle,
  };
}

export default function TldrawEditor({
  boardId,
  initialData,
  isTvViewer,
  readOnly = false,
  palmRejection,
  gridEnabled,
  onAutoActivatePen,
  onChangeSnapshot,
  registerPdfInserter,
  registerContent,
  unsavedIds,
}: TldrawEditorProps) {
  const editorRef = useRef<Editor | null>(null);
  // Read when the editor mounts, which may be after the board was deleted.
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const isHydratingRef = useRef(true);
  const uploadingAssetsRef = useRef<Set<string>>(new Set());
  const lastViewportSentAtRef = useRef(0);
  const lastLaserSentAtRef = useRef(0);
  const syncedBoundsRef = useRef<{ x: number; y: number; w: number; h: number } | null>(null);

  const extractCurrentPayload = useCallback(() => {
    const editor = editorRef.current;
    if (!editor || isTvViewer) return null;
    return snapshotOf(editor);
  }, [isTvViewer]);

  // Register PDF page importer for Handwriting (tldraw): auto-locks background images & supports multi-page!
  useEffect(() => {
    if (!registerPdfInserter || isTvViewer) return;

    const insertPdfPages = async (pages: RenderedPdfPage[], fileName: string) => {
      const editor = editorRef.current;
      if (!editor || pages.length === 0) return;

      const baseLabel = fileName.replace(/\.pdf$/i, '').slice(0, 24) || 'PDF';
      const currentHasShapes = editor.getCurrentPageShapeIds().size > 0;
      let firstImportedPageId = editor.getCurrentPageId();

      for (let idx = 0; idx < pages.length; idx++) {
        const pg = pages[idx];
        // For multi-page PDFs (or if current page already has content), create clean separate pages
        if (idx > 0 || currentHasShapes) {
          const newPageId = PageRecordType.createId();
          const pageTitle = pages.length === 1 ? baseLabel : `${baseLabel} p.${pg.pageNumber}`;
          editor.createPage({ id: newPageId, name: pageTitle });
          editor.setCurrentPage(newPageId);
          if (idx === 0) firstImportedPageId = newPageId;
        }

        const assetId = AssetRecordType.createId();
        // Scale page nicely to ~900px width on canvas so pen thickness feels natural
        const targetW = Math.min(960, pg.width);
        const targetH = Math.round((pg.height / Math.max(1, pg.width)) * targetW);

        editor.createAssets([
          {
            id: assetId,
            type: 'image',
            typeName: 'asset',
            props: {
              name: `${baseLabel}-p${pg.pageNumber}.png`,
              src: pg.url,
              w: pg.width,
              h: pg.height,
              mimeType: pg.mimeType || 'image/png',
              isAnimated: false,
            },
            meta: {},
          } as any,
        ]);

        editor.createShape({
          id: createShapeId(),
          type: 'image',
          x: 0,
          y: 0,
          isLocked: true,
          props: {
            assetId,
            w: targetW,
            h: targetH,
          },
        } as any);
      }

      editor.setCurrentPage(firstImportedPageId);
      editor.zoomToFit({ animation: { duration: 180 } } as any);
      editor.setCurrentTool('draw');
    };

    registerPdfInserter(insertPdfPages);
    return () => registerPdfInserter(null);
  }, [registerPdfInserter, isTvViewer]);

  useEffect(() => {
    const editor = editorRef.current;
    if (editor && !isTvViewer) {
      editor.updateInstanceState({ isPenMode: palmRejection });
    }
  }, [palmRejection, isTvViewer]);

  useEffect(() => {
    const editor = editorRef.current;
    if (editor) {
      editor.updateInstanceState({ isGridMode: gridEnabled });
    }
  }, [gridEnabled]);

  useEffect(() => {
    const editor = editorRef.current;
    if (!editor || !readOnly) return;
    // A stroke under way is reported, and ended by leaving its tool.
    reportNow(editor);
    editor.setCurrentTool('hand');
    editor.updateInstanceState({ isReadonly: true });
  }, [readOnly]);

  useEffect(() => {
    const applyViewportBounds = (editor: Editor, bounds: { x: number; y: number; w: number; h: number }) => {
      const sb = editor.getViewportScreenBounds();
      if (sb.w <= 0 || sb.h <= 0 || bounds.w <= 0 || bounds.h <= 0) return;

      const curVp = editor.getViewportPageBounds();
      const curCam = editor.getCamera();
      const sign = Math.abs(curVp.x + curCam.x) <= Math.abs(curVp.x - curCam.x) ? -1 : 1;

      const z = Math.min(sb.w / bounds.w, sb.h / bounds.h);
      const targetVpX = bounds.x + bounds.w / 2 - sb.w / (2 * z);
      const targetVpY = bounds.y + bounds.h / 2 - sb.h / (2 * z);

      editor.setCamera(
        { x: sign * targetVpX, y: sign * targetVpY, z },
        { immediate: true } as any
      );
    };

    const unsub = realtime.subscribe((msg) => {
      const editor = editorRef.current;
      if (!editor || msg.boardId !== boardId) return;

      if (msg.type === 'tldraw-diff') {
        // So that a stroke under way counts as unsaved.
        reportNow(editor);
        const arriving: TLRecord[] = Array.isArray(msg.toPut) ? msg.toPut : [];
        const unsaved = unsavedIds(
          boardId,
          arriving.map((record) => record.id)
        );
        if (!unsaved) return;
        const { toPut, toRemove } = applyDiff<TLRecord, TLRecord['id']>(
          arriving,
          Array.isArray(msg.toRemove) ? msg.toRemove : [],
          unsaved
        );
        editor.store.mergeRemoteChanges(() => {
          if (toPut.length > 0) editor.store.put(toPut);
          if (toRemove.length > 0) editor.store.remove(toRemove);
        });
      } else if (msg.type === 'board-meta' && typeof msg.gridEnabled === 'boolean') {
        editor.updateInstanceState({ isGridMode: msg.gridEnabled });
      } else if (msg.type === 'viewport' && isTvViewer && msg.bounds) {
        syncedBoundsRef.current = msg.bounds;
        if (msg.pageId && editor.getCurrentPageId() !== msg.pageId) {
          const pages = editor.getPages();
          if (pages.some((p) => p.id === msg.pageId)) {
            editor.setCurrentPage(msg.pageId as any);
          }
        }
        applyViewportBounds(editor, msg.bounds);
      }
    });

    return unsub;
  }, [boardId, isTvViewer, unsavedIds]);

  useEffect(() => {
    if (isTvViewer) return;

    const onPointerDown = (e: PointerEvent) => {
      if (e.pointerType === 'pen') {
        if (editorRef.current && !editorRef.current.getInstanceState().isPenMode) {
          editorRef.current.updateInstanceState({ isPenMode: true });
        }
        onAutoActivatePen();
      }
    };

    const onPointerMove = (e: PointerEvent) => {
      const editor = editorRef.current;
      if (!editor) return;
      const tool = editor.getCurrentToolId();
      const isLaser = tool === 'laser' && (e.buttons > 0 || e.pressure > 0);
      const isPenHoverOrDraw = e.pointerType === 'pen' && (isLaser || e.buttons > 0);
      if (!isLaser && !isPenHoverOrDraw) return;

      const now = performance.now();
      if (now - lastLaserSentAtRef.current < 28) return;
      lastLaserSentAtRef.current = now;

      const bounds = editor.getViewportPageBounds();
      const pagePt = editor.screenToPage({ x: e.clientX, y: e.clientY });
      if (bounds.w > 0 && bounds.h > 0) {
        realtime.send({
          type: 'laser',
          boardId,
          active: true,
          mode: isLaser ? 'laser' : 'pen',
          nx: (pagePt.x - bounds.x) / bounds.w,
          ny: (pagePt.y - bounds.y) / bounds.h,
        });
      }
    };

    const onPointerUp = () => {
      realtime.send({ type: 'laser', boardId, active: false });
    };

    window.addEventListener('pointerdown', onPointerDown, { capture: true, passive: true });
    window.addEventListener('pointermove', onPointerMove, { capture: true, passive: true });
    window.addEventListener('pointerup', onPointerUp, { capture: true, passive: true });
    window.addEventListener('pointercancel', onPointerUp, { capture: true, passive: true });
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, { capture: true });
      window.removeEventListener('pointermove', onPointerMove, { capture: true });
      window.removeEventListener('pointerup', onPointerUp, { capture: true });
      window.removeEventListener('pointercancel', onPointerUp, { capture: true });
    };
  }, [boardId, isTvViewer, onAutoActivatePen]);

  const mapNormToScreen = useCallback((nx: number, ny: number) => {
    const editor = editorRef.current;
    const b = syncedBoundsRef.current;
    if (!editor || !b) return null;
    const pageX = b.x + nx * b.w;
    const pageY = b.y + ny * b.h;
    const screenPt = editor.pageToScreen({ x: pageX, y: pageY });
    const sb = editor.getViewportScreenBounds();
    return { x: screenPt.x - sb.x, y: screenPt.y - sb.y };
  }, []);

  const handleMount = useCallback(
    (editor: Editor) => {
      editorRef.current = editor;
      isHydratingRef.current = true;

      editor.user.updateUserPreferences({ locale: 'en' });

      if (initialData && initialData.store) {
        try {
          editor.store.loadSnapshot(initialData);
        } catch (err) {
          console.error('[tldraw] Failed to load snapshot:', err);
        }
      }

      editor.updateInstanceState({
        isGridMode: gridEnabled,
        isPenMode: isTvViewer ? false : palmRejection,
        isReadonly: isTvViewer || readOnlyRef.current,
      });

      if (!isTvViewer) {
        editor.setCurrentTool(readOnlyRef.current ? 'hand' : 'draw');
      } else {
        setTimeout(() => {
          if (editorRef.current && editorRef.current.getCurrentPageShapeIds().size > 0) {
            editorRef.current.zoomToFit({ immediate: true } as any);
          }
        }, 120);
      }

      const sendViewport = () => {
        if (isTvViewer || !editorRef.current) return;
        const b = editorRef.current.getViewportPageBounds();
        realtime.send({
          type: 'viewport',
          boardId,
          engine: 'tldraw',
          pageId: editorRef.current.getCurrentPageId(),
          bounds: { x: b.x, y: b.y, w: b.w, h: b.h },
        });
      };

      setTimeout(() => {
        isHydratingRef.current = false;
        sendViewport();
      }, 100);

      const unlistenUserDoc = editor.store.listen(
        (entry) => {
          if (isHydratingRef.current || isTvViewer) return;

          const toPut = [
            ...Object.values(entry.changes.added || {}),
            ...Object.values(entry.changes.updated || {}).map((pair: any) => pair[1]),
          ];
          const toRemove = Object.keys(entry.changes.removed || {});
          if (toPut.length > 0 || toRemove.length > 0) {
            realtime.send({
              type: 'tldraw-diff',
              boardId,
              toPut,
              toRemove,
            });
          }

          const allRecords = editor.store.allRecords() as any[];
          for (const rec of allRecords) {
            if (
              rec.typeName === 'asset' &&
              typeof rec.props?.src === 'string' &&
              rec.props.src.startsWith('data:image/') &&
              rec.props.src.length > 8192 &&
              !uploadingAssetsRef.current.has(rec.id)
            ) {
              uploadingAssetsRef.current.add(rec.id);
              uploadDataUrlAsset(rec.props.src)
                .then((url) => {
                  if (url && editorRef.current) {
                    const updatedRec = { ...rec, props: { ...rec.props, src: url } };
                    editorRef.current.store.put([updatedRec]);
                    realtime.send({
                      type: 'tldraw-diff',
                      boardId,
                      toPut: [updatedRec],
                      toRemove: [],
                    });
                  }
                })
                .finally(() => {
                  uploadingAssetsRef.current.delete(rec.id);
                });
            }
          }

          const payload = extractCurrentPayload();
          if (payload) {
            const edit: BoardEdit = {
              ids: [...toPut.map((record: any) => record.id), ...toRemove],
              deleted: toRemove.map((id) => ({ id })),
            };
            onChangeSnapshot(payload.data, payload.pageCount, payload.itemCount, edit);
          }
        },
        { source: 'user', scope: 'document' }
      );

      const unlistenSession = editor.store.listen(
        () => {
          if (isHydratingRef.current || isTvViewer) return;
          const now = performance.now();
          if (now - lastViewportSentAtRef.current < 45) return;
          lastViewportSentAtRef.current = now;
          sendViewport();
        },
        { scope: 'session' }
      );

      const pointers = createPointerIdle(window, (run) => window.setTimeout(run, 50));
      const unregister = registerContent(boardId, 'tldraw', contentOf(editor, pointers.whenIdle));

      return () => {
        unregister();
        pointers.dispose();
        unlistenUserDoc();
        unlistenSession();
      };
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [boardId, isTvViewer]
  );

  const hasCustomAssets = assetUrls && Object.keys(assetUrls).length > 0;

  return (
    <div className={`canvas-mount ${isTvViewer ? 'tv-readonly-canvas' : ''}`}>
      <Tldraw
        key={`${boardId}-${isTvViewer ? 'tv' : 'edit'}`}
        onMount={handleMount}
        assetUrls={hasCustomAssets ? (assetUrls as any) : undefined}
        autoFocus={!isTvViewer}
      />
      {isTvViewer && <LaserOverlay boardId={boardId} mapNormToScreen={mapNormToScreen} />}
    </div>
  );
}
