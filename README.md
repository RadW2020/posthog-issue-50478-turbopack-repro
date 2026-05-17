# Reproducible repro for PostHog issue #50478 (PR #58562)

End-to-end, deterministic reproduction of the symbolication-on-Turbopack flow
that PR #58562 was trying to fix. Built in response to the maintainer's
[request for a repro](https://github.com/PostHog/posthog/pull/58562#issuecomment-4472565865)
("please do share the repro if you can — I set up the stack locally and
intercepted `.capture()` in ~20 runs, chunk_id was always properly attached").

This repro confirms the maintainer's read: in the happy path, chunk_id **is**
attached and the PR's `turbopack:///` scheme allowlist in
`RawJSFrame::source_url()` is **not** load-bearing for symbolication. See
TL;DR below for the mechanics.

**Fastest path:** `./repro.sh` (Node 20+, no PostHog account or internet
required past `npm install` and `playwright install`).

## TL;DR — findings

With `next@16.1.6` + `@posthog/nextjs-config@1.8.18` + `@posthog/cli@0.5.30` +
`posthog-js@1.373.5` (the reporter's stack, exactly), running through the full
production-build flow against a mock collector and driving the page with a real
headless browser:

> Note on cli version: `@posthog/nextjs-config@1.8.18` pins `@posthog/cli` to
> `~0.5.29` (so 0.5.30 is what `npm install` resolves into `node_modules`), not
> 0.7.x. The maintainer's comment mentions `posthog-cli 0.7.11`, which would
> only land via a different `nextjs-config` version or a manual override.
> Haven't audited the 0.5 → 0.7 cli diff myself, so flagging the mismatch
> rather than claiming it's harmless.

1. `posthog-cli sourcemap process` enumerates 48 Turbopack-emitted `.js` / `.js.map`
   pairs across `.next/server/...` and `.next/static/chunks/...`, **injects** a
   short runtime-readable preamble into each:
   ```js
   try { var e = ...globalThis,
     n = (new e.Error).stack;
     n && (e._posthogChunkIds = e._posthogChunkIds || {},
           e._posthogChunkIds[n] = "019e3157-418f-7f52-814b-ec4e18691efd");
   } catch(e) {}
   ```
   then **uploads** the (source, map) pair under that UUIDv7 `chunk_id`. The full
   list of uploaded chunk_ids is in
   [`captured/build_uploaded_chunk_ids.json`](captured/build_uploaded_chunk_ids.json).
2. At runtime, `posthog-js` `captureException` walks the stack and pairs each
   frame against `_posthogChunkIds`, producing an `$exception_list` where every
   frame has:
   - `filename`: a **plain `http://…/_next/static/chunks/<hash>.js`** URL.
   - `chunk_id`: a UUIDv7 that **exactly matches** the marker that
     `posthog-cli` injected at build time (and uploaded the symbol set under).
   See [`captured/runtime_frame_prod.json`](captured/runtime_frame_prod.json).
3. Same is true in `next dev` (Turbopack dev mode) — see
   [`captured/runtime_frame_dev.json`](captured/runtime_frame_dev.json) — except
   no chunk_id (since the production-only `runAfterProductionCompile` hook
   doesn't fire). Still `http://` URLs. **No `turbopack:///` URLs reach cymbal
   as a frame `filename` in either mode.**

Therefore: PR #58562's `turbopack:///` + `webpack:///` scheme allowlist in
`RawJSFrame::source_url()` is **not load-bearing for symbolication in this happy
path**. Both before and after the patch, `RawJSFrame::get_ref()` returns
`OrChunkId::Both { url, id }` (production) or `OrChunkId::Inner(url)` (dev) and
proceeds through `ChunkIdFetcher::fetch`, which then resolves via the chunk_id
record in Postgres — without ever touching the scheme check.

The maintainer's read is correct. If real users still see symbol sets at
`LAST USED = -` after this lands, the bug is somewhere other than the scheme
check: a different code path emitting `turbopack:///` (sourcemap `sources`
array? error message paths? a different SDK?), or a chunk_id pairing problem
that doesn't manifest with `@posthog/nextjs-config@1.8.18`, or a separate issue
downstream of the resolve.

## Layout

```
mock-collector/server.js              # plain Node HTTP server pretending to be PostHog
                                      # - logs every inbound request to captured/raw/
                                      # - returns shapes that posthog-cli + posthog-js accept
                                      # - serves the real posthog-js dist modules so the SDK's
                                      #   lazy-loaded `exception-autocapture` actually runs
nextjs-app/                           # Next.js 16.1.6 + posthog-js + @posthog/nextjs-config
nextjs-app/capture-runtime.mjs        # playwright driver: opens /throw, clicks, captures the
                                      # SDK's outbound $exception payload via before_send

captured/build/                       # mock-collector requests during the build phase
captured/build_uploaded_chunk_ids.json # extracted: every chunk_id posthog-cli uploaded
captured/runtime_events_prod.json     # SDK-emitted events from the prod-build run
captured/runtime_frame_prod.json      # top frame from runtime_events_prod.json — what
                                      # cymbal would deserialize as RawJSFrame
captured/runtime_events_dev.json,     # same artifacts from a `next dev` run, for comparison
captured/runtime_frame_dev.json
captured/runtime_console_dev.log      # browser console output during the dev capture
```

## Run it (clean reproduction from scratch)

Requirements: Node 20+, npm. macOS or Linux. No PostHog account, no internet
needed past `npm install` + `playwright install`.

### One-shot

```bash
./repro.sh
```

Does install → start collector → prod build → next start → playwright capture →
print key diagnostics → clean up child processes. Idempotent (safe to re-run).

Pre-flights `:8000` and `:3000` and bails with a clear message if either is in
use (so the repro can't silently run against the wrong server). To use other
ports:

```bash
APP_PORT=3010 COLLECTOR_PORT=8010 ./repro.sh
```

### Manual / step-by-step (for poking at intermediate state)

```bash
# 1. install
cd nextjs-app && npm install && npx playwright install chromium && cd ..

# 2. start the mock collector
node mock-collector/server.js &
COLLECTOR_PID=$!
sleep 1

# 3. production build — exercises posthog-cli sourcemap process
cd nextjs-app
NEXT_PUBLIC_POSTHOG_HOST=http://127.0.0.1:8000 \
POSTHOG_PROJECT_ID=1 \
POSTHOG_PERSONAL_API_KEY=phx_mock_personal_api_key_for_repro \
TURBOPACK=1 \
npm run build

# 4. start the production server
NEXT_PUBLIC_POSTHOG_HOST=http://127.0.0.1:8000 \
NEXT_PUBLIC_POSTHOG_KEY=phc_repro_mock_key \
node ./node_modules/.bin/next start &
NEXT_PID=$!
sleep 5

# 5. drive playwright: open /throw, click, capture $exception
node ./capture-runtime.mjs

# 6. inspect the captures
ls ../captured/raw/                          # mock-collector traffic, sequentially numbered
cat ../captured/runtime_frame_prod.json      # the top frame from $exception_list

# cleanup
kill $NEXT_PID $COLLECTOR_PID
```

## The diagnostic question, mechanically

```bash
# What chunk_ids did posthog-cli inject into the built JS?
grep -E '_posthogChunkIds\[n\]=' nextjs-app/.next/static/chunks/*.js | head

# What chunk_id did the SDK attach to the runtime frame?
jq -r '.chunk_id' captured/runtime_frame_prod.json

# Do they match?
RUNTIME_CID=$(jq -r '.chunk_id' captured/runtime_frame_prod.json)
RUNTIME_FILE=$(jq -r '.filename' captured/runtime_frame_prod.json | awk -F'/' '{print $NF}')
grep "$RUNTIME_CID" "nextjs-app/.next/static/chunks/$RUNTIME_FILE"          # → matches
grep "$RUNTIME_CID" captured/build/0003_*bulk_start_upload*.json | head -1  # → also matches
```

In our canonical run:
- Runtime frame `filename`: `http://127.0.0.1:3000/_next/static/chunks/e15e8421aa49ab1a.js`
- Runtime frame `chunk_id`: `019e3157-418f-7f52-814b-ec4e18691efd`
- Built file `e15e8421aa49ab1a.js` contains the exact same UUID in its
  `_posthogChunkIds[…] = "…"` preamble
- The same UUID appears in
  `captured/build/0003_POST_..._bulk_start_upload.json` as one of the 48
  `symbol_sets[].chunk_id` entries the CLI uploaded

So: cymbal would receive `RawJSFrame { filename: "http://…/e15e8421aa49ab1a.js",
chunk_id: Some("019e3157-…") }` and take the `OrChunkId::Both { url, id }`
branch, which prefers the chunk-id lookup. The scheme check on `filename` never
becomes load-bearing.

## What the maintainer asked, and what this answers

> I wasn't really able to repro this — and I'm inclined to think this is not the
> actual source of the issue. […] When chunk-id resolves in Postgres the outcome
> is identical; when chunk-id is missing the lookup now attempts a
> reqwest::Client::get(url) call, which will fail at the scheme check inside
> reqwest (non-HTTP scheme), so the frame ends up unresolved either way — just
> via a different error path.

This repro confirms the first half empirically (chunk-id is present, matches,
and outcome is identical with or without the PR's scheme allowlist) and makes
the second half irrelevant in practice for this stack — `turbopack:///` URLs
simply never reach cymbal as a frame `filename` with this version of the
nextjs-config + cli + posthog-js triplet.

## Open follow-up questions

1. **Where does the reporter actually see `turbopack:///`?** The most plausible
   candidates: (a) inside the sourcemap's own `sources` array (which cymbal
   doesn't dispatch on); (b) a different SDK or older instrumentation;
   (c) a build configuration that skips the `posthog-cli` injection step so
   frames go without chunk_id, but the URL is *still* `http://` and only the
   reqwest fallback fails.
2. **Why do symbol sets stay at `LAST USED = -`?** This repro shows chunk-id
   pairing is correct in the happy path, so the actual symptom must be
   somewhere else — worth tracing on a real PostHog instance with this exact
   stack, or asking the reporter for `network` HAR + a sample raw `$exception`
   payload.

## Caveats / scope of this repro

- Uses a mock collector, not a real PostHog server. The mock is permissive: it
  returns just enough shape to keep `posthog-cli` and `posthog-js` from
  aborting. If a real PostHog rejects the upload for an unrelated reason
  (auth, quota, content-hash mismatch, schema drift), this repro wouldn't catch
  that.
- The SDK never POSTs the `$exception` event over the network in this lab
  setup — it's intercepted by `before_send` and dumped to the browser console.
  That's deliberate: we want the payload structure, not the round-trip. The
  payload we capture is what *would* be sent.
- Playwright is detected as a likely bot by the SDK, so the repro sets
  `opt_out_useragent_filter: true` in the SDK config. This only matters for the
  repro; it doesn't change what a real user's browser would emit.
- Per-build artifacts (`.next/`, `nextjs-app/node_modules/`, `captured/raw/`,
  the binary sourcemap upload bodies under `captured/build/*mock_s3_upload*`)
  are gitignored. The diagnostically interesting captures are committed.
