# whiteboard

A self-hosted whiteboard web app with tldraw and Excalidraw editors, realtime sync over WebSocket, PDF import and a shared library.

- Frontend: React 18, Vite, TypeScript. Server: Node 20, Express, ws (`server/index.mjs`).
- Env: `PORT` (default in image 8080), `DATA_DIR` (boards, assets, library), `NODE_ENV`, `TZ`.
- Health: `GET /api/health`.
- Build: `npm ci && npm run build`; typecheck with `npx tsc --noEmit`; run with `node server/index.mjs`.
- Docker: `compose.yaml` publishes 127.0.0.1:28090 and mounts `${CREW_SERVICE_DIR}/data` at `/app/data`; the image tag comes from `CREW_IMAGE`.
