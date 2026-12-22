<p align="center"><img src="docs/images/banner.svg" alt="archive-gateway" width="100%"></p>

The Cloudflare Worker in front of the SolixDB archive. It serves the archive's files from a private B2 bucket at `https://archive.solixdb.com/pubnet/v1/...`, and once an hour it starts the job that adds new ledgers to the archive.

The files and their layout are defined in [stellar-archive's `docs/format.md`](https://github.com/SolixDB/stellar-archive/blob/main/docs/format.md). This Worker only serves them: it never changes a byte.

## What it serves

```
https://archive.solixdb.com/pubnet/v1/manifest.json
https://archive.solixdb.com/pubnet/v1/chunks/004092.lcm
https://archive.solixdb.com/pubnet/v1/chunks/004092.idx
...
```

- `GET` and `HEAD` only; anything else is 405. Paths outside `/pubnet/v1/` are 404, except the landing page's files (below).
- Each request becomes a signed `GET` to B2 with a read-only key. The client's `Range` header is passed through, so a reader can fetch one ledger out of a 3 GB `.lcm`.
- CORS is open (`Access-Control-Allow-Origin: *`), and `Content-Range`, `Content-Length`, `ETag` and `Accept-Ranges` are exposed, so a browser can read the archive directly.
- `Content-Type` is `application/json` for `.json`, otherwise `application/octet-stream`.

| Files | Caching |
|---|---|
| `.lcm` | none: streamed from B2 every time (larger than Cloudflare's 512 MB cache limit) |
| `manifest.json` | 60 s |
| everything else (`.idx`, `.hdr`, `.txidx`, `.acctidx`, chunk `.json`) | 1 year, `immutable`: written once, never changed |

A `Range` request on a cached file is answered from the cache.

## Landing page

`https://archive.solixdb.com/` is a static page in `public/`: what the archive is, where to start, its live status and file list (read from `manifest.json` and each chunk's `.json` in the browser), and how to read a ledger. Cloudflare serves `public/` as static assets before the Worker runs, so these files never reach the Worker code; anything not in `public/` goes to the Worker as above. `robots.txt` keeps crawlers out of `/pubnet/`.

## Hourly trigger

A Cron Trigger (minute 27 of every hour, UTC, just after the SDF data lake's hourly upload) calls GitHub's workflow dispatch API to start `archive-hourly` in [stellar-archive](https://github.com/SolixDB/stellar-archive). That workflow seals every chunk the lake now has in full, copies the ledgers after it into an hourly tail file, updates the indexes and writes a new `manifest.json`. The work runs on GitHub; the Worker only starts it. A failed dispatch shows as a failed run in the Worker's Cron Events.

## Secrets

Set as Worker secrets, never in `wrangler.jsonc`:

| Name | What |
|---|---|
| `B2_ENDPOINT` | e.g. `https://s3.us-east-005.backblazeb2.com` |
| `B2_REGION` | the bucket's region |
| `B2_BUCKET` | bucket name |
| `B2_KEY_ID`, `B2_KEY` | a read-only B2 application key |
| `GH_TOKEN` | fine-grained GitHub token: `SolixDB/stellar-archive` only, Actions: read and write |

For local development, put them in `.dev.vars` (gitignored).

## Develop

```
pnpm install
pnpm test          # vitest in the Workers runtime; B2 and GitHub are mocked
pnpm typecheck
pnpm dev           # wrangler dev on http://localhost:8787
```

With `pnpm dev` running, `curl "http://localhost:8787/cdn-cgi/local/scheduled"` fires the cron handler once. It uses the real `GH_TOKEN` from `.dev.vars`, so it starts a real workflow run.

`scripts/speed.py` compares reading the same ledgers through the Worker and from the SDF lake, and checks that the bytes match:

```
python3 -I scripts/speed.py https://archive.solixdb.com 4092
```

## Deploy

```
npx wrangler deploy --secrets-file .dev.vars
```

The secrets go up with the code, so the live Worker never runs without them. The route is the custom domain only; `workers.dev` is off.

Dual-licensed under MIT or Apache-2.0.
