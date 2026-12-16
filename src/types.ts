export type BoardType = 'tldraw' | 'excalidraw';

export interface BoardMeta {
  id: string;
  title: string;
  type: BoardType;
  createdAt: number;
  updatedAt: number;
  pageCount: number;
  itemCount: number;
  gridEnabled: boolean;
}

export interface BoardRecord extends BoardMeta {
  data: any;
}

export type SaveStatus = 'saved' | 'saving' | 'offline' | 'error';
