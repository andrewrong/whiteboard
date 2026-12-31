type MessageHandler = (msg: any) => void;

class RealtimeClient {
  private ws: WebSocket | null = null;
  private handlers = new Set<MessageHandler>();
  private reconnectTimer: number | null = null;
  private role: 'presenter' | 'tv' = 'presenter';
  private boardId: string | null = null;
  private connected = false;
  private statusListeners = new Set<(connected: boolean) => void>();
  private dropped = new Set<string>();

  connect(role: 'presenter' | 'tv', boardId: string | null) {
    this.role = role;
    this.boardId = boardId;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      if (this.ws.readyState === WebSocket.OPEN) {
        this.send({ type: 'join-board', role, boardId });
      }
      return;
    }
    this.openSocket();
  }

  private openSocket() {
    if (this.reconnectTimer) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const params = new URLSearchParams({ role: this.role });
    if (this.boardId) params.set('boardId', this.boardId);
    const ws = new WebSocket(`${proto}//${window.location.host}/ws?${params.toString()}`);
    this.ws = ws;

    ws.onopen = () => {
      this.setConnected(true);
      this.send({ type: 'join-board', role: this.role, boardId: this.boardId });
    };

    ws.onmessage = (ev) => {
      try {
        const parsed = JSON.parse(ev.data);
        for (const fn of this.handlers) {
          fn(parsed);
        }
      } catch {
        // ignore
      }
    };

    ws.onclose = () => {
      this.setConnected(false);
      this.ws = null;
      this.reconnectTimer = window.setTimeout(() => this.openSocket(), 1500);
    };

    ws.onerror = () => {
      ws.close();
    };
  }

  private setConnected(val: boolean) {
    if (this.connected !== val) {
      this.connected = val;
      for (const fn of this.statusListeners) fn(val);
    }
  }

  isConnected() {
    return this.connected;
  }

  onStatus(fn: (connected: boolean) => void) {
    this.statusListeners.add(fn);
    fn(this.connected);
    return () => {
      this.statusListeners.delete(fn);
    };
  }

  subscribe(fn: MessageHandler) {
    this.handlers.add(fn);
    return () => {
      this.handlers.delete(fn);
    };
  }

  /** The board is gone: none of its content is sent any more. */
  drop(boardId: string) {
    this.dropped.add(boardId);
  }

  send(payload: any) {
    const isContent = payload.type === 'excalidraw-sync' || payload.type === 'tldraw-diff';
    if (isContent && this.dropped.has(payload.boardId)) return;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }
}

export const realtime = new RealtimeClient();
