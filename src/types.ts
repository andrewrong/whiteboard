export type BoardType = 'tldraw' | 'excalidraw';

export interface BoardMeta {
  id: string;
  title: string;
  type: BoardType;
  createdAt: number;
  updatedAt: number;
  /** When `data` last changed; a save of only the title or the grid leaves it. */
  contentUpdatedAt?: number;
  /** The version of `data`; older servers do not say. */
  contentRev?: number;
  pageCount: number;
  itemCount: number;
  gridEnabled: boolean;
}

export interface BoardRecord extends BoardMeta {
  data: any;
}

export type SaveStatus = 'saved' | 'saving' | 'offline' | 'error' | 'gone';
