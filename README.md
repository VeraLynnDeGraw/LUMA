# LUMA

A React + Vite + TypeScript port of `reference/luma-design.html`, plus a small
Node server that serves the build and proxies chat to local Ollama.
Everything is loopback-only: the app is meant to run on this laptop, offline.

## Run

Prerequisites: Node 20+, and Ollama running locally with the model pulled:

```sh
ollama serve
ollama pull llama3:latest
```

Development (two terminals):

```sh
npm install
npm run server   # Node server on http://127.0.0.1:3100 (API + /api/chat)
npm run dev      # Vite on http://127.0.0.1:5173, proxies /api to :3100
```

Production:

```sh
npm install
npm run build    # typecheck + build to dist/
npm start        # serves dist/ and the API on http://127.0.0.1:3100
```

Open http://127.0.0.1:3100 (or :5173 in dev).

## Image generation services (optional)

Generation needs MongoDB (projects/generations) and ComfyUI (images), both on
loopback. Chat/planning works with Ollama alone; `/api/health` reports each
service as `up`/`down`, and those indicators show in the web Resources panel
and the TUI header.

```sh
# MongoDB (skip if already running as a service):
mongod --fork --logpath /tmp/mongod.log --dbpath ~/.local/share/mongodb --bind_ip 127.0.0.1 --port 27017

# ComfyUI (from your ComfyUI checkout; checkpoint must exist under models/checkpoints):
cd ~/ComfyUI && .venv/bin/python main.py --listen 127.0.0.1 --port 8188

# Ollama:
ollama serve && ollama pull llama3:latest
```

Configuration (all loopback-enforced): `MONGODB_URI`
(default `mongodb://127.0.0.1:27017/luma`), `COMFYUI_BASE_URL`
(default `http://127.0.0.1:8188`), `COMFY_CHECKPOINT`
(default `v1-5-pruned-emaonly.safetensors`), and the workflow node mapping
`COMFY_POSITIVE_NODE` / `COMFY_NEGATIVE_NODE` / `COMFY_SEED_NODE` /
`COMFY_LATENT_NODE` / `COMFY_CHECKPOINT_NODE` (defaults match the templates
in `workflows/`). Generated PNGs land in `outputs/` (gitignored) and are
served at `/api/outputs/<id>.png`.

### Capacity settings (per project, stored in MongoDB)

Each project carries generation capacity settings, sized for an 8 GiB VRAM
GPU (e.g. RTX 2070 / SD1.5) and enforced server-side on both
`PATCH /api/projects/:id` (`{settings: {...}}`) and `POST /api/generate`
(body fields `steps`/`maxConcurrent` override the project values):

| profile | width×height | steps | maxConcurrent |
| --- | --- | --- | --- |
| `eco` | 512×512 | 15 | 2 |
| `balanced` (default) | 1024×768 | 25 | 1 |
| `detail` | 1280×960 | 35 | 1 |

Bounds: dimensions 64–2048 (multiple of 8), steps 1–40, concurrency 1–2 —
out-of-range values are rejected with 400. Selecting a profile supplies
defaults for fields you don't specify. If MongoDB is offline these endpoints
return 503 and generation is unavailable; chat keeps working.

### Cleaning up outputs

Generated PNGs accumulate in `outputs/`; generation records stay in MongoDB.
To reclaim disk (records remain unless you also delete them):

```sh
rm outputs/*.png                      # image files only
mongosh mongodb://127.0.0.1:27017/luma --eval 'db.generations.deleteMany({})'
```

The TUI (`npm run menu`) and web UI generation flows honour the active
project's saved settings.

## Test

```sh
npm test         # node --test server/server.test.mjs (stub-Ollama server tests)
```

The server tests use a stub Ollama on an ephemeral loopback port, so they need
neither a real model nor port 3100. They cover: health/static serving,
`/api/chat` forwarding with the forced model and `{reply}` response shape,
loopback Host/Origin rejection, request validation (415/400/413/405),
unknown-API 404, path-traversal refusal, and upstream-failure mapping to 502.

