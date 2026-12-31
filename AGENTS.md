# Rules for agents working in this repository

Whiteboard: a small web app (React 18 + Vite + TypeScript with tldraw and Excalidraw; Node 20 Express + ws server in
`server/index.mjs`). Boards, assets and the library are stored under `DATA_DIR`; PDFs are rendered with `pdftoppm`.

- Talk to the owner in Chinese. Write code, comments and commit messages in English.
- Build and check: `npm ci && npx tsc --noEmit && node --check server/index.mjs && ls test/*.test.mjs && node --test test/*.test.mjs && npm run build`.
- Tests use Node's built-in `node --test` and live in `test/`; do not add a third-party test framework.
- Run locally: `PORT=8080 DATA_DIR=./data node server/index.mjs` after a build (`data/` is git-ignored).
- Never read, print or commit anything from the live data directory. No token, password, absolute path of a machine, host name or personal data in any file, commit or PR text.
- Keep dependency versions as they are unless the task says to upgrade; `package-lock.json` is committed and `npm ci` must pass.
- The base image in `Dockerfile` is pinned by tag and digest; an upgrade changes the digest in one PR and says why.
- `compose.yaml` takes `CREW_SERVICE_DIR` and `CREW_IMAGE`, has no `container_name`, binds 127.0.0.1:28090 only, and keeps the resource limits and log rotation.
- Nobody runs `docker compose up` by hand here; the deploy tooling ships merged commits.
