# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

This is a Yarn (Classic / v1) workspaces monorepo. Run all commands from the repo root. **Node.js 24+ is required** (`backend/package.json` declares `engines.node >= 24`; CI uses Node 24).

**Development:**
```bash
yarn dev              # run backend (ts-node-dev) and web (svelte-kit dev) concurrently
yarn backend-dev      # backend only, with hot reload
yarn web-dev          # web only
```

**Production:**
```bash
yarn start            # generate Prisma client, compile the backend (tsc → backend/dist), then run backend + built web (port 3000)
yarn backend build    # compile the backend only
```

Production never runs through ts-node: `backend/dist/index.js` is plain compiled JS, started by `scripts/start.sh` (the Docker `CMD`), which launches `node` directly rather than via `yarn`. Under ts-node the backend idled at ~1.5 GiB (in-process type-checking); compiled it idles at ~110 MB. `yarn web build` must have run before `yarn start`.

**Web workspace:**
```bash
yarn web lint         # prettier + eslint check
yarn web format       # prettier auto-fix
yarn web check        # svelte-check type checking
```

**Testing:**
```bash
yarn test              # run backend tests once
yarn test:watch        # vitest watch mode
```

**Database:**
```bash
yarn backend prisma generate   # regenerate Prisma client after schema changes
yarn backend prisma migrate dev  # run migrations in development
```

**Docker:**
```bash
docker compose up     # build and run via docker-compose.yaml
```

## Architecture

