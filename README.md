# Empirical investigation: PostHog issue #50478 / PR #58562

> **What this is, and what it is not.** This is an *investigation* into
> whether PR #58562 fixes the symbolication symptom JonasLaux reports in
> #50478, not a reproduction of that symptom. **I was not able to reproduce
> the original bug** (sourcemap symbol sets stuck at `LAST USED = -`) on the
> stack the reporter describes. What I *can* show is the happy path, an
> empirical demonstration that the PR's scheme allowlist isn't load-bearing
> for that happy path, and a hunt for the "intermittent chunk_id pairing"
> hypothesis I floated in
> [a PR reply](https://github.com/PostHog/posthog/pull/58562#issuecomment-4467355191)
> — which, after 1269 frames across 3 browser engines × 5 capture paths,
> I cannot substantiate. The walk-back lives in the
> [Hunt log](#hunt-log--did-the-intermittent-chunk_id-pairing-claim-hold-up) below.

Built in response to the maintainer's
[request for a repro](https://github.com/PostHog/posthog/pull/58562#issuecomment-4472565865).
The honest answer to "please share the repro if you can" turns out to be:
the bug doesn't reproduce in this stack — and the most invasive hunt I
could design for the intermittence hypothesis came up empty across
~212 captures (cat-ph's ~20 + my ~192).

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

This is also empirically verified at the cymbal layer: deserializing
`captured/runtime_frame_prod.json` as a `RawJSFrame` and calling `get_ref()`
under `master` (i.e., **without** the PR applied) returns
`OrChunkId::Both`. The test that proves this:

```rust
// add to rust/cymbal/src/langs/js.rs's `mod test` and run:
//   cargo test -p cymbal --lib langs::js::test::issue_50478_runtime_frame_takes_both_arm
#[test]
fn issue_50478_runtime_frame_takes_both_arm() {
    let raw_captured = r#"{
        "function": "fP",
        "filename": "http://127.0.0.1:3000/_next/static/chunks/e15e8421aa49ab1a.js",
        "chunk_id": "019e3157-418f-7f52-814b-ec4e18691efd",
        "lineno": 1, "colno": 199128,
        "platform": "web:javascript", "in_app": true
    }"#;
    let frame: super::RawJSFrame = serde_json::from_str(raw_captured).unwrap();
    match frame.get_ref().unwrap() {
        super::OrChunkId::Both { inner, id } => {
            assert_eq!(inner.as_str(), "http://127.0.0.1:3000/_next/static/chunks/e15e8421aa49ab1a.js");
            assert_eq!(id, "019e3157-418f-7f52-814b-ec4e18691efd");
        }
        _ => panic!("expected Both"),
    }
}
```

Runs green on master (`fix/cymbal-turbopack-source-urls`'s parent) with no
other changes.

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
Step 7 prints the runtime frame and grep-confirms the chunk_id is present in
both the built JS file and the mock-collector's upload payload — the same pair
of checks the [diagnostic question](#the-diagnostic-question-mechanically)
section below walks through manually against the committed pristine captures.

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

The commands below target the **pristine captures committed to the repo**
(`captured/runtime_frame_prod.json`, `captured/build/0003_*`). They produce the
canonical numbers cited just below. For a fresh local run, `./repro.sh` step 7
runs the equivalent automatically against the just-captured `captured/raw/`
files and prints whether the pairing matches.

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

## Pathology variant: what if `@posthog/nextjs-config` is not in the loop?

To rule out "the bug only emerges when the build skips chunk_id injection," I
re-ran the repro with a bare `next.config.js` — no `withPostHogConfig`, no
`runAfterProductionCompile` hook firing, no `_posthogChunkIds` preamble
injected into any built file. Steps (against a clean clone):

```bash
# replace nextjs-app/next.config.js with the bare two-line config:
cat > nextjs-app/next.config.js <<'EOF'
const nextConfig = { reactStrictMode: false, productionBrowserSourceMaps: true };
module.exports = nextConfig;
EOF
rm -rf nextjs-app/.next captured/raw
./repro.sh
```

Resulting top frame from `captured/runtime_events.json`:

```json
{
  "platform": "web:javascript",
  "filename": "http://127.0.0.1:3000/_next/static/chunks/e15e8421aa49ab1a.js",
  "function": "fP",
  "in_app": true,
  "lineno": 1,
  "colno": 198819
  // no `chunk_id` field at all
}
```

Two things to note:

1. `filename` is **still** plain `http://`, even though Turbopack built it and
   nothing on the PostHog side injected anything. `turbopack:///` does not
   appear at this layer in this scenario either.
2. `chunk_id` is absent (no injection happened to pair against). In cymbal,
   `RawJSFrame::get_ref()` would take the `OrChunkId::Inner(url)` arm and fall
   back to fetching the URL via `SourcemapProvider`. That path **never queries
   `symbol_sets` in Postgres**, so any pre-existing symbol_set record would
   stay at `LAST USED = -` — which is the exact symptom the reporter
   describes.

This is suggestive (not conclusive) of where the real bug lives: chunk_id
absent or unpaired on the runtime frame, not a `turbopack:///` URL slipping
through the scheme check.

## Hunt log — did the "intermittent chunk_id pairing" claim hold up?

In [the PR reply](https://github.com/PostHog/posthog/pull/58562#issuecomment-4467355191)
I wrote, with more confidence than I should have, that
*"SDK-side `_posthogChunkIds[new Error().stack]` pairing is intermittent
under Turbopack — some runs attach `chunkId` to every frame, some leave
them all `null`."* The maintainer reasonably asked for the repro of that
behavior. I designed a multi-axis hunt to substantiate it and **could not**.
Receipts:

| Axis | Variants exercised | Notes |
|---|---|---|
| Browser engine | chromium, webkit, firefox | Three different stack-trace string formats (`at <url>`, `@<url>`, `func@<url>`). The SDK's parser handles all three. |
| Capture path | `.captureException()` from React event handler, dynamically-imported chunk (`next/dynamic`), `window.onerror` via `ExceptionAutocapture`, `unhandledrejection` via `ExceptionAutocapture`, stress loop mixing sync / `setTimeout(0)` / `Promise.then` / `async`-`await` / `requestIdleCallback` | 5 distinct paths into the capture pipeline |
| Volume | 192 distinct `$exception` events captured by this hunt | + ~20 cat-ph reports having tried independently ≈ **~212 total captures** |
| Frames analyzed | **1,269** | Across multiple distinct chunk URLs |
| Frames with `chunk_id` absent or `null` | **0** | Zero misses across every axis |

The pairing turns out to be deterministic-by-design in this stack: the
`posthog-cli`-injected IIFE runs as the top-level of a `<script>`-loaded
chunk, so `new Error().stack` always contains only frames internal to that
chunk file. The bottom-most frame's `filename` (which the SDK's `hi()`
function takes as the map key) is always the chunk URL itself, and every
exception frame thrown from inside that chunk has the same `filename`.
There's no observed window for it to be intermittent.

What does this mean? **The claim in my PR reply was unsupported and I'm
walking it back here.** The hunt does not prove the bug doesn't exist for
JonasLaux — it proves that the *specific mechanism I proposed* (intermittent
SDK-side pairing under Turbopack) does not manifest in his reported stack
as I can reproduce it.

## Open follow-up questions

1. **What is different about JonasLaux's setup?** The piece he explicitly
   calls out is `fumadocs-mdx` (he mentions it as the reason he can't use
   Webpack). That's the one element of his stack I have not put into this
   repro. Plausible angles: a custom loader emitting frames with non-URL
   filenames; a `fumadocs-mdx:collections` URI ever appearing as a frame
   `filename` (which would, in fact, exercise PR #58562's allowlist, though
   the allowlist would have to extend further to cover it).
2. **Is the bug downstream of resolution?** The `LAST USED = -` symptom
   would also emerge if a symbol_set record is uploaded but cymbal queries
   it with a mismatched `team_id`, or if `bulk_finish_upload` races with
   `bulk_start_upload` such that the record exists but is marked failed,
   or if the .map blob is missing (S3 race / quota). None of these are
   things this repro is built to surface — they'd need a real PostHog
   instance.
3. **Where, structurally, *can* `LAST USED = -` emerge in this repro?**
   Two natural configurations, both via `OrChunkId::Inner(url)` →
   `SourcemapProvider::fetch` fallback that never queries `symbol_sets`:
   build without `@posthog/nextjs-config` (see [Pathology
   variant](#pathology-variant-what-if-posthognextjs-config-is-not-in-the-loop)),
   and `next dev` mode (where `runAfterProductionCompile` doesn't fire).
   Neither matches JonasLaux's reported setup, but they show how the
   symptom can emerge structurally.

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