## What it does (ported from the reference)

- **Ball orb** (`<canvas>`): sacred-geometry backdrop, halo, shadow, glass
  sphere with six great-circle surface dots and a glint. The light source
  follows the pointer. **Drag the orb to throw it** — it keeps spinning and
  slows down (velocity decays per frame). Honours `prefers-reduced-motion`.
- **Bunny chat**: the bunny's eyes follow the pointer, its ears lift when the
  pointer is near, and clicking it (or Enter/Space when focused) makes it hop
  and focuses the message box. Sending appends your line, shows
  “LUMA: thinking…”, then the reply. On any failure the line becomes
  “LUMA: I’m not connected to a model yet.” and nothing is saved. Successful
  exchanges are stored in the current project.
- **Colours (hidden settings)**: the faint ⚙ at the top of the sidebar opens
  a `<details>` with Night/Panel/Accent/Glow pickers and Reset colours.
  Colours are **per project**: changing them restyles the whole app (orb,
  panels, bunny star) for that project only, and a new project inherits the
  current project's colours, exactly as in the reference.
- **Saved projects**: New / Rename / Delete (Delete is two-step:
  “Click again to delete”), project switcher, automatic saving to
  `localStorage` under the `luma-projects` key (the reference format:
  `{name, colors, chat}` per project). If storage can't be read, saving is
  switched off rather than overwriting anything, and the status line says so.
- **Import / export**: Export downloads `<name>.luma.json` containing
  `{format: 'luma-project', version: 1, project}`. Import accepts that shape
  (max 2 MB), cleans it (name ≤ 60 chars, colour fallbacks, chat filtered to
  user/assistant entries, last 200 kept) and adds it as a new project.
- **Tabs / Agents / Activity / Resources**: Canvas/Files/Code tabs and the
  three right-hand panels are present with the reference's exact
  “not connected yet” texts — no behaviour was invented beyond the reference.

## Server (`server/server.js`)

- Binds `127.0.0.1` only, port 3100 (`PORT` env overrides the port for
  testing; the bind address is never taken from the environment).
- Loopback checks on every request: remote address, `Host` header (hostname
  loopback and port matching the listening socket), and `Origin` header when
  present (loopback http/https only). Violations get a 403 JSON error. This
  blocks both direct non-local connections and browser pages on other origins.
- `POST /api/chat` expects `{messages: [{role, content}]}` and returns
  `{reply: string}` — the exact shape the reference client checks. It always
  calls Ollama with `llama3:latest` server-side (a client-supplied model is
  ignored), validates roles/content (1–200 messages, ≤16 KB each, ≤1 MB body),
  times out after 120 s, and maps upstream problems to 502/504 JSON errors.
  The Ollama base URL defaults to `http://127.0.0.1:11434` and must remain
  loopback (`OLLAMA_BASE_URL` override is refused otherwise).
- `GET /api/health` → `{ok: true, model: 'llama3:latest'}`.
- Static files are served from `dist/` with path-traversal protection,
  `nosniff`/`no-referrer` headers, and an SPA fallback to `index.html`.
  No CORS headers are sent (the app is same-origin in both dev and prod).

## Layout

| File | Purpose |
| --- | --- |
| `src/App.tsx` | The ported UI: orb canvas + drag physics, bunny, projects, chat |
| `src/storage.ts` | `luma-projects` load/save + the reference `clean()` sanitiser |
| `src/api.ts` | `POST /api/chat` client expecting `{reply}` |
| `src/styles.css` | Reference stylesheet, verbatim |
| `server/server.js` | Loopback Node server: static `dist/` + chat proxy |
| `server/server.test.mjs` | Server tests against a stub Ollama |
| `vite.config.ts` | Dev server on 127.0.0.1:5173, proxies `/api` to :3100 |