> For diagrams (system design, ingestion/transcoding workflows, data flow, data model) see [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

### Overview

The system automatically converts MP4 recordings to multi-rendition HLS for video-on-demand. There are two ingestion paths that both feed a single sequential transcoding queue.

### Backend (`backend/src/`)

**Ingestion path 1 — filesystem watcher** (`watcher/watcher.ts`): Chokidar watches the top level of the `SOURCE` directory (default `/source/`, `depth: 0`) for new `.mp4` files; hidden files and anything in subdirectories (`google/`, `converted/`) are excluded by `isIgnored()`. The predicate must never ignore the `SOURCE` root itself — chokidar evaluates it too, and ignoring it silently disables the watcher. `awaitWriteFinish` (10 s stable size) plus a 10-second debounce in `index.ts` wait for file transfers to complete before enqueuing.

**Ingestion path 2 — Google Pub/Sub** (`watcher/pubsub.ts`): Listens for `google.workspace.meet.recording.v2.fileGenerated` events. On receipt, streams the recording from Google Drive into `SOURCE/google/` (written as `<name>.mp4.part`, renamed when complete — never buffered in memory), then enqueues it for transcoding. The Meet (`ConferenceRecordsServiceClient`) and Drive (`@googleapis/drive`) clients are module-level singletons; creating a Meet client per call leaks a gRPC channel each time. On startup, `getAllUnfinished()` replays `processed=false` records created within the last `REPLAY_MAX_AGE_DAYS` (default 30, see `watcher/unfinished.ts`) — older rows can't yield a recording (Meet keeps conference records ~30 days; rooms that were never recorded stay unprocessed forever).

**Transcoder** (`ffmpeg/ffmpeg.ts`): A singleton `Transcoder` class with an internal queue. Jobs are processed one at a time. For each job it:
1. Creates the output directory under `DEST`
2. Spawns worker threads (resolved next to `ffmpeg.ts` via `__dirname`, so `.js` in `dist/` and `.ts` under `ts-node-dev`): `fpscheck-worker.ts` + `framecount-worker.ts` (for progress tracking), `screenshot-worker.ts` (cover image at 00:00:10), and `transcode-worker.ts` (actual encoding)
3. Transcodes to 4 renditions (360p/480p/720p/1080p) using NVIDIA cuvid hardware acceleration (`h264_cuvid`). The transcode worker reports `{ done }` only on a clean ffmpeg exit, otherwise `{ failed }`.
4. On `{ failed }` (or a worker crash): logs the error and moves on — no master playlist, no move, no publish; the source stays in place for a retry.
5. On `{ done }` (`finish()`): writes the HLS master playlist (`index.m3u8`) **last**, so a folder never advertises renditions that were not fully produced, then moves the source file to a `converted/` subdirectory
6. If `autoPublish=true` (set only on the Pub/Sub ingestion path), runs `autoPublish()`: marks `videoProcess.processed=true`, then creates a `videoTable` record (`name`=`className`, `baseUrl`=`${VOD_BASE_URL}/${name}`, `type='vod'`, `allowAll=false`, `fileType='HLS'`) and one `videoAccess` join row per participant user id carried in `queue.meta.participants`.

After each transcode step, progress is broadcast to all connected Socket.io clients.

The job/queue shape is defined by the `Queue` interface in `types.ts`: `{ name, inputPath, outputPath, autoPublish?, meta?: { id, participants: number[], className } }`. Filesystem-watcher jobs omit `autoPublish`/`meta`, so they transcode without publishing to Postgres.

**API** (`api/express.ts`): Express server with Socket.io. Two REST endpoints: `GET /status` (current job progress) and `GET /queue` (pending jobs). Socket.io emits `status` and `queue` events on every state change, and pushes current state to each client immediately on `connection`.

### Web (`web/src/`)

SvelteKit frontend. Connects to the backend via Socket.io (URL from `PUBLIC_SOCKET_URL` env var, defaults to same origin) to display live transcoding status and queue. Built with Tailwind CSS.

### Database (Prisma + PostgreSQL)

The whole backend shares one `PrismaClient`, exported from `backend/src/db.ts` — do not `new PrismaClient()` elsewhere (each instance has its own query engine and connection pool).

Key models (`backend/prisma/schema.prisma`):
- `videoProcess` — tracks Google Meet recordings: `spaceName`, `createdAt`, `subscribed`, `downloaded`, `processed`, `participants` (JSON array of user ids), `className`, and `teacherId` → `teacher` relation to `userTable`.
- `videoTable` — published VOD entries: `name`, `baseUrl`, `type`, `allowAll` (default `true`; set `false` on auto-publish), `fileType` (default `HLS`).
- `videoAccess` — join table granting individual users access to a `videoTable` entry (`videoId` + `userId`, unique together). Auto-publish populates this from `videoProcess.participants`. Note: this model uses row-level security and needs the extra setup described at https://pris.ly/d/row-level-security for migrations.
- `userTable` / `postTable` — user/content management shared with a broader platform.

### Environment Variables

| Variable | Default | Purpose |
|---|---|---|
| `SOURCE` | `/source/` | Input directory for MP4 files |
| `DEST` | `/dest/` | Output directory for HLS segments |
| `PORT` | `4000` | Backend API/Socket.io port |
| `CORSHOST` | `https://vodstatus.picturo.us` | Allowed CORS origin |
| `SOCKET_PATH` | `/socket.io` | Socket.io server endpoint path (set to match a reverse-proxy path prefix, e.g. `/socket`) |
| `DATABASE_URL` | — | Prisma primary connection string |
| `DIRECT_URL` | — | Prisma direct connection string |
| `PROJECT_ID` | — | Google Cloud project ID |
| `TOPIC_NAME` | — | Pub/Sub topic name |
| `SUBSCRIPTION_NAME` | — | Pub/Sub subscription name |
| `CLIENT_EMAIL` | — | Service account email |
| `PRIVATE_KEY` | — | Service account private key |
| `SUBJECT` | — | Domain-wide delegation subject |
| `VOD_BASE_URL` | `https://vod.supapanya.com` | Base URL for auto-published VOD entries |
| `REPLAY_MAX_AGE_DAYS` | `30` | Startup replay only re-checks unprocessed `videoProcess` rows created within this many days |
| `PUBLIC_SOCKET_URL` | _(same origin)_ | Socket.io server origin consumed by the web UI at runtime via `$env/dynamic/public`. Must be a bare origin (`https://host[:port]`) with **no path** — any path segment is parsed by socket.io-client as a namespace, not a URL path, and will fail with "Invalid namespace" |
| `PUBLIC_SOCKET_PATH` | `/socket.io` | Socket.io client endpoint path; must match `SOCKET_PATH` on the backend. Use this (not a path on `PUBLIC_SOCKET_URL`) to route through a reverse-proxy path prefix |

### Docker & CI

`docker-compose.yaml` mounts host paths and uses `runtime: nvidia`, passing `NVIDIA_VISIBLE_DEVICES`/`NVIDIA_DRIVER_CAPABILITIES` to the container.

Four GitHub Actions workflows:
- `.github/workflows/test.yml` — compiles the backend (`yarn backend build`) and runs `yarn test` (Vitest, 61 tests) on Node 24 for every push and PR to `main`.
- `.github/workflows/main.yml` ("CI") — on every push, runs `yarn web lint` then `yarn web build` (lints and builds the web workspace on Node 24).
- `.github/workflows/docker.yml` — builds and pushes to `ghcr.io/bossoq/auto-convert-to-hls` on every push to `main`, tagged with short SHA and `latest`.
- `.github/workflows/release.yml` — on a PR merged into `main` that carries the `release` label, reads the version from `package.json`, creates a GitHub Release (`v<version>`), and pushes a versioned + `latest` image. (The old `/release` body marker is no longer used.)

### Testing

Tests live in `backend/src/__tests__/` (`renditions`, `watcher`, `transcoder`, `express`, `unfinished`). All tests mock Worker threads, PrismaClient, and fs — no GPU, database, or ffmpeg required to run them. Run them with `yarn test` (requires Node 24).

### Hardware Dependency

The transcoder requires an NVIDIA GPU. It decodes with `-hwaccel cuvid` / `h264_cuvid` and encodes with `h264_nvenc` (see `default-renditions.ts` and `transcode-worker.ts`).
