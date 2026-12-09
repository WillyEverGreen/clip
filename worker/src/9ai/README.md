# 9ai Gateway Module (`worker/src/9ai/`)

Dedicated module for Clip's optional CLI AI gateway (`/9ai`, `/9ai/health`, `/9ai/ask`, `/9ai/:token`, `/api/9ai/*`).

## Files
- `index.ts` — Clean barrel exporting the route handlers mounted in `worker/src/index.ts`.
- `handler.stub.ts` — Tracked fallback placeholder returning `404 Not Found` on fresh clones.
- `handler.ts` — Private gateway implementation (git-ignored; copied from `handler.stub.ts` by `scripts/postinstall.js` only when missing).
- Pages Functions entrypoints live under `functions/9ai/` (Cloudflare Pages convention for `/9ai*` routes, also git-ignored).
