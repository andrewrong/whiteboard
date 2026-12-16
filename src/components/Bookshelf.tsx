import React, { useMemo, useState } from 'react';
import type { BoardMeta, BoardType } from '../types';
import {
  CheckIcon,
  CopyIcon,
  DiagramIcon,
  EditIcon,
  PenIcon,
  SearchIcon,
  TrashIcon,
  TvIcon,
} from '../icons';

interface BookshelfProps {
  boards: BoardMeta[];
  loading: boolean;
  error: string | null;
  tvClients: number;
  onOpen: (id: string) => void;
  onEnterTvMode: () => void;
  onCreate: (type: BoardType) => Promise<void>;
  onRename: (id: string, title: string) => Promise<void>;
  onDuplicate: (id: string) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onRefresh: () => void;
}

function formatRelativeTime(ts: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 45) return 'Just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  if (diffSec < 86400 * 7) return `${Math.floor(diffSec / 86400)}d ago`;
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(ts));
}

export function Bookshelf({
  boards,
  loading,
  error,
  tvClients,
  onOpen,
  onEnterTvMode,
  onCreate,
  onRename,
  onDuplicate,
  onDelete,
  onRefresh,
}: BookshelfProps) {
  const [filter, setFilter] = useState<'all' | BoardType>('all');
  const [query, setQuery] = useState('');
  const [creating, setCreating] = useState<BoardType | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const filteredBoards = useMemo(() => {
    const q = query.trim().toLowerCase();
    return boards.filter((b) => {
      if (filter !== 'all' && b.type !== filter) return false;
      if (q && !b.title.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [boards, filter, query]);

  async function handleCreate(type: BoardType) {
    if (creating) return;
    setCreating(type);
    try {
      await onCreate(type);
    } finally {
      setCreating(null);
    }
  }

  async function commitRename(id: string) {
    const trimmed = editingTitle.trim();
    setEditingId(null);
    if (trimmed) {
      await onRename(id, trimmed);
    }
  }

  return (
    <div className="bookshelf-page">
      <header className="bookshelf-header">
        <div className="bookshelf-brand">
          <div className="brand-mark" aria-hidden="true">
            <PenIcon size={20} />
          </div>
          <div>
            <div className="brand-title-row">
              <h1 className="bookshelf-title">Whiteboard</h1>
              {tvClients > 0 && (
                <span className="tv-live-pill">
                  <span className="status-dot" />
                  <span>{tvClients} TV Connected</span>
                </span>
              )}
            </div>
            <p className="bookshelf-subtitle">
              Auto-saved · Apple Pencil Ready · Live TV Stage Sync
            </p>
          </div>
        </div>

        <div className="bookshelf-actions">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={onEnterTvMode}
            title="Enter fullscreen TV viewer mode that automatically follows iPad"
          >
            <TvIcon size={17} />
            <span>TV Stage Mode</span>
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={creating !== null}
            onClick={() => handleCreate('excalidraw')}
          >
            <DiagramIcon size={17} />
            <span>{creating === 'excalidraw' ? 'Creating…' : 'New Diagram'}</span>
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={creating !== null}
            onClick={() => handleCreate('tldraw')}
          >
            <PenIcon size={17} />
            <span>{creating === 'tldraw' ? 'Creating…' : 'New Board'}</span>
          </button>
        </div>
      </header>

      <section className="bookshelf-toolbar" aria-label="Filter and search">
        <div className="segmented-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={filter === 'all'}
            className={`seg-tab ${filter === 'all' ? 'active' : ''}`}
            onClick={() => setFilter('all')}
          >
            All ({boards.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filter === 'tldraw'}
            className={`seg-tab ${filter === 'tldraw' ? 'active' : ''}`}
            onClick={() => setFilter('tldraw')}
          >
            Handwriting ({boards.filter((b) => b.type === 'tldraw').length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filter === 'excalidraw'}
            className={`seg-tab ${filter === 'excalidraw' ? 'active' : ''}`}
            onClick={() => setFilter('excalidraw')}
          >
            Diagrams ({boards.filter((b) => b.type === 'excalidraw').length})
          </button>
        </div>

        <label className="search-box">
          <SearchIcon size={16} className="search-icon" />
          <input
            type="search"
            placeholder="Search boards…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
      </section>

      {error && (
        <div className="error-banner" role="alert">
          <span>{error}</span>
          <button type="button" className="btn btn-compact" onClick={onRefresh}>
            Retry
          </button>
        </div>
      )}

      {loading ? (
        <div className="board-grid" aria-busy="true">
          {[1, 2, 3].map((n) => (
            <div key={n} className="board-card skeleton-card">
              <div className="skeleton-sheet" />
              <div className="skeleton-line wide" />
              <div className="skeleton-line short" />
            </div>
          ))}
        </div>
      ) : filteredBoards.length === 0 ? (
        <div className="empty-state">
          <h2>{query ? 'No matching boards' : 'No boards yet'}</h2>
          <p>
            {query
              ? 'Try another search keyword or create a new board.'
              : 'Tap "New Board" for smooth Apple Pencil writing & multi-page notes, or "TV Stage Mode" on a TV screen to mirror live.'}
          </p>
          {!query && (
            <div className="empty-actions">
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => handleCreate('tldraw')}
              >
                <PenIcon size={17} />
                <span>New Board</span>
              </button>
            </div>
          )}
        </div>
      ) : (
        <div className="board-grid">
          {filteredBoards.map((board) => {
            const isEditing = editingId === board.id;
            const isConfirmingDelete = confirmDeleteId === board.id;
            const pages = board.pageCount || 1;
            const items = board.itemCount || 0;

            return (
              <article
                key={board.id}
                className="board-card"
                onClick={() => {
                  if (!isEditing && !isConfirmingDelete) {
                    onOpen(board.id);
                  }
                }}
              >
                <div
                  className={`board-preview ${
                    board.gridEnabled ? 'paper-grid' : 'paper-dots'
                  }`}
                >
                  <span
                    className={`engine-badge ${
                      board.type === 'tldraw' ? 'badge-ink' : 'badge-sketch'
                    }`}
                  >
                    {board.type === 'tldraw' ? (
                      <>
                        <PenIcon size={13} />
                        <span>Handwriting</span>
                      </>
                    ) : (
                      <>
                        <DiagramIcon size={13} />
                        <span>Diagram</span>
                      </>
                    )}
                  </span>

                  <span className="board-stats">
                    {board.type === 'tldraw'
                      ? `${pages} ${pages === 1 ? 'page' : 'pages'} · ${items} ${items === 1 ? 'item' : 'items'}`
                      : `${items} ${items === 1 ? 'item' : 'items'}`}
                  </span>
                </div>

                <div className="board-body">
                  {isEditing ? (
                    <form
                      className="rename-inline"
                      onClick={(e) => e.stopPropagation()}
                      onSubmit={(e) => {
                        e.preventDefault();
                        commitRename(board.id);
                      }}
                    >
                      <input
                        type="text"
                        value={editingTitle}
                        autoFocus
                        maxLength={80}
                        onChange={(e) => setEditingTitle(e.target.value)}
                        onBlur={() => commitRename(board.id)}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') setEditingId(null);
                        }}
                      />
                      <button
                        type="submit"
                        className="icon-btn primary-tint"
                        aria-label="Save name"
                      >
                        <CheckIcon size={16} />
                      </button>
                    </form>
                  ) : (
                    <h2 className="board-name" title={board.title}>
                      {board.title}
                    </h2>
                  )}

                  <div
                    className="board-footer"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <time className="board-time">
                      {formatRelativeTime(board.updatedAt)}
                    </time>

                    {isConfirmingDelete ? (
                      <div className="confirm-delete-row">
                        <button
                          type="button"
                          className="btn-danger-confirm"
                          onClick={async () => {
                            setConfirmDeleteId(null);
                            await onDelete(board.id);
                          }}
                        >
                          Delete
                        </button>
                        <button
                          type="button"
                          className="btn-cancel-inline"
                          onClick={() => setConfirmDeleteId(null)}
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <div className="card-actions">
                        <button
                          type="button"
                          className="icon-btn"
                          title="Rename"
                          aria-label="Rename"
                          onClick={() => {
                            setEditingId(board.id);
                            setEditingTitle(board.title);
                          }}
                        >
                          <EditIcon size={16} />
                        </button>
                        <button
                          type="button"
                          className="icon-btn"
                          title="Duplicate"
                          aria-label="Duplicate"
                          onClick={() => onDuplicate(board.id)}
                        >
                          <CopyIcon size={16} />
                        </button>
                        <button
                          type="button"
                          className="icon-btn danger-hover"
                          title="Delete"
                          aria-label="Delete"
                          onClick={() => setConfirmDeleteId(board.id)}
                        >
                          <TrashIcon size={16} />
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      <footer className="bookshelf-tip">
        <span>
          Tip: On iPad Safari, tap Share → "Add to Home Screen" for full-screen drawing. On TV, tap "TV Stage Mode" once to mirror your iPad automatically.
        </span>
      </footer>
    </div>
  );
}
