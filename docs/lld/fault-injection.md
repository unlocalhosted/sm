# sm fault: Zero-Backend Fault and Interleaving Injection

Low-level design, 2026-12-06, against `sm` 0.14.0 (`ec61778`).
Implements recommendation #4 of `docs/research/neon-review-2026-12-06.md` (`:119-126`).

Every claim about existing code cites a file and line.
Every claim not checked by running code here is marked **(unverified)**.
All sentences are plain and short. No existing files are modified.

---

## Core decisions (summary)

| Question | Decision | Rejected alternative |
| --- | --- | --- |
| Browser driver | **Playwright (Chromium)** only, optional peer dep | `jsdom` / `happy-dom` (no real layout, visibility, `page.route`, `visibilitychange`, video, or traces) |
| Network interception | **`context.route()`** in Node + tiny passive `addInitScript` probe | Service Worker / MSW (needs a file in `public/`, races on first load, breaks on self-signed HTTPS and cross-origin calls) |
| First runnable target | **One fault engine** serving any URL (CSR build, Storybook iframe, Playwright test, or Vite single-component mount) | Separate jsdom component runner and browser E2E runner |
| Backend requirement | **None.** Strict zero-egress interception; unmatched external calls abort or return stub | Proxying missed calls to staging or live prod |
| Fake response order | **Routes map → scrubbed HAR → OpenAPI / GraphQL schema → `oxc-parser` AST + TS shapes → miss policy** | Random fuzz JSON (breaks render) or requiring live DB seeding |
| Oracles with no spec | **Differential baseline delta + visible-text sentinels + 2-of-2 replay gate** | Single-run absolute DOM assertions (high false alarms and flake) |
| Where it runs | **CLI, CI PR job, explicit agent command / stop hook** | Post-edit `--claude` hook (0.5–1.3 s budget cannot boot Chromium) |
| Packaging | **Optional `peerDependencies`** loaded via dynamic `import()` | Bundling Playwright/Vite into core `sm` (adds zero bytes/ms to `sm check`) |

---

## 1. The user problem

Static checks in `sm` 0.14.0 catch local, intent-free contradictions well:
- `sm/stuck-wait` catches asymmetric wait flags (`CHANGELOG.md:8-13`).
- `sm/double-submit` catches unguarded creates and deletes (`CHANGELOG.md:14-19`).
- `sm/stale-closure` (`set`/`updater`) is 14 real of 16 read (`docs/spec.md:2726`).
- `sm/effect-race` catches missing cleanup on fetch effects (`docs/spec.md:2465-2471`).

Static checks hit a hard wall on everything else. In `bench/recall/*.fixes.json`, there are **97 raw** (`94` unique by `(repo, sha, file, fn)`) `state-bug` rows across six repos (`calcom` 10, `excalidraw` 10, `mattermost` 7, `outline` 35, `plane` 12, `supabase` 20; 3 rows overlap between `words` and `shape` samples):

- `order-race`: 16 unique (0 caught by `sm/not-ready`, `docs/spec.md:2766-2769`).
- `missing-reset`: 10 unique (0 caught by `sm/copied-once` on props, `docs/spec.md:2905-2909`).
- `other`: 25 unique (duplicate fetches, bad loading conditions, timer-cleared spinners, lost updates).
- `stuck-wait`: 13 unique (5 still missed in 0.14.0 per `CHANGELOG.md:12`, e.g. `mattermost da7127f` implicit Redux wait).
- `double-submit`: 13 unique (8 still missed in 0.14.0 per `CHANGELOG.md:18-19`, e.g. `calcom 3d89809`, `mattermost 74cbcb7`).
- `effect-race`: 2 unique (`supabase 1bd15e4` still missed, `docs/spec.md:2971`).
- `late-answer`: 3 unique (all 3 reported only as `advice`, `docs/spec.md:2949-2951`, `:2967`).
- Cross-file call resolution left **133 of 195** call questions unknown (`docs/spec.md:2605-2606`).

*(Note: committed `bench/recall/*.results.json` currently reflect `sm/stuck-wait` 2/13 and `sm/double-submit` 5/13 under `node bench/recall/report.mjs`, and `report.mjs` still labels its header `sm 0.13.1`, behind `CHANGELOG.md` 0.14.0's 8/13 claim. Bare git clones live on `vm-agent` (`bench/recall/README.md:82`), so 0.14.0 scores were not re-run locally.)*

Meanwhile, `sm`'s existing runtime stack (`src/trace.mjs`, `src/conform.mjs`) does not catch these bugs either:
- It is **passive**. Happy-path runs rarely fail requests, reverse two answers, or double-click mid-flight.
- `conform()` (`src/conform.mjs:108-161`) checks only declared transitions through `everystate` (`:145`) and ignores config-bound sidecar writes (`if (s && s.w === 1) continue;` at `src/conform.mjs:42`).

Standard runtime fault injection (Chaos / Playwright against staging) also fails most teams:
- It requires booting Postgres, Redis, auth providers, microservices, and seed scripts.
- Mutating double-submit tests corrupt shared staging data.
- CI runners lack production credentials and flake when the backend is slow.

**Goal:** run real UI code in a real browser, inject deterministic network and lifecycle faults, find state bugs with near-zero false alarms, and **never require the app's backend, database, auth service, or seeded data**.

**Users** (same three as `docs/lld/next-five.md:9-13`):
- **Team:** runs `sm fault run` in PR CI or nightly against mocked routes/HAR/Storybook without touching app source.
- **Agent:** runs `sm fault run` on changed files to confirm or dismiss `advice` findings before opening a PR.
- **Reviewer:** sees a finding on the PR line with a Playwright trace `.zip` and a one-line replay command.

---

## 2. Architecture and locked decisions

```text
  static signals (optional)           mock sources (no backend)
  ┌───────────────────────┐           ┌───────────────────────────────┐
  │ sm check (err+advice) │           │ 1. .state/fault/routes.json   │
  │ src/reach.mjs         │           │ 2. .state/fault/*.har         │
  │ src/facts.mjs unknowns│           │ 3. OpenAPI / GraphQL schema   │
  └──────────┬────────────┘           │ 4. AST + TS shapes (oxc)      │
             ▼                        │ 5. miss policy (abort / {})   │
     ┌───────────────┐                └──────────────┬────────────────┘
     │   plan.mjs    │ (targets + perturbations)     │
     └───────┬───────┘                               ▼
             │                        ┌───────────────────────────────┐
             │                        │          respond.mjs          │
             ▼                        │ (match, tRPC split, sentinels)│
  ┌─────────────────────┐             └──────────────┬────────────────┘
  │     driver.mjs      │◄───────────────────────────┘
  │  (Playwright pool)  │──── context.route() ──► controller.mjs (deferred gates)
  └──────────┬──────────┘
             │ opens target URL (1 of 4 modes, all Chromium):
             │   A. CSR dev server / static dist (`--url`)
             │   B. Existing Playwright test (`@unlocalhosted/sm/playwright`)
             │   C. Storybook iframe (`--storybook`)
             │   D. Vite single-component mount (`sm fault mount <file>`)
             │
             │ passive addInitScript: probe.mjs (+ optional trace.mjs __smSet)
             ▼
  ┌─────────────────────┐      re-run candidate 1x     ┌────────────────────┐
  │     oracle.mjs      │ ───── in fresh context ────► │ Finding JSON +     │
  │ (baseline diff)     │       (2-of-2 flake gate)    │ text/github/sarif  │
  └─────────────────────┘                              │ + trace.zip/replay │
                                                       └────────────────────┘
```

### 2.1 Why Playwright Chromium, not jsdom / happy-dom

Decided: **Playwright Chromium only.**

- `jsdom` does not compute layout, `getBoundingClientRect()`, CSS `visibility`, `pointer-events: none`, or portal hit-testing. A double-click through a modal backdrop (`pointer-events: none`) looks clickable in `jsdom`.
- `jsdom` cannot run `context.route()` across `fetch`, `XHR`, `sendBeacon`, and Web Workers. Replacing request functions by hand breaks whenever a component hides HTTP inside Axios, TanStack Query, Apollo, Redux thunks, or MobX stores.
- `jsdom` lacks real History/BFcache transitions, real `document.visibilityState` focus changes, and Playwright trace/video artifacts.
- Mounting a monorepo React component inside RTL/jsdom fails on missing CSS modules, bundler aliases, image imports, and Next/Vite transforms. Real Vite/Storybook inside Chromium uses the app's own module pipeline.

### 2.2 Why `context.route()`, not Service Worker or MSW

Decided: **Playwright `context.route()` in Node**, paired with a ~90-line passive `addInitScript` (`probe.mjs`).

- MSW's browser worker requires copying `mockServiceWorker.js` into the app's `public/` directory. That violates `sm`'s no-source-edit contract (`README.md:20`).
- Service workers race on the very first mount request before activation completes. They fail on non-localhost HTTP, self-signed HTTPS certificates, and cross-origin APIs without extra headers.
- `context.route()` runs outside the page in Node. It holds Request #1's Promise in memory until Request #2 resolves and the browser paints two frames. No race inside the page can break it.
- Using **`context.route()`** instead of `page.route()` also intercepts requests from Web Workers and popup tabs opened during a test **(unverified for SharedWorker on all Chromium versions)**.
- `probe.mjs` never intercepts network traffic. It only observes in-flight requests/timers, DOM mutations, `console` warnings, `unhandledrejection`, `window.__smRuns` (`src/trace.mjs:41`), and component-mount prop stubs.

### 2.3 Target modes (one engine, clear priority)

Users adopt the highest-fidelity mode their repo supports today:

1. **Playwright E2E fixture (`@unlocalhosted/sm/playwright`)** — best when the repo already has Playwright tests. Replays real user flows against HAR/schema mocks with zero backend.
2. **Full-page URL (`sm fault run --url http://localhost:4173`)** — serves a frontend static build or CSR dev server (`--serve "npx vite preview --port 4173"`). No backend process runs.
3. **Storybook (`sm fault run --storybook <dir-or-url>`)** — best for component-level testing on large apps. Stories already wire Redux, MobX, TanStack Query, router, theme, i18n, and realistic props, with zero SSR, zero auth, and zero DB.
4. **Auto Vite component mount (`sm fault mount <file>`)** — fallback when a file has no story and the full app requires SSR/DB. Used heavily to reproduce historical `bench/recall` commits.

All four open a page in Chromium and hand the `BrowserContext` to the exact same `controller.mjs`, `respond.mjs`, and `oracle.mjs`.

### 2.4 Reusing `trace.mjs`, `reach.mjs`, and `conform.mjs`

- **`src/reach.mjs`** is reused directly to locate candidate triggers (`Trigger`), render guards (`Need`, `:33-49`), component action maps (`vocabulary`, `:267-287`), and component root tags (`rootOf`, `:290-300`).
- **`src/trace.mjs`** (`instrument()`, `:63-103`) is reused as an optional Vite transform hook. Because it injects `__smStep` and `__smSet` on line 1 (`:101`), line numbers stay intact. Writing to `globalThis.__smRuns` (`:41`) lets `oracle.mjs` read internal waiting flags even when the UI uses a custom icon spinner with no `aria-busy`.
- **`src/conform.mjs`** (`conform()`, `:108-161`) is NOT required for bug finding. When a repo has human-edited `.state/machines/*.json` or `systems/*.json`, `--conform` dumps `globalThis.__smRuns` to `.state/fault/runs.jsonl` and invokes `conform()` after fault runs.

---

## 3. Modules, files, and data shapes

### 3.1 Source file layout

All new code lives under `src/fault/` as plain ESM `.mjs` with `// @ts-check`, matching `src/` conventions. `package.json:23` already ships all of `src/`.

| File | Responsibility | Phase |
| --- | --- | --- |
| `src/fault/index.mjs` | CLI dispatcher for `sm fault <subcommand>` | 1 |
| `src/fault/controller.mjs` | `context.route()` deferred-promise gate and 7 perturbation schedulers | 1 (4), 2 (3) |
| `src/fault/respond.mjs` | 5-tier mock responder, HAR matcher, sentinel tagger, CORS preflight, tRPC batch split | 1 (HAR+map), 2 (schema+tRPC), 3 (shapes) |
| `src/fault/scrub.mjs` | HAR 1.2 PII/secret/asset scrubber and secret-leak validator | 1 |
| `src/fault/probe.mjs` | Browser `addInitScript` source string (passive observer + prop-stub bridge) | 1 |
| `src/fault/oracle.mjs` | `waitUntilSettled()`, DOM snapshotting, baseline diff, oracle rules | 1 |
| `src/fault/driver.mjs` | Playwright browser/context pool, action execution, 2-of-2 flake gate, replay writer | 1 |
| `src/fault/report.mjs` | Converts runtime detections into `Finding` JSON, merges/promotes static findings | 1 |
| `src/fault/plan.mjs` | Builds `FaultPlan` from `sm check` findings, `reach.mjs`, `--changed-since`, Storybook `index.json` | 2 |
| `src/fault/stamp.mjs` | Lightweight Vite plugin adding `data-sm-loc="file:line:col"` and calling `trace.mjs` `instrument()` | 2 |
| `src/fault/playwright.mjs` | Exported Playwright test fixture (`@unlocalhosted/sm/playwright`) | 2 |
| `src/fault/schema-gen.mjs` | Seeded JSON generator for OpenAPI 3 JSON and GraphQL introspection JSON | 2 |
| `src/fault/shapes.mjs` | Static response-shape inference using `oxc-parser` AST + TS types + `reach.mjs` `needs` | 3 |
| `src/fault/mount.mjs` | In-process Vite server + auto-provider shell + prop callback proxy for `sm fault mount` | 3 (minimal helper in 1) |
| `src/fault/ssr-preload.mjs` | Optional Node `--import` loader stubbing `globalThis.fetch` for SSR apps | 3 |

Minimal edits to existing files (when implementing):
- `src/bin.mjs` (`:15-17`, command dispatch): add `'fault'` to `COMMANDS`, add fault flags, lazy-`import('./fault/index.mjs')`.
- `src/config.mjs` (`:45-59`): parse optional `fault` block in `.state/config.json` (throws `UsageError('bad-config', ...)` on invalid keys).
- `package.json`: add `exports` (`.` and `./playwright`) and optional `peerDependencies` (`playwright`, `vite`, `yaml`, `typescript`) with `peerDependenciesMeta.*.optional = true`.

### 3.2 Workspace artifacts under `.state/fault/`

```text
.state/
  config.json                 # adds optional "fault" section
  baseline.json               # existing; suppresses accepted runtime keys too
  fault/
    routes.json               # committed: hand-pinned route overrides (optional)
    app.har                   # committed (scrubbed): recorded HTTP responses (optional)
    storage.json              # committed (scrubbed): dummy localStorage/cookie auth flags
    shapes.json               # committed/generated: static-inferred or tRPC-exported response shapes
    runs/                     # gitignored: heavy outputs
      <run-id>/
        summary.json          # full machine-readable run summary
        finding-1.replay.json # deterministic replay bundle (seed, schedule, steps, mocks ref)
        finding-1.trace.zip   # Playwright trace (saved only for confirmed failures)
        finding-1.webm        # optional video (--video)
        runs.jsonl            # trace.mjs steps (when --conform or trace enabled)
```

`sm fault` writes `.state/fault/runs/` into `.state/.gitignore` (or prints the line to add). HARs and `routes.json` stay small and reviewable.

### 3.3 Core data shapes

```js
/**
 * Stored in `.state/config.json` under `"fault"`.
 * @typedef {{
 *   serve?: string,                       // shell command starting static/CSR frontend only
 *   url?: string,                         // base URL, e.g. "http://localhost:4173"
 *   readyPath?: string,                   // path polled for HTTP 200 before run (default "/")
 *   storybook?: string,                   // URL or built storybook-static dir
 *   har?: string[],                       // repo-relative HAR 1.2 files
 *   routes?: string,                      // repo-relative JSON override file
 *   storage?: string,                     // repo-relative scrubbed storage state JSON
 *   openapi?: string,                     // repo-relative OpenAPI 3 JSON (or YAML with yaml peer)
 *   graphql?: string,                     // repo-relative GraphQL introspection JSON
 *   shapes?: string,                      // repo-relative generated shapes JSON
 *   apiPatterns?: string[],               // picomatch URL globs counted as API traffic
 *   ignoreUrls?: string[],                // telemetry/font/heartbeat globs returning 204
 *   readOnlyPosts?: string[],             // POST path/operation globs that do not mutate
 *   onUnmatched?: 'abort' | 'empty' | 'synth', // default: 'abort' with HAR, 'synth' with shapes
 *   retriesToFail?: number,               // how many attempts fail-once fails (default: 4)
 *   budgetSeconds?: number,               // wall-clock cap (default: 90)
 *   workers?: number                      // parallel browser contexts (default: 4)
 * }} FaultConfig
 */

/**
 * Output of `sm fault plan`. One target + one perturbation = one probe.
 * @typedef {{
 *   id: string,
 *   mode: 'url' | 'storybook' | 'mount' | 'playwright',
 *   url: string,                          // or storyId / file path for mount
 *   file: string | null,                  // primary source file
 *   component: string | null,
 *   staticKey: string | null,             // sm check finding key if steered
 *   staticRule: string | null,
 *   staticLevel: 'error' | 'advice' | null,
 *   trigger: {
 *     selector: string | null,            // e.g. '[data-sm-loc="src/Form.tsx:42:6"]'
 *     fallbackText: string | null,
 *     role: string | null,
 *     event: 'click' | 'submit' | 'fill' | 'change' | 'mount',
 *     prepSteps: { selector: string, event: string, value?: string }[],
 *     needs: { test: string, when: boolean, reads: string[] }[]
 *   } | null,
 *   perturbation: Perturbation
 * }} Probe
 */

/**
 * @typedef {{
 *   kind: 'fail-once' | 'slow' | 'reverse-order' | 'double-trigger'
 *       | 'unmount-mid-request' | 'tab-switch' | 'nav-away-and-back',
 *   endpointKey?: string,                 // e.g. "POST /api/event-types/:id" or "GQL DeleteEvent"
 *   status?: number,                      // 500 for HTTP failure
 *   transport?: 'http' | 'abort',         // 'abort' calls route.abort('failed') for bare fetch
 *   failCount?: number,                   // consecutive attempts to fail (covers query retries)
 *   delayMs?: number,                     // slow hold window (default 1200)
 *   secondDelayMs?: number,               // double-trigger gap (default 50)
 *   postResponseClick?: boolean,          // click right after #1 answers (modal-close race)
 *   secondInput?: string,                 // query #2 text for reverse-order search
 *   navTo?: string,                       // route for nav-away-and-back
 *   fastForwardMs?: number                // page.clock jump after unmount (default 10000)
 * }} Perturbation
 */

/**
 * Normalized intercepted request record.
 * @typedef {{
 *   seq: number,
 *   tStart: number,
 *   tEnd: number | null,
 *   method: string,
 *   url: string,
 *   endpointKey: string,                  // "METHOD /norm/path" | "GQL op" | "TRPC proc"
 *   isMutation: boolean,
 *   bodyHash: string,                     // canonical SHA-256 prefix after stripping UUIDs/timestamps
 *   hasIdempotencyKey: boolean,
 *   idempotencyKey: string | null,
 *   mockTier: 'override' | 'har' | 'schema' | 'shape' | 'unmatched',
 *   status: number | 'aborted',
 *   sentinels: { path: string, token: string }[],
 *   initiatorLoc: string | null           // parsed from probe stack when available
 * }} RecordedRequest
 */

/**
 * DOM & state snapshot captured at: t0 (pre-action), tBusy (mid-flight), tSettle (post-settle).
 * @typedef {{
 *   t: number,
 *   busyElements: { id: string, loc: string | null, tag: string, reason: 'aria-busy' | 'disabled' | 'spinner' | 'progressbar', text: string }[],
 *   disabledControls: { id: string, loc: string | null, tag: string, text: string }[],
 *   inputValues: Record<string, string>,
 *   visibleText: string,
 *   rootTextLen: number,
 *   hasAlert: boolean,
 *   alertTexts: string[],
 *   smFlags: Record<string, unknown>,     // latest __smSet values if trace.mjs active
 *   activeTimers: number,
 *   consoleErrors: string[],
 *   reactWarnings: string[],
 *   pageErrors: string[],
 *   unhandledRejections: string[]
 * }} DomSnapshot
 */

/**
 * Extends src/findings.mjs:6-8 Finding and src/format.mjs:7-9 optional evidence.
 * Every existing formatter (textOf, github, sarif) accepts this unchanged.
 * @typedef {{
 *   rule: string,
 *   level: 'error' | 'advice',
 *   file: string,
 *   line: number,
 *   column: number,
 *   endLine: number,
 *   endColumn: number,
 *   machine: string | null,
 *   key: string,
 *   message: string,
 *   fix: string,
 *   evidence?: { file: string, line: number, text: string }[],
 *   runtime: {
 *     confirmed: boolean,                 // true when reproduced 2/2 times
 *     promotedFrom?: 'advice',            // set when static advice upgraded to error
 *     perturbation: Perturbation['kind'],
 *     endpoint: string | null,
 *     reproCount: string,                 // e.g. "2/2"
 *     mockTier: RecordedRequest['mockTier'],
 *     trace: string | null,               // repo-relative path to trace.zip
 *     video: string | null,
 *     replay: string                      // e.g. "sm fault replay .state/fault/runs/.../finding-1.replay.json"
 *   }
 * }} FaultFinding
 */
```

**Backward compatibility with `sm check`:**
- `textOf` (`src/format.mjs:16-20`), `github` (`:56-69`), `sarif` (`:100-142`), and `baseline.json` (`src/check.mjs:186-205`) read only `rule`, `level`, `file`, `line`, `column`, `endLine`, `endColumn`, `key`, `message`, `fix`, and `evidence`.
- `textOf` gets one optional line when `f.runtime?.replay` is present: `  Replay: <cmd>`.
- SARIF maps `f.runtime.trace` into `properties.smRuntime` (valid in SARIF 2.1.0 `result.properties`, **(unverified against `test/fixtures/sarif-schema-2.1.0.json`)**).
- All stdout JSON goes through `render()` (`src/bin.mjs:41-43`, sorted keys, 2-space indent, trailing newline).

---

## 4. CLI, config, triggers, and output

### 4.1 Commands

```sh
sm fault record --url <env-url> --out .state/fault/app.har [--storage .state/fault/storage.json] [--script <pw-spec>]
sm fault init-mocks [files…] [--openapi <path>] [--graphql <path>] [--trpc <router.ts>] [--out .state/fault/shapes.json]
sm fault plan [files…] [--changed-since <ref>] [--url <u|auto>] [--storybook <u|dir>]
sm fault run [files…] [--changed-since <ref>] [--url <u>] [--serve <cmd>] [--storybook <u|dir>] \
             [--har <path>] [--routes <path>] [--openapi <path>] [--graphql <path>] [--shapes <path>] \
             [--only <kinds>] [--budget <sec>] [--max-probes <n>] [--workers <n>] [--seed <n>] \
             [--conform] [--video] [--no-baseline] [--advice] [--format json|text|github|sarif]
sm fault mount <file> [--export <Name>] [--props <json>] [--har <path>] [--only <kinds>] [--format …]
sm fault replay <finding.replay.json> [--headed] [--trace]
```

**Exit codes** (identical to `src/bin.mjs:680-818`):
- `0`: zero `error`-level findings (advice or flaky-suppressed items allowed).
- `1`: one or more `error`-level findings (after baseline filtering).
- `2`: `UsageError` (bad flag, missing `.state/config.json`, missing optional `playwright`/`vite` peer dep, unscrubbed secret detected in HAR, server failed to boot).
- `3`: internal crash.

### 4.2 Config in `.state/config.json`

```json
{
  "schema": 1,
  "include": ["src/**/*.{ts,tsx,js,jsx}"],
  "exclude": ["**/*.test.*", "**/*.stories.*"],
  "fault": {
    "serve": "npx vite preview --port 4173 --strictPort",
    "url": "http://localhost:4173",
    "har": [".state/fault/app.har"],
    "routes": ".state/fault/routes.json",
    "storage": ".state/fault/storage.json",
    "apiPatterns": ["**/api/**", "**/graphql", "**/trpc/**"],
    "ignoreUrls": ["**sentry.io/**", "**posthog.com/**", "**fonts.googleapis.com/**"],
    "readOnlyPosts": ["**/api/search"],
    "onUnmatched": "abort",
    "retriesToFail": 4,
    "budgetSeconds": 90,
    "workers": 4
  }
}
```

### 4.3 Playwright fixture API (`@unlocalhosted/sm/playwright`)

For repos that already have Playwright tests, teams wrap a spec file in three lines. No backend runs because `smFault` loads HAR/schema/shapes automatically:

```js
import { test as base } from '@playwright/test';
import { withSmFault } from '@unlocalhosted/sm/playwright';

export const test = withSmFault(base, {
  har: '.state/fault/app.har',
  perturbations: ['fail-once', 'double-trigger', 'reverse-order', 'slow'],
  onUnmatched: 'abort',
  reportFile: '.state/fault/runs/pw-findings.json',
});
```

Inside a Playwright run, the fixture first executes the test body once cleanly (baseline), captures the ordered list of user actions and intercepted requests, then replays the test body under each generated perturbation in a fresh `BrowserContext` using the same seed. Only test-level state-bug findings are written; normal test assertions that fail *because* we injected HTTP 500 (e.g. `expect(page.getByText('Saved')).toBeVisible()`) are suppressed — **only `oracle.mjs` judges the perturbed run**.

### 4.4 How runs are triggered

| Channel | Trigger | Scope | Expected wall time **(estimate, unverified)** |
| --- | --- | --- | --- |
| Local CLI | Developer runs `sm fault run --changed-since HEAD~1 --text` | Changed files / matching stories | 10–35 s |
| PR CI job | Separate GitHub Actions job (`continue-on-error: false` for promoted errors) using `--changed-since origin/$BASE --format github` + SARIF upload | Touched files only, capped at `--budget 90` | 30–110 s (incl. cached browser) |
| Nightly CI job | Scheduled workflow on `main` | Full route/story list, `--budget 600` | 5–10 min |
| Agent loop | **Explicit command or Claude Code `Stop` hook** when an agent finishes a task that touched async/React files or got static `advice` | Edited files only (`--max-probes 12`) | 10–25 s |

**Decision: do NOT run `sm fault` inside the post-edit `--claude` hook (`src/bin.mjs:173`).**
That hook runs after every file edit and must stay under ~0.5–1.3 s (`README.md:118-119`). Launching Chromium and running network settles cannot fit that budget. Instead, when `sm check --hook` emits a static `advice` finding with a high-value runtime check (`sm/late-answer`, `sm/copied-once`, `sm/timer-leak`), its output suggests: `Verify at runtime: sm fault run <file> --text`.

### 4.5 Example output

**JSON** (compatible with `sm check` envelope at `src/check.mjs:213`):

```json
{
  "baseline": ".state/baseline.json",
  "command": "fault run",
  "files": ["src/invoices/InvoicesSettings.tsx"],
  "findings": [
    {
      "column": 1,
      "endColumn": 1,
      "endLine": 48,
      "evidence": [
        { "file": "src/invoices/InvoicesSettings.tsx", "line": 48, "text": "GET /api/invoices?org=beta (seq 2) landed at 142 ms and rendered sentinel `smr2`" },
        { "file": "src/invoices/InvoicesSettings.tsx", "line": 48, "text": "GET /api/invoices?org=alpha (seq 1) landed at 218 ms and replaced `smr2` with `smr1`" }
      ],
      "file": "src/invoices/InvoicesSettings.tsx",
      "fix": "Pass an AbortController signal into the fetch or ignore answers whose request id is no longer latest.",
      "key": "sm/runtime-stale-view|src/invoices/InvoicesSettings.tsx|InvoicesSettings|GET:/api/invoices|1",
      "level": "error",
      "line": 48,
      "machine": null,
      "message": "Under `reverse-order`, the older answer for `GET /api/invoices` (seq 1) arrived after seq 2 and overwrote the visible text (reproduced 2/2).",
      "rule": "sm/runtime-stale-view",
      "runtime": {
        "confirmed": true,
        "endpoint": "GET /api/invoices",
        "mockTier": "har",
        "perturbation": "reverse-order",
        "replay": "sm fault replay .state/fault/runs/20261206-180412/finding-1.replay.json",
        "reproCount": "2/2",
        "trace": ".state/fault/runs/20261206-180412/finding-1.trace.zip",
        "video": null
      }
    }
  ],
  "flakySuppressed": 0,
  "probes": { "failed": 1, "passed": 7, "skipped": 1, "total": 9 },
  "schema": 1,
  "skipped": [],
  "suppressed": 0,
  "summary": { "advice": 0, "error": 1 },
  "unmatchedUrls": []
}
```

**`--format text`:**

```text
sm fault: 1 finding (9 probes, 0 flaky suppressed, 11.4 s):

src/invoices/InvoicesSettings.tsx:48  runtime-stale-view
  Under `reverse-order`, the older answer for `GET /api/invoices` (seq 1) arrived after seq 2 and overwrote the visible text (reproduced 2/2).
  Fix: Pass an AbortController signal into the fetch or ignore answers whose request id is no longer latest.
  Replay: sm fault replay .state/fault/runs/20261206-180412/finding-1.replay.json
```

---

## 5. Perturbations

Every perturbation runs in a **fresh `BrowserContext`** isolated from every other probe (fresh cache, storage, cookies, timers, and `AbortController`s). Each probe starts by executing the prefix `prepSteps` normally, then activates one rule in `controller.mjs`.

| # | Kind | Exact schedule in `controller.mjs` | Primary bugs caught | Phase |
| --- | --- | --- | --- | --- |
| 1 | `fail-once` | For target `endpointKey`, fails the next `failCount` (default `4`, covering TanStack Query default 3 retries) attempts. Runs **HTTP 500** (`{ "error": "sm_fault_injected", "message": "Injected 500" }`, `content-type: application/json`; GraphQL envelope `{ "errors": [{ "message": "Injected error" }] }`; tRPC error envelope). Runs a second variant with **`route.abort('failed')`** when the target uses bare `fetch` (`fetch` only rejects on network failure, not HTTP 500). After `failCount` (or a retry click), allows `200 OK` again so recovery can be checked. | `stuck-wait`, blank screen (`mattermost da7127f`), uncaught crash, missing rollback (`mattermost 20f0ed9`) | 1 |
| 2 | `slow` | Holds the first matching request for `delayMs` (default `1200 ms`, `2500 ms` for refresh/polling actions), captures `tBusy` mid-flight, then releases the normal mock response. For `copied-once` checks, compares a **cold slow load** (1200 ms) against a **warm cached mount** (visited once, navigated away and back, response 0 ms). | `copied-once` (`calcom 52959fe`), premature spinner clear (`supabase 15fcb7d`), pre-load crashes | 1 |
| 3 | `reverse-order` | Requires two overlapping calls to the same `endpointKey` (created by typing query A then query B with `50 ms` gap, switching tabs/filters/select options, or changing component props in `mount` mode). Holds call `#1` with sentinel `smr1`. Lets call `#2` resolve immediately with sentinel `smr2`. Waits 2 `requestAnimationFrame`s and samples DOM (`tMid`). Releases call `#1`. Waits for settle (`tSettle`). Also runs **early-idle sub-check**: releases `#1` while `#2` is still held and checks whether busy dropped to false. | `effect-race` (`supabase 1bd15e4`, `outline af22ed4`), `late-answer` (`outline 6a6987e`, `75a868e`, `plane 060fe8e`) | 1 |
| 4 | `double-trigger` | Fires trigger event #1. When the first mutating request hits `context.route()`, holds it. Waits `50 ms`. If the trigger control is still visible and enabled, fires the exact same event #2 (via `locator.click({ force: false, timeout: 300 })` — respects real `disabled` and `pointer-events: none`!). Also clicks one enabled **sibling submit/action button** inside the same `<form>` or auth group if present (`calcom 3d89809`). Variant **`postResponseClick`**: fulfills #1 immediately, waits `30 ms` while modal/dialog closes, attempts click #2 before unmount (`mattermost 74cbcb7`). Releases held requests after `400 ms`. | `double-submit` (`plane 5e2d93d`, `supabase dfc8793`, `calcom 3d89809`, `calcom 7151c65`, `mattermost 74cbcb7`) | 1 |
| 5 | `unmount-mid-request` | Holds the target in-flight request. Unmounts the target: in `mount` mode calls `window.__smUnmount()`; in page/Storybook mode presses `Escape` / clicks Close on open `[role="dialog"]`, or navigates to `about:blank` / another route. Fulfills request (and in a second pass rejects with 500). Fast-forwards timers by `10_000 ms` via Playwright `page.clock` (when installed for this probe). Checks whether the same `endpointKey` fires again or triggers errors. | `timer-leak` (`supabase 8bebf82`), post-unmount crashes/rejections, ghost state updates | 2 |
| 6 | `tab-switch` | While a request is held (and in a second pass right after initial load), toggles tab visibility `hidden` → `visible` (patching `document.visibilityState` / `document.hidden` inside `probe.mjs` and dispatching `visibilitychange`, `blur`, and `focus`). In a 401 sub-pass (`--auth-expiry`), responds `401` to the focus-triggered revalidation GET and checks whether previous user sentinel stays rendered (`plane a2a62e2`). | Focus-revalidation races, stuck flags across hidden tabs, stale session after 401 | 2 |
| 7 | `nav-away-and-back` | Loads route/item A (sentinel `smrA`), navigates to route/item B (sentinel `smrB`, either via link click, query param change, or `history.pushState` + `popstate`), optionally holds A's slow GET across the transition, then calls `page.goBack()`. Compares rendered text and `<input>`/`<select>` values against expected route A vs B sentinels. | `missing-reset` (`supabase 0f2f3e4`, `supabase b328ca6`), cross-route late answers | 2 |

**Single-click duplicate bonus check:** even during the **clean baseline** run (zero perturbation), `oracle.mjs` records whether a *single* user click fires two identical un-keyed mutating requests within `200 ms` (catches `supabase f6cf848` `AIPolicyEditorPanel`!).

---

## 6. Settle algorithm and oracle rules

Near-zero false alarms come from three mechanisms working together:
1. **Differential baseline comparison.** Every probe runs against the same target's clean baseline snapshot. Pre-existing disabled buttons, console errors, warnings, or empty screens are ignored.
2. **Baseline-visible sentinel tagging.** `reverse-order`, `slow`, and `nav-away-and-back` never guess which JSON field maps to the UI. They mutate only string fields proven visible in the clean baseline DOM.
3. **2-of-2 deterministic replay gate.** Any candidate finding triggers one immediate re-run in a brand-new `BrowserContext` with the same seed and schedule. If it does not fire on both runs, it is dropped from `findings` and counted in `flakySuppressed`.

### 6.1 Settle algorithm (`waitUntilSettled`)

Checking the DOM too early creates almost all runtime false alarms. `waitUntilSettled(page, controller, opts)` waits until **all** hold:

1. Zero unheld intercepted API requests in flight (excluding persistent streams: `text/event-stream`, WebSockets, and URLs classified as periodic heartbeats in baseline).
2. No new retry request to the failed `endpointKey` starts during a `350 ms` retry-watch window (if the app runs exponential backoff retries like TanStack Query's 1 s / 2 s delay, `controller.mjs` fails them immediately or waits up to `maxRetryWaitMs = 3500 ms` until retries stop).
3. Two `requestAnimationFrame` ticks complete inside the page.
4. `probe.mjs`'s `MutationObserver` sees **no mutations** to `disabled`, `aria-busy`, `[role="progressbar"]`, or spinner nodes for `quietMs = 250 ms`.
5. Hard ceiling `maxWaitMs = 4500 ms`. If a periodic animation or infinite retry stops it settling, the probe finishes as `unsettled` (diagnostic note, not an automatic `stuck-wait` unless the target trigger stayed busy past `2500 ms` with 0 active requests).

### 6.2 Busy indicator detector (`probe.mjs`)

An element counts as **busy** if it is visible (`offsetWidth > 0 && offsetHeight > 0 && visibility !== 'hidden' && opacity !== '0'`) and matches any of:
- `aria-busy="true"` on the element or an ancestor inside component `root`.
- `role="progressbar"` or `<progress>` or `role="status"` containing loading text (`/^(loading|saving|deleting|submitting|uploading|fetching|processing|please wait)\b/i`).
- Known spinner classes/attributes: `[data-loading="true"]`, `[data-state="loading"]`, `.animate-spin`, `.spinner`, `svg[class*="spin"]` (only when **added** during the action vs baseline!).
- Trigger control (`button`, `input[type="submit"]`, `[role="button"]`, `fieldset`) transitions from `disabled === false` at `t0` to `disabled === true` (or `aria-disabled="true"`) at `tBusy`, with unchanged form input values.
- Internal state flag (`__smSet` from `src/trace.mjs`) matches `BUSY` names (`loading`, `saving`, `submitting`, `pending`, `fetching`, `deleting`, `uploading`, `busy`, `running`, `inFlight`, `working`) and transitioned `false → true` during the action and never back to `false`.

**Critical suppression:** a CSS spinner or disabled button that was *already* present at `t0` (before the trigger) never triggers `stuck-busy`.

### 6.3 Mutation classifier (`respond.mjs`)

A request has `isMutation = true` if and only if:
- HTTP method is `POST`, `PATCH`, `PUT`, or `DELETE`, **AND**
- It is **not** a GraphQL `query` or `subscription` over `POST` (parsed from body `query` string starting with `query` or shorthand `{` — only `mutation` counts), **AND**
- It is **not** a tRPC `GET` query or procedure listed in `readOnlyPosts`, **AND**
- Its URL does not match `ignoreUrls` or `readOnlyPosts`.

`canonicalBodyHash` parses JSON bodies, sorts object keys, replaces UUID v4/v7 strings (`/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi`) with `<UUID>` and 13-digit epoch timestamps with `<TS>`, and hashes the result. That way two clicks carrying `clientRequestId: crypto.randomUUID()` still match — **unless** the request carries a distinct `Idempotency-Key`, `X-Idempotency-Key`, or `IdempotencyKey` HTTP header (in which case the backend deduplicates it, so it is suppressed!).

### 6.4 Baseline-visible sentinel tagging (`respond.mjs`)

How `sm fault` checks stale views with zero human spec:
1. During the clean baseline run, `oracle.mjs` captures `baseline.visibleText` and `baseline.inputValues`.
2. For each JSON response body of a GET / GraphQL query / tRPC query, walk all leaf string values of length `3..120` that are **not**:
   - UUIDs, ISO-8601 dates, URLs, emails, hex colors, numeric strings, file paths, CSS tokens, or keys matching `/^(id|.*Id|key|type|__typename|status|role|kind|code|slug|token|cursor|url|href|src|icon|color|locale|currency|timezone)$/i`.
3. Keep only JSON paths whose exact string value appears verbatim in `baseline.visibleText` or `baseline.inputValues`.
4. Before perturbing, run a quick **sentinel sanity check** (inside the second baseline call when needed): append `" smr1"` to up to 3 kept paths. If that causes any new `pageerror`, `console.error`, or Zod/schema parse failure, blacklist that path and skip it.
5. In `reverse-order`, tag request `#1` with `" smr1"` and request `#2` with `" smr2"` (or reuse distinct real text from two HAR entries when available).

Because both `#1` and `#2` are checked against **witness order**:
- **Infinite scroll / pagination append** shows BOTH `smr1` AND `smr2` after settle → **NOT a bug**.
- **True overwrite** shows `smr2` at `tMid` (after `#2` answered), then after `#1` answers `smr2` **disappears** and `smr1` **appears** at `tSettle` → **mathematical proof of stale overwrite**.

### 6.5 Oracle rules table

Rules follow `sm`'s promotion policy (`docs/spec.md:2620`): no rule stays at `error` unless proven at **≥0.85 precision** across ≥10 real findings (see §11). Initial defaults before field measurement:

| Rule ID (unsteered) | Steered / promoted static rule | Default level | Exact firing condition (all required) | Anti-false-alarm exclusions |
| --- | --- | --- | --- | --- |
| `sm/runtime-stuck-busy` | `sm/stuck-wait` | `error` | Perturbation `fail-once` (or `tab-switch`). Element/flag was **not busy** at `t0`, became **busy** at `tBusy`, returned **not busy** in baseline `tSettle`, and stays **busy** ≥`2500 ms` after perturbed settle with 0 active API requests. | Control disabled due to modified invalid input; terminal `401/403` redirect to login; baseline itself stayed busy; retry timer actively pending inside `maxRetryWaitMs`. |
| `sm/runtime-duplicate-mutation` | `sm/double-submit` | `error` | Perturbation `double-trigger` (or single-click baseline). Two requests with `isMutation === true` and identical `(endpointKey, canonicalBodyHash)` occur while `#1` is in flight (or within `300 ms` of `#1` answering while modal is closing), vs 1 request in baseline (or 2 from 1 click). | Distinct `Idempotency-Key` header; GraphQL `query` over POST; URL in `readOnlyPosts`; button was disabled (click #2 rejected by Playwright without `force`). |
| `sm/runtime-stale-view` | `sm/effect-race` / `sm/late-answer` | `error` | Perturbation `reverse-order`. At `tMid` (after `#2` resolved, `#1` held), `smr2` is visible in DOM. At `tSettle` (after `#1` released), `smr2` is **absent** and `smr1` is **present**. | Both `smr1` and `smr2` visible (append/pagination); `smr2` never appeared at `tMid`; sentinel failed sanity check. |
| `sm/runtime-early-idle` | `sm/late-answer` (`:overlap`) | `advice` | Perturbation `reverse-order` (early-idle sub-pass). Both `#1` and `#2` are in flight and busy is on. `#1` resolves while `#2` is still held. Busy indicator drops to **off** within `300 ms` while `#2` remains unfulfilled (`outline 75a868e`). | App shows a non-blocking per-row indicator unrelated to `#2`; only promotes to `error` after precision check. |
| `sm/runtime-crash` | — | `error` | Any `pageerror` (`TypeError`, `ReferenceError`, etc.) in perturbed run absent from baseline, **and** not caught by a React ErrorBoundary rendering fallback UI. | React dev-mode re-dispatched ErrorBoundary errors (detected via `probe.mjs` + visible ErrorBoundary marker / `componentDidCatch` stack filter); network abort message thrown in test harness itself. |
| `sm/runtime-unhandled-rejection` | — | `advice` | New `unhandledrejection` absent from baseline under `fail-once` or `unmount-mid-request`. (Upgrades to context evidence on `stuck-busy`/`crash`.) | Ignored if standalone and UI renders clean `role="alert"` error toast (many apps skip `catch` on `mutateAsync` and rely on global handlers). |
| `sm/runtime-blank-on-fail` | `sm/stuck-wait` (store) | `advice` | Under `fail-once`, component `root` (or `<main>`) had ≥`20` non-whitespace chars in baseline `tSettle`, and drops to `0` chars with `hasAlert === false` and no visible image/canvas/button (`mattermost da7127f`). | Intentional unmount of a closed dialog after failed dismiss; routes redirecting to an error page that contains error copy. |
| `sm/runtime-unfilled-form` | `sm/copied-once` | `advice` | Under `slow` (`1200 ms`), `<input>`/`<textarea>`/`<select>` stays empty/default after GET settles, whereas in **warm-cache mount** (same mock response at 0 ms) that exact control held the GET's sentinel value (`calcom 52959fe`). | Controlled inputs with user-typed edits; password/OTP fields; empty sentinel in warm mount too. |
| `sm/runtime-leaked-work` | `sm/timer-leak` | `advice` | Under `unmount-mid-request` + `page.clock` `+10_000 ms`, the unmounted component's `endpointKey` fires **again** after unmount completed (`supabase 8bebf82`). | Global app-wide session/notification heartbeat already firing on `about:blank` or unrelated route in baseline. |
| `sm/runtime-stale-after-nav` | `sm/copied-once` | `advice` | Under `nav-away-and-back`, after navigating from item A (`smrA`) to item B (`smrB`) and settling, `smrA` remains inside a form input or active panel where `smrB` appeared in a fresh cold load of B (`supabase 0f2f3e4`, `b328ca6`). | Sidebar/breadcrumb lists intentionally showing both A and B. |
| `sm/runtime-react-warning` | — | `advice` | New `console.error` / `console.warn` matching React runtime warnings (`Warning: ...`, hydration mismatch, duplicate keys) absent from baseline. | Pre-existing baseline warnings; deprecation notices. Never promoted to `error`. |

**Stable key construction** (compatible with `src/findings.mjs:18`):
- When promoting/confirming a static finding: **keep the static finding's exact `key`**. `.state/baseline.json` suppression continues working seamlessly.
- When runtime-only: `${rule}|${file}|${scope}|${endpointKey}|${ordinal}` where `scope` is the component name (from `data-sm-loc` or story title or URL path) and `file` is resolved from `data-sm-loc` → stack/source-map → story file → `.state/config.json` (fallback `line: 1`).

---

## 7. Producing fakes and recordings with no backend

### 7.1 Five-tier responder cascade (`respond.mjs`)

For every intercepted request not matching static local asset rules (`.js`, `.mjs`, `.ts`, `.tsx`, `.css`, `.map`, `.svg`, `.png`, `.woff2`, `/@vite/`, `/@fs/`, `/_next/static/`, `/__vite_ping`):

1. **Local CORS preflight (`OPTIONS`):** immediately fulfill `204` echoing `Origin`, `Access-Control-Request-Headers`, `Access-Control-Request-Method`, and `Access-Control-Allow-Credentials: true`. Zero backend CORS errors.
2. **Ignored third-party URLs (`ignoreUrls` + built-in telemetry/font list):** fulfill `204` (or empty `text/css` for stylesheet URLs). Keeps runs fast, deterministic, and offline.
3. **Tier 1 — Explicit route map (`.state/fault/routes.json`):** ordered list of `{ method, match, graphqlOp?, trpcProc?, status, headers?, body }`. Lets a team pin `/api/auth/session` or a tricky response in 5 lines.
4. **Tier 2 — Scrubbed HAR 1.2 (`.state/fault/*.har`):**
   - Teams reuse existing browser DevTools HAR exports, Playwright `recordHar` outputs, or run `sm fault record --url <any-env>` once.
   - Matching precedence:
     1. Exact `(method, pathname, sortedQuery, graphqlOp, trpcProc, canonicalBodyHash)`.
     2. Normalized pathname (`/users/123` and `/users/550e8400-...` → `/users/:id`), ignoring volatile query params (`_t`, `timestamp`, `nonce`, `cacheBust`, `requestId`, `cursor`).
     3. Same `(method, graphqlOp)` or `(method, trpcProc)` regardless of variables.
     4. Same `(method, normalizedPathname)` ignoring query params (records a `fuzzyMatch: true` counter in `summary.json`).
   - Sequential variant support: if a HAR captured 2+ distinct responses for the same endpoint (e.g., two search queries `"ali"` and `"bob"`), round-robin across them cleanly on repeat calls.
5. **Tier 3 — API schemas (zero live environment ever needed):**
   - **OpenAPI 3.0 / 3.1** (`schema-gen.mjs`): reads JSON directly (YAML only when optional `yaml` peer dep is installed). Matches `(method, pathTemplate)`. Generates seeded deterministic JSON honoring `type`, `required`, `nullable`, `enum`, `const`, `format` (`uuid`, `email`, `uri`, `date`, `date-time`, `ipv4`), `oneOf`/`anyOf` (picks first non-null branch), `allOf` (merges), cycle-breaking max depth `4`, and **array length `2`** (so `.map()` lists and row actions actually render!).
   - **GraphQL introspection JSON** (`schema-gen.mjs`): parses the incoming POST body's `query` selection set using a small ~120-line recursive-descent GraphQL query parser (no `graphql` package needed!). Fulfills only the requested fields, honors aliases, inline/named fragments, `!` non-null types, `__typename`, enums, scalars, and array length `2`. Wraps in `{ data: ... }`.
   - **tRPC router types:** **not parsed live during `sm fault run`**, because full tRPC type inference requires `ts.createProgram` (`typescript` is not a dependency of `sm`, `package.json:35-40`). Instead, Phase 3 offers an opt-in offline generator `sm fault init-mocks --trpc <router.ts>` (uses optional `typescript` peer dep) that writes static JSON into `.state/fault/shapes.json`.
6. **Tier 4 — Static AST + TS response-shape inference (`shapes.mjs`, zero HAR, zero schema):**
   - Reuses `oxc-parser` (`src/parse.mjs`) and `src/resolve.mjs` already installed in `sm`.
   - Extracts three things from each target file (and up to 2 imported helper/type hops):
     - **Endpoint hints:** string/template literals in `fetch`, `axios.*`, `ky.*`, `got.*`, `api.*`, tRPC proxy paths (`trpc.a.b.useQuery()` → `a.b`), GraphQL op names (`query GetInvoices`).
     - **TypeScript type annotations** right in the AST (`useQuery<Invoice[]>`, `axios.get<User>`, `interface Invoice { id: string; amount: number; title: string; }`). `oxc-parser` parses full TS type AST nodes natively with zero new dependencies.
     - **Runtime read paths** when types are missing or inferred: destructuring (`const { data: { items } } = await ...`), member chains (`user?.profile?.name`), array methods (`.map`/`.filter`/`.length`/`.some`/`[0]` → array of 2 objects), string methods (`.trim`/`.toLowerCase`/`.slice` → string), numeric ops (`.toFixed` → `42`), JSX text children → `"sample_<field>"`, and **boolean guards from `reach.mjs`'s `needsOf()`** (`src/reach.mjs:33-49` — sets gating flags like `canDelete: true` so target buttons render!).
   - Writes `.state/fault/shapes.json` so humans and agents can inspect and tweak it.
   - **Honest limit:** `shapes.mjs` cannot infer server-computed URLs or deeply dynamic union tags. Unmatched requests fall through to Tier 5 and are listed in `summary.unmatchedUrls`.
7. **Tier 5 — Miss policy (`onUnmatched`):**
   - `'abort'` (default when `--har` or `--openapi` is given): returns HTTP `501` JSON `{ error: "sm_unmatched_route", method, url }` and records the URL in `unmatchedUrls`. **Never forwards to the live network.**
   - `'empty'`: returns HTTP `200 {}` (or `{ data: {} }` for GraphQL).
   - `'synth'` (default when using `--shapes` alone): returns `200 {}` for unknown routes and logs `unmatchedUrls`.

### 7.2 tRPC HTTP batch splitting (`respond.mjs`)

Apps like Cal.com batch multiple tRPC procedures into one HTTP request:
`GET /api/trpc/viewer.me,viewer.eventTypes.list?batch=1&input={"0":{},"1":{"limit":10}}`.

If `fail-once` returned HTTP 500 for the whole batch, `viewer.me` would fail and redirect to `/login` instead of testing `eventTypes.list`. `respond.mjs` handles batches cleanly:
1. Detects `batch=1` (comma-separated procedure names after `/trpc/`).
2. Splits the request into `N` virtual sub-requests (`TRPC viewer.me`, `TRPC viewer.eventTypes.list`), each with its own `input[i]`.
3. Resolves each sub-request through the 5-tier responder and `controller.mjs` independently.
4. Supports **failing one sub-procedure** with a tRPC v10/v11 error item `{ error: { json: { message: "sm fault injected", code: -32603, data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 } } } }` while fulfilling siblings normally **(tRPC v10/v11 wire format verified by convention; exact Cal.com superjson envelope unverified)**.
5. Reassembles the JSON array (returns HTTP `207` or `200` / `500` matching tRPC multi-status batch client expectations).

*(Note: `reverse-order` across two calls to the same batched procedure delays the whole batch carrying call #1 until the batch carrying call #2 settles.)*

### 7.3 HAR recording & mandatory secret scrubbing (`scrub.mjs`)

`sm fault record --url <any-env> --out .state/fault/app.har` opens a headed Chromium window (or runs `--script <spec>` headlessly), records HTTP traffic, and **always passes output through `scrub.mjs` before touching disk**:

- **Drops headers:** `authorization`, `cookie`, `set-cookie`, `x-api-key`, `x-csrf-token`, `x-xsrf-token`, `proxy-authorization`, and any header matching `/secret|token|key|session|auth/i`.
- **Drops non-API entries:** fonts, images, video, `.js`/`.css`/`.map`, analytics/telemetry domains, and responses >`512 KB` (truncated/dropped with a warning).
- **Scrubs JSON bodies & query strings:**
  - JWTs (`eyJ[A-Za-z0-9_-]+\.eyJ...`) → `"sm_scrubbed_jwt"`.
  - Known token prefixes (`ghp_`, `github_pat_`, `sk_live_`, `sk-`, `sbp_`, `AKIA`, `xox[baprs]-`) → `"sm_scrubbed_secret"`.
  - Email addresses → deterministic synthetic `"user-<n>@example.test"`.
  - Password / secret / refreshToken / accessToken JSON keys → `"sm_scrubbed"`.
  - Strips `clientIPAddress`, `serverIPAddress`, and local cookies.
- **Refusal check on load:** `sm fault run --har` scans for raw `Authorization: Bearer` or un-scrubbed JWT/token prefixes and warns (in CI `--strict-scrub`, exits `2`).
- **Auth elimination:** `storage.json` stores only non-secret synthetic flags (e.g. `sm_auth=1`), and the scrubbed session endpoint (`GET /api/auth/session`, `GET /api/me`, `GET /auth/v1/user`) is served `200 OK` from the HAR/routes map regardless of token expiry.

### 7.4 Storybook discovery and Vite single-component mount

**Storybook mode (`--storybook <url-or-dir>`):**
- Serves `<dir>` on an ephemeral loopback port (`127.0.0.1:0`) if given a static build, or connects to `<url>`.
- Reads `/index.json` (Storybook 7/8 `entries` map; falls back to `/stories.json` for Storybook 6 **(v6 schema unverified)**).
- Maps each story's `importPath` (e.g. `./src/Form.stories.tsx`) to its target component (`src/Form.tsx`) via filename stem and static import resolution (`src/resolve.mjs`).
- Opens `iframe.html?id=<entry.id>&viewMode=story&globals=`. No Storybook manager chrome overhead.

**Auto Vite component mount (`sm fault mount <file>`):**
- Creates a scratch dir under `os.tmpdir()/sm-fault-<hash>/` (never edits the repo).
- Starts Vite in-process (`vite.createServer`, dynamic import) using the repo's `tsconfig.json` `paths` alias map (via `src/resolve.mjs`), CSS stub fallback for unknown preprocessors, `stamp.mjs` plugin, and mock aliases for `next/router`, `next/navigation`, `next/image`, and `next/link`.
- Generates a tiny `entry.tsx` that:
  1. Detects installed providers in `package.json` and wraps `<Target {...props} />` with:
     - `ErrorBoundary` (logs caught errors to `window.__smProbe.caughtErrors` so `oracle.mjs` distinguishes caught vs uncaught crashes),
     - `QueryClientProvider` (with `defaultOptions: { queries: { retry: 0 }, mutations: { retry: 0 } }` unless `--keep-retries`),
     - `MemoryRouter` (when `react-router-dom` is installed).
  2. Builds a `Proxy` for omitted props (merged under user `--props`):
     - Props matching `/^(on[A-Z]|fetch|load|save|create|delete|update|submit|search)/` return an async stub routed through `window.__smStubCall(propName, args)` → Playwright `page.exposeBinding()` → **same `controller.mjs` deferred gates**! This tests pure components whose requester arrives via props with zero HTTP call.
     - Data props read default shapes from `shapes.mjs` (`oxc-parser` reading the component's prop TS interface / destructuring).
  3. Exposes `window.__smSetProps(patch)` (drives `effect-race` prop changes in `reverse-order`!) and `window.__smUnmount()` (drives `unmount-mid-request`!).

---

## 8. Static-finding steering (`plan.mjs`)

`sm fault` can run **unsteered** (discovering interactive triggers on a page) or **steered** by `sm`'s static analysis. Steered runs run first within `--budget`.

### 8.1 Inputs read from `sm`

1. **`sm check` findings** (`src/check.mjs`), including **`advice`** (`--advice` internally): picks up `sm/stuck-wait`, `sm/double-submit`, `sm/late-answer`, `sm/effect-race`, `sm/copied-once`, `sm/timer-leak`, and `sm/stale-closure`.
2. **Unknown call questions** (`src/facts.mjs`, the 133/195 unknown callees like Apollo `useMutation` or field services at `docs/spec.md:2605-2607`): any handler with a busy flag or create/delete button awaiting an unknown callee becomes a priority `fail-once` / `double-trigger` candidate.
3. **`src/reach.mjs` (`:307-348`):** gives exact trigger JSX locations (`element: { file, line, column }`), DOM event (`attribute`), render preconditions (`needs`, `:33-49`), helper actions to satisfy those preconditions (`vocabulary`, `:267-287`), awaited call expression (`wait`), and component root (`root`, `:290-300`).
4. **Element location chain** (strongest first):
   - `[data-sm-loc="file:line:col"]` injected by optional `stamp.mjs` Vite plugin (reuses the stamp idea from `docs/spec.md:2368, 2414`, with zero source edits on disk).
   - Static JSX text literal / `aria-label` / `data-testid` extracted from the opening element at `element.{line,column}`.
   - Role fallback (`getByRole('button', { name })`, `form button[type="submit"]`).
   - If not visible yet, inspect `trigger.needs` (`reads: ['open']`), find an action in `reach.vocabulary` that writes `'open'`, click it as a `prepStep` (max depth 2).

### 8.2 Static signal → perturbation mapping

| Static signal | Level before | Perturbation(s) scheduled | Confirming oracle | Level after confirmation |
| --- | --- | --- | --- | --- |
| `sm/stuck-wait` | `error` / `advice` | `fail-once` (HTTP 500 + network abort) | `stuck-busy` or `__smSet` flag stuck | `error` (`confirmed: true`) |
| `sm/double-submit` | `error` | `double-trigger` (in-flight + `postResponseClick`) | `duplicate-mutation` | `error` (`confirmed: true`) |
| `sm/late-answer` (`:overlap`) | `advice` | `reverse-order` (overwrite + early-idle) | `stale-view` / `early-idle` | **`error` (promoted!)** / `advice` |
| `sm/late-answer` (cancel) | `error` | Hold request + click cancel trigger from `reach.mjs` + release | `__smSet` reverts or DOM reverts | `error` (`confirmed: true`) |
| `sm/effect-race` | `error` / `advice` | `reverse-order` (change dep via control, query param, or `__smSetProps`) | `stale-view` | **`error` (promoted!)** |
| `sm/copied-once` | `advice` | `slow` (`1200 ms`) vs warm-cache mount | `unfilled-form` | **`error` (promoted!)** |
| `sm/timer-leak` | `advice` | `unmount-mid-request` + `page.clock` `+10_000 ms` | `leaked-work` | **`error` (promoted!)** |
| Unknown callee + busy flag (`facts.mjs`) | *(silent)* | `fail-once` (HTTP 500 + abort) | `stuck-busy` | `error` (`sm/runtime-stuck-busy`) |
| `sm/stale-closure` (`read`/`set`) | `advice`/`error` | Hold await + fire sibling action from `vocabulary` + release | `crash` / `stale-view` / `duplicate-mutation` | `error` if oracle fires |

### 8.3 Verdict merge rules

- **Static `advice` + confirmed 2/2:** promoted to `level: "error"`, preserves static `key`, sets `runtime.promotedFrom = "advice"`.
- **Static `error` + confirmed 2/2:** stays `level: "error"`, attaches `runtime.trace` and `runtime.replay`.
- **Static `error` + NOT reproduced:** **stays `level: "error"`** (never suppressed! A runtime miss may simply miss an error branch or mock condition). Annotated `runtime: { confirmed: false, exercised: true }` in `summary.json`.
- **No static finding + confirmed 2/2:** emitted as `sm/runtime-*` with its own key.

### 8.4 Unsteered sweep (catches bugs with zero static signal)

For any PR-changed file/route/story with no static findings (e.g., `order-race`, `missing-reset`, `mattermost da7127f`, `plane b494044`), `plan.mjs` appends a bounded sweep per page/story (priority ordered until `--max-probes` or `--budget`):
1. `fail-once` (HTTP 500) on each unique mount GET (up to 4).
2. `double-trigger` on each visible primary/submit/delete button (up to 4).
3. `fail-once` on each triggered mutation (up to 4).
4. `reverse-order` on each search/filter `<input>` or `[role="tab"]` pair (up to 2).
5. `slow` (`1200 ms`) on mount GETs if the page contains `<form>`/`<input>`.
6. `unmount-mid-request`, `tab-switch`, `nav-away-and-back` (1 each).

### 8.5 Optional `conform.mjs` link

When `--conform` is passed and `.state/machines/*.json` has canonical tables:
- `stamp.mjs` transforms machine files via `instrument(file, text, { endpoint: null, sidecars })` (`src/trace.mjs:63`).
- After each probe, `driver.mjs` evaluates `window.__smRuns`, appends lines to `.state/fault/runs.jsonl`, and calls `readRuns()` + `conform()` (`src/conform.mjs:32, 108`).
- Any `status: 'differs'` check converts into an `error` finding `sm/conform-differs` carrying the perturbation name and trace zip.

---

## 9. Runtime budget and cost

All timing numbers below are **(estimates, unverified)** on a 4-vCPU CI runner (e.g. GitHub Actions `ubuntu-latest`):

| Operation | Estimated time |
| --- | --- |
| Chromium cold launch (shared across pool) | ~1.0–1.5 s |
| New `BrowserContext` + `addInitScript` + `context.route()` | ~60–100 ms |
| Clean baseline load (local assets + in-memory HAR, 0 real network) | ~0.3–0.8 s |
| `fail-once` probe (incl. `2500 ms` stuck-busy wait *only* if busy stays on; ~0.4 s when clean!) | ~0.5–0.9 s (clean), ~3.2 s (bug) |
| `double-trigger` probe | ~0.6–1.0 s |
| `reverse-order` probe | ~0.6–1.0 s |
| `slow` probe (`1200 ms` hold) | ~1.6–2.0 s |
| `unmount-mid-request` (`page.clock` virtual jump, no real 10 s sleep!) | ~0.5–0.8 s |
| 2-of-2 confirmation replay (only when a probe fails) | +1.0–3.5 s per candidate |

**Optimization that keeps clean runs fast:** `fail-once` exits early as soon as busy clears and the `350 ms` retry window is quiet. It only waits the full `2500 ms` when the spinner *actually* stays stuck.

**App-scale totals (4 parallel contexts, Playwright Chromium cached in CI):**

| Scenario | Targets | Probes | Wall time (est., unverified) | API / LLM cost |
| --- | --- | --- | --- | --- |
| Single component (`sm fault mount`) | 1 component | 6–8 | ~4–8 s | $0 |
| Typical PR (`--changed-since origin/main`) | 3–5 files (4 stories/routes) | 20–32 | ~15–35 s | $0 |
| Large PR (hard-capped) | 20 files | `--max-probes 80` / `--budget 90` | ≤90 s | $0 |
| Big app nightly (200 components / 50 routes) | 50 routes | 300–400 | ~3–6 min | $0 |
| Huge monorepo nightly (500 stories) | 500 stories (16 shards or `--budget 600`) | 2,500 | ≤10 min (capped / sharded) | $0 |

**Dollar cost:** **$0 LLM cost** (100% deterministic). On GitHub Actions standard Linux runners ($0.008/min **(unverified pricing)**), a 45 s PR run costs **~$0.006/PR**; a 6-min nightly costs **~$0.05/night**.

**Budget enforcement:** `driver.mjs` checks `performance.now() < deadline` before dispatching each new probe. Priority queue order: (1) static `advice` confirmations, (2) static `error` confirmations, (3) unknown-callee handlers, (4) unsteered `fail-once`/`double-trigger`/`reverse-order`, (5) `slow`/`unmount`/`tab-switch`/`nav`. When the budget expires, unrun probes are reported in `probes.skipped` (never silently dropped) and exit code still reflects findings already confirmed.

---

## 10. Edge cases and failure modes

| Edge case / failure mode | Why it breaks naive runners | How `sm fault` handles it |
| --- | --- | --- |
| **Next.js SSR / Remix loaders / RSC** | Server-side `fetch()` runs inside Node before Chromium opens; `context.route()` never sees it, and SSR hits the missing DB. | Phase 1–2: target **Storybook** or CSR routes / static export (`next export` or Vite). Phase 3: optional `NODE_OPTIONS="--import @unlocalhosted/sm/ssr-preload"` stubs `globalThis.fetch` in Node using the same `respond.mjs` HAR/routes loader. Direct Prisma/SQL calls inside `getServerSideProps` are **out of scope** (reported clearly with guidance to use Storybook or component mount). |
| **tRPC & GraphQL HTTP batching** | Failing a batched request kills unrelated auth/nav queries; GraphQL sends read queries over `POST`. | Split tRPC `batch=1` into per-procedure sub-requests (§7.2). Parse GraphQL body array / operation type (`query` vs `mutation`) so queries never trigger `duplicate-mutation`. |
| **TanStack Query / SWR / Apollo auto-retries** | Failing only attempt #1 causes retry #2 to succeed in 1 s, hiding a `stuck-wait` bug or delaying settle. | Default `retriesToFail: 4` fails all retry attempts of one logical trigger. `mount` mode sets `retry: 0` unless `--keep-retries`. Wait window detects retries starting within `350 ms`. |
| **React `<StrictMode>` dev double-mount** | Mount `useEffect` fires twice in dev, looking like duplicate requests or overlapping GETs. | Differential baseline sees the same double mount and ignores it. `double-trigger` checks only explicit post-load user actions (`isMutation === true`), never mount GETs. |
| **React dev-mode ErrorBoundary `pageerror`** | In development builds, React's `invokeGuardedCallback` re-dispatches errors caught by an `ErrorBoundary` to `window.onerror` **(behavior differs between React 18 dev and React 19, unverified)**. | Prefer production builds (`vite preview` / `storybook build`) when available. In dev mode, suppress `pageerror` if an ErrorBoundary rendered visible fallback UI (`probe.mjs` tracks React's console log `"The above error occurred in..."` + mounted fallback marker). |
| **SWR / cache stale-while-revalidate** | Cache deliberately paints stale data *before* the fresh response resolves. | `reverse-order` requires `smr2` (newer) to render first at `tMid`, then be replaced by `smr1` (older) at `tSettle`. Cache-then-fresh moves `old → new`, never `new → old`. |
| **Intentional `disabled` after failure** | A form legitimately disables submit on `400` validation error or `403` permission denied. | `fail-once` injects only transient `500` or network abort — never `400`/`403`/`422`. Also suppresses if form inputs became empty/invalid. If button stayed `disabled` after `500` with unchanged valid inputs and no redirect, it *is* a real stuck-wait. |
| **Sentinel breaks Zod / date / URL / i18n / `key`** | Appending `" smr1"` to an enum, date, URL, or ID throws a client validation error or breaks React keys. | Only tag leaf strings already rendered verbatim in baseline DOM, exclude ID/date/enum/URL keys and formats, and run a baseline sentinel sanity check; drop any path that triggers a client error (§6.4). |
| **Infinite polling / SSE / WebSockets** | `networkidle` hangs forever. | Never use Playwright `waitForLoadState('networkidle')`! Stub WebSockets to open-and-idle (or reject), exclude `text/event-stream`, and classify any GET firing ≥2 times untouched during a `1500 ms` baseline idle window as a heartbeat ignored by `waitUntilSettled`. |
| **Timers, debounces, and CSS transitions** | Global `page.clock.install()` freezes real `setTimeout`s and deadlocks debounced search inputs or transitionend events. | Run normal probes on the **real wall clock**. Install `page.clock` **only** for `unmount-mid-request` (to jump `+10_000 ms` instantly after unmount). For debounced search inputs, read debounce delay or wait `min(debounce + 50, 400) ms` between query #1 and query #2 so two actual requests leave the page! |
| **Non-deterministic request bodies** | `Date.now()` or `crypto.randomUUID()` inside POST payload causes two identical clicks to get different hashes. | `canonicalBodyHash` strips UUIDs and 13-digit epoch ms timestamps (§6.3). |
| **Auth redirects & expired cookies** | App sees missing token / expired JWT and redirects to Auth0/Clerk/login page before component renders. | Stub auth/session endpoints from HAR/routes map, load synthetic `storage.json`, and block external redirects to third-party auth hosts (detected as `probe.status = 'auth-blocked'` in `summary.json`, not a fake bug!). |
| **Stale HAR after API refactor** | Code starts calling a new endpoint not in committed `app.har`. | `onUnmatched: 'abort'` fails loudly into `unmatchedUrls` (exit `0` with warning or exit `2` with `--fail-on-unmatched`), telling the developer to re-run `sm fault record` or add an entry to `routes.json`. |
| **Historical monorepo commit install drift** | Checking out a 2022–2024 `bench/recall` commit fails `yarn`/`pnpm install` due to Node version or moved packages. | In `bench/recall/score-fault.mjs`, isolate only the changed component file + minimal local shims into a thin Vite harness when full-repo install fails (and log `harness: 'full' | 'isolated'` separately so scores stay honest). |
| **Untrusted JS / secret leaks** | Running external OSS apps in Chromium could phone home; HARs could leak real user tokens into git. | `context.route('**/*')` blocks all non-loopback egress by default. `scrub.mjs` strips headers, cookies, JWTs, API keys, and emails automatically before writing any HAR. |

---

## 11. Measurement plan and bars

Measurement follows the discipline in `docs/research/neon-review-2026-12-06.md` §3: separate **train** vs **holdout** sets, track **precision, recall, yield, flake rate, and mock-artifact rate**, and enforce explicit **kill criteria**.

### 11.1 Recall on `bench/recall` mined fixes (`sha^` vs `sha`, zero backend)

First, triage the **94 unique** `state-bug` rows in `bench/recall/*.fixes.json` on `vm-agent` (where bare clones live, `bench/recall/README.md:82`):
- **In-scope (network / async UI / timer lifecycle):** estimated **~38–48 rows** **(unverified without reading commit diffs on `vm-agent`)** — covers `stuck-wait` (13), `double-submit` (13), `late-answer` (3), `effect-race` (2), `timer-leak` (2), `optimistic-no-rollback` (1), plus network/navigation-driven `order-race`, `missing-reset`, and `other` (`calcom 52959fe`, `supabase 0f2f3e4`, `b328ca6`, `15fcb7d`, `f6cf848`, `plane a2a62e2`, `b494044`, `mattermost 6910947`).
- **Out-of-scope (pure local canvas/editor/pointer/multi-window):** estimated **~46–56 rows** **(unverified)** — e.g. `excalidraw 5191cdb` (bounds cache), `65aa577` (animation loop), `db28595` (erase `pointerup`), `outline 36d40c5` (drag handle), `9f3dd51` (two-window preference loop). Excluded from the denominator, listed transparently in `bench/recall/fault-scope.json`.

Split in-scope rows **50/50** into `train` (used to tune settle/oracle rules) and `holdout` (never looked at during tuning).

**Scorer (`bench/recall/score-fault.mjs`):**
1. For each fix `(repo, sha, file, fn)`, build the **same** mock routes/HAR and perturbation plan once (no per-version hint).
2. Run `sm fault` **3 times** at `sha^` (before fix) and **3 times** at `sha` (after fix) with **zero backend processes** and all external egress blocked.
3. Score a fix as:
   - **`reproduced`**: error finding matching the bug class fires **3/3** at `sha^` AND **0/3** at `sha`.
   - **`still-flagged`**: fires at both `sha^` and `sha` (counts as a false alarm / broken oracle!).
   - **`flaky`**: fires 1/3 or 2/3 times.
   - **`unmountable`**: failed to render cleanly in baseline without source edits (recorded with reason: `ssr-db`, `missing-provider`, `install-drift`, `mock-incomplete`).
   - **`missed`**: rendered cleanly at `sha^` and `sha`, fired 0/3 at both.

**Recall bars:**

| Milestone | Target | Clean-after bar | Determinism |
| --- | --- | --- | --- |
| Phase 1 (Week 1) | **≥2 of 3** selected statically-missed mined fixes reproduced | 0/3 flagged at `sha` | 3/3 runs |
| Phase 2 + 3 (full train + holdout) | **≥50% of mountable in-scope fixes** (target **≥12 fixes**, incl. **≥6 missed by `sm check` 0.14.0**) | **≤5%** `still-flagged` at `sha` | **≥95%** 3/3 deterministic |
| Auto-mount (`sm fault mount`) | **≥50%** clean baseline render on sampled repo components | — | — |

### 11.2 Precision & yield on public apps (zero backend)

Run on **4 public React/TS apps** (2 tuning, 2 **held-out** never tuned during development). Exact Storybook/CSR boot readiness for each candidate repo is **(unverified)**:
- Candidate tuning apps: **Excalidraw** (pure CSR Vite app — needs zero backend out of the box **(unverified at HEAD)**) + one Storybook/CSR app from `bench/precision` (e.g. **Cal.com** or **Twenty** or **Supabase Studio**).
- Candidate holdout apps: 2 open-source React apps using Redux/Zustand/TanStack Query with existing Playwright tests or Storybook (chosen after Phase 1 freeze).

Every finding is labelled into one of four classes and committed under `bench/precision/fault/<repo>.json`:
- `bug` (real user-visible state defect reproducible via `sm fault replay`),
- `not` (intentional behavior — true false positive),
- `mock-artifact` (bug only happens because the synthetic mock returned impossible data),
- `flaky` (failed to reproduce on manual replay).

**Precision, noise, and yield bars (required before promoting any rule to `error`):**

| Metric | Bar |
| --- | --- |
| Per-rule precision (`bug / (bug + not + mock-artifact)`) | **≥0.85** on **≥10 findings** (else stays `advice`) |
| Mock-artifact share (`mock-artifact / total`) | **≤0.05** in HAR/schema mode |
| Post-gate flake rate (`flaky / reported`) | **≤0.02** (raw single-run flake ≤0.10) |
| Novel yield across the 4 public apps | **≥5 real reproducible bugs** missed by `sm check` 0.14.0 (`error` level) |
| Advice confirmation accuracy | **≥0.90** precision on static `advice` findings promoted to `error` |
| HAR scrubber secret leak test | **0** raw secrets surviving synthetic secret corpus |

### 11.3 Latency bars

| Benchmark | P50 | P95 |
| --- | --- | --- |
| Single story / component (baseline + 5 perturbations) | ≤8 s | ≤15 s |
| PR diff run (5 files, 4 workers, cached Chromium) | ≤45 s | ≤90 s |
| Full app nightly (50 routes, 4 workers) | ≤6 min | ≤10 min |
| Impact on `sm check` (when `fault` not invoked) | +0 ms | +0 ms |

### 11.4 Kill / pivot criteria

Stop or cut scope immediately if any trigger fires:
1. **Week 1 gate:** <2 of 3 real mined fixes reproduce at `sha^` without editing app source → stop and rethink the harness before building Phase 2.
2. **Auto-mount gate:** `sm fault mount` cleanly mounts <30% of real monorepo components due to provider/alias friction → **kill `mount.mjs`**, support **Storybook + Playwright tests + CSR URLs only**.
3. **Static shape gate:** `shapes.mjs` produces >25% `mock-artifact` failures when run unattended without a HAR/schema → demote Tier 4 to `sm fault init-mocks` (one-time scaffold edited by a human/agent), never auto-run in CI.
4. **Precision gate:** any rule stays below 0.70 precision after one tuning pass on tuning repos → keep permanently at `advice` or delete.

---

## 12. Integration tests

Tests follow `package.json:32` (`node --test --test-concurrency=1 test/*.test.mjs`). Default `npm test` must stay **fast and browser-free**.

### 12.1 Unit tests (always run in `npm test`, zero Playwright needed)

- `test/fault-respond.test.mjs`: HAR 1.2 matching precedence, UUID/numeric path wildcarding, volatile query-param stripping, GraphQL operation parsing (`query` vs `mutation`, aliases, fragments), tRPC `batch=1` split + partial error + reassembly, OpenAPI 3 generator (required, enum, format, cycle depth, array len 2), GraphQL introspection generator, sentinel tagging + non-taggable key exclusion, CORS preflight headers, zero-egress miss policy (`abort` / `empty` / `synth`).
- `test/fault-scrub.test.mjs`: strips `Authorization`, `Cookie`, `Set-Cookie`, CSRF headers, JWTs, `ghp_`/`sk_live_`/`sbp_`/`AKIA` tokens, emails, password keys, images/fonts/>512 KB responses; strict loader rejects raw Bearer token with exit `2`.
- `test/fault-oracle.test.mjs`: pure differential evaluation on recorded JSON snapshot pairs — `stuck-busy` vs pre-existing disabled vs input-invalid disabled; `duplicate-mutation` vs `Idempotency-Key` vs GraphQL query; `stale-view` (`smr2` at `tMid` → `smr1` at `tSettle`) vs infinite-scroll append (`smr1` + `smr2` both present); `early-idle`; `unfilled-form`; `blank-on-fail`; `leaked-work`.
- `test/fault-shapes.test.mjs`: `oxc-parser` inference on TS interfaces, generic `useQuery<T>`, untyped destructuring, `.map`/`.filter`, `reach.mjs` `needs` booleans.
- `test/fault-plan.test.mjs`: builds prioritized `FaultPlan` from `sm check` error+advice + `reach.mjs` triggers; preserves static `key` on `advice → error` promotion; validates output against `textOf`, `github`, `sarif` (checked against `test/fixtures/sarif-schema-2.1.0.json` if present), and `.state/baseline.json` suppression.

### 12.2 Real Chromium E2E tests (`npm run test:fault`, skipped cleanly when `playwright` not installed)

`test/fault-e2e.test.mjs` starts a tiny `node:http` static server on `127.0.0.1:0` serving self-contained HTML+ESM fixture apps in `test/fixtures/fault/` (no external network, no database, <20 s total **(estimate, unverified)**). Every bug fixture ships in a **buggy** and **fixed** pair:

1. **`stuck-wait`:** HTTP 500 and bare-`fetch` network abort leave button `disabled` + `aria-busy="true"` in buggy; `try/finally` passes cleanly in fixed. Includes 3-retry client check (`retriesToFail: 4`).
2. **`double-submit`:** held `POST /api/items` double-click triggers `sm/runtime-duplicate-mutation` in buggy; disabled button, `Idempotency-Key`, `GET`, and GraphQL `query` over `POST` all pass cleanly. Also tests **post-response modal-close click** (`mattermost 74cbcb7` shape) and **single-click double send** (`supabase f6cf848` shape).
3. **`reverse-order`:** search box issuing two overlapping `GET /api/search` calls — buggy overwrites `smr2` with `smr1` (`sm/runtime-stale-view`); `AbortController` and `requestId` fixed versions pass; infinite-scroll append passes; `early-idle` fixture triggers advice when `#1` clears spinner while `#2` is held.
4. **`slow` (`copied-once`):** cold slow `GET /api/profile` (`1200 ms`) leaves `<input name="displayName">` empty vs warm-cache mount holding sentinel (`sm/runtime-unfilled-form`); reset-on-load fixed version passes.
5. **`unmount-mid-request` (`timer-leak`):** recursive `setTimeout` polling after `await` (`LiveButton` shape, `supabase 8bebf82`) re-fires after unmount + `page.clock` fast-forward (`sm/runtime-leaked-work`); `isActive` cleanup passes.
6. **`tab-switch` & `nav-away-and-back`:** focus-revalidation 401 leaving stale user; back/forward query-param change retaining old filter input.
7. **Noise suppressors:** React-style caught ErrorBoundary produces 0 `runtime-crash`; StrictMode double-mount GET produces 0 `duplicate-mutation`; strict schema validation on a sentinel path rolls back cleanly; synthetic 50%-random failure is caught by the 2-of-2 flake gate and moves to `flakySuppressed`.
8. **Replay & CLI contract:** `sm fault replay <finding.replay.json>` reproduces exit `1` and identical finding `key`; missing `playwright` returns exit `2` JSON `UsageError`.
9. **`trace.mjs` + `conform.mjs` round-trip:** component with custom icon spinner (no `aria-busy`, no `disabled`) instrumented with `instrument()` (`src/trace.mjs:63`) catches stuck flag via `__smSet`; canonical machine breaking an edge under `fail-once` fails `--conform`.

---

## 13. Size, dependencies, and risks

### 13.1 Estimated code size

Current `src/` (`src/*.mjs` + `src/rules/*.mjs`) is **13,481 LOC**.

| Phase | New modules | New LOC (est.) | Existing files touched |
| --- | --- | --- | --- |
| Phase 1 | `index`, `controller`, `respond` (HAR+map), `scrub`, `probe`, `oracle`, `driver`, `report` | **~950 LOC** | `bin.mjs` (~15), `config.mjs` (~25), `format.mjs` (~4) |
| Phase 2 | `plan`, `stamp`, `playwright`, `schema-gen`, + 3 perturbations + tRPC batch | **~800 LOC** | `package.json` (`exports`, optional peers) |
| Phase 3 | `shapes`, `mount`, `ssr-preload`, `--conform` bridge, `init --fault` | **~750 LOC** | `bin.mjs` (~15) |
| Tests | 5 unit files + 1 E2E file + 9 HTML/JS fixtures + `score-fault.mjs` | **~1,100 LOC** | `package.json` (`test:fault` script) |
| **Total** | **15 source files under `src/fault/`** | **~2,500 LOC** (+tests) | **~60 LOC** |

### 13.2 Dependencies

`package.json:35-40` has four required dependencies: `oxc-parser`, `picomatch`, `tinyglobby`, `everystate`. **Add zero required dependencies.**

| Package | Kind | Used by | Fallback if absent |
| --- | --- | --- | --- |
| `playwright` (`>=1.45` **(version for `page.clock` unverified)**) | optional peer | `sm fault run / record / replay / mount` | Clean exit `2`: `Install Playwright: npm i -D playwright && npx playwright install chromium` |
| `vite` (`>=5`) | optional peer | `sm fault mount` only | Clean exit `2` with install hint |
| `yaml` (`>=2`) | optional peer | OpenAPI `.yaml`/`.yml` files only | JSON works with zero extra dep; `.yaml` prints install hint |
| `typescript` (`>=5`) | optional peer | `sm fault init-mocks --trpc` only | HAR / shapes work with zero extra dep |

*Environment check on this machine: Node `v25.9.0`; `playwright` is not installed globally (`which playwright` → not found).*

### 13.3 Risks

| Risk | Likelihood | Impact | Mitigation |
| --- | --- | --- | --- |
| **Mock-artifact false alarms** (synthetic response puts UI in an impossible state) | High (Tier 4), Low (Tier 2 HAR) | High (erodes trust) | Prioritize HAR and Storybook; sentinel sanity check; track `mock-artifact` separately; kill/demote Tier 4 if >25%. |
| **Provider / bundler hell in `sm fault mount`** (missing Redux/MobX/Next/i18n context) | High | Medium | Storybook is the primary component mode; kill `mount.mjs` if baseline render rate <30%. |
| **SSR apps calling DB directly on page load** | High (Next.js App Router/Pages) | High | Document clearly; steer SSR teams to Storybook or CSR component routes; never claim `context.route()` intercepts Prisma. |
| **CI flake** (timing races on slow runners) | Medium | High | Strict 2-of-2 fresh-context replay gate; mutation-quiet settle window instead of fixed `sleep`; early-exit retries. |
| **Stale HARs causing maintenance drag** | Medium | Medium | Fuzzy path normalization; single-command `sm fault record --script <e2e>`; fail-loud `unmatchedUrls`. |
| **Secret committed inside a HAR file** | Low | High | Mandatory `scrub.mjs` pass before write; secret scanner refuses un-scrubbed tokens on load. |
| **Playwright browser binary bloat / CI time** | Low | Medium | Optional peer dep; Chromium only (no Firefox/WebKit); cache `~/.cache/ms-playwright`; `--budget 90`. |

---

## 14. Phased delivery plan

### Phase 1 — Core engine + prove on 3 mined fixes (~5 working days, ~950 LOC)

Ship a working, zero-backend `sm fault` command targeting any URL (CSR app, Storybook story iframe, or thin Vite component harness), with 4 perturbations (`fail-once`, `double-trigger`, `reverse-order`, `slow`).

- **Day 1 — Scrubber, responder, controller (~300 LOC):**
  - Implement `scrub.mjs` (HAR 1.2 PII/secret/asset cleaner).
  - Implement `respond.mjs` (CORS `OPTIONS`, `ignoreUrls`, Tier 1 `routes.json`, Tier 2 HAR 1.2 matcher with path normalization & GraphQL op parser, Tier 5 `onUnmatched`).
  - Implement `controller.mjs` (`context.route()` deferred gates for `fail-once` [HTTP 500 + network abort + `retriesToFail`], `slow`, `reverse-order`, `double-trigger` [incl. `postResponseClick`]).
  - Write `test/fault-respond.test.mjs` and `test/fault-scrub.test.mjs`.
- **Day 2 — Passive probe, settle detector, differential oracle (~300 LOC):**
  - Implement `probe.mjs` (`addInitScript` tracking requests, `MutationObserver`, busy elements, `pageerror`, `unhandledrejection`, console/React warnings, `__smRuns`, `__smStubCall`).
  - Implement `oracle.mjs` (`waitUntilSettled`, baseline-visible sentinel picker + sanity check, baseline diff rules for `stuck-busy`, `duplicate-mutation`, `stale-view`, `early-idle`, `crash`, `unhandled-rejection`, `blank-on-fail`, `unfilled-form`).
  - Write `test/fault-oracle.test.mjs`.
- **Day 3 — Driver, 2-of-2 flake gate, CLI, reporting (~350 LOC):**
  - Implement `driver.mjs` (Playwright Chromium context pool, `--serve` lifecycle cleanup, worker queue, `--budget`, 2-of-2 replay gate, `trace.zip` + `.replay.json` output).
  - Implement `report.mjs` (`Finding` JSON compatible with `textOf`, `github`, `sarif`, and `.state/baseline.json`).
  - Wire `src/fault/index.mjs` (`record`, `run`, `replay`) into `src/bin.mjs` and `src/config.mjs`.
- **Day 4 — Integration tests (`test/fault-e2e.test.mjs`):**
  - Build fixtures 1–4, 7, and 8 (buggy + fixed pairs) and pass all unit + Chromium tests deterministically.
- **Day 5 — Prove value on 3 statically-missed `bench/recall` fixes (`sha^` vs `sha`, zero backend):**
  - Run on `vm-agent` against bare clones using a minimal Vite single-component mount harness (no backend, no DB, no auth). Exact mount effort per commit is **(unverified without inspecting commit diffs)**:
    1. **Effect race (`reverse-order`):** `supabase 1bd15e4` (`InvoicesSettings` — explicitly missed by `sm` 0.14.0 at `docs/spec.md:2971`). Backup: `outline 6a6987e` (`MentionMenu`, advice-only in 0.14.0).
    2. **Double submit (`double-trigger`):** `plane 5e2d93d` (`ProjectViewForm`, missed in `plane.results.json`) or `supabase dfc8793` (`UtilityTabResults`, missed in `supabase.results.json`) or `mattermost 74cbcb7` (`AppsForm` modal-close race, missed in `mattermost.results.json`).
    3. **Stuck wait / blank fail (`fail-once`) or slow copy (`slow`):** `mattermost da7127f` (`getCloudLimits` Redux thunk, no local flag — guaranteed static miss) or `calcom 52959fe` (`ProfileView` form defaults before user load — advice-only `sm/copied-once` in `calcom.results.json`) or `plane 34d114a` (`SubIssuesCollapsibleContent` store preview loader).
  - **Exit gate:** **≥2 of 3** reproduce 3/3 at `sha^` and 0/3 at `sha` with zero app source edits and zero backend processes. Record traces and timings.

### Phase 2 — Static steering, Playwright fixture, Storybook, schemas (~5–6 working days, ~800 LOC)

- Build `plan.mjs` reading `sm check` (error + advice), `src/facts.mjs` unknowns, and `src/reach.mjs` (`triggers`, `needs`, `vocabulary`, `root`).
- Implement `stamp.mjs` Vite plugin (`data-sm-loc` + `trace.mjs` `instrument()`).
- Implement `advice → error` verdict promotion preserving static `key`.
- Ship `@unlocalhosted/sm/playwright` (`src/fault/playwright.mjs`) wrapping existing Playwright suites with no backend.
- Add Storybook `index.json` discovery (`--storybook`).
- Add `schema-gen.mjs` (OpenAPI 3 JSON + GraphQL introspection JSON) and tRPC `batch=1` splitting in `respond.mjs`.
- Add remaining 3 perturbations: `unmount-mid-request` (`page.clock`), `tab-switch` (+ 401 focus revalidation), `nav-away-and-back`.
- Run public-app precision evaluation (2 tuning repos + 2 holdout repos) and commit labels under `bench/precision/fault/`.

### Phase 3 — Zero-HAR shapes, auto component-mount, CI polish (~5 working days, ~750 LOC)

- Build `shapes.mjs` (`oxc-parser` AST + TS interface types + `reach.mjs` `needs` → `.state/fault/shapes.json`) and `sm fault init-mocks`.
- Build `mount.mjs` (`sm fault mount <file>`) with auto-provider shell, Next.js shims, and async prop `Proxy` (subject to the ≥30% baseline mount kill gate!).
- Add `--conform` bridge feeding `globalThis.__smRuns` into `src/conform.mjs`.
- Add `sm init --fault` generating a GitHub Actions PR workflow (`--changed-since`, `--format github`, SARIF upload, trace artifact on failure) and `--advice` hook hint text.
- *(Only if demand justifies)*: optional `--trpc <router.ts>` offline extractor (optional `typescript` peer) and `ssr-preload.mjs` for Node SSR `globalThis.fetch`.
- Run full `bench/recall/score-fault.mjs` across train + holdout splits and promote only rules passing `≥0.85` precision (n ≥ 10).

### Explicit non-goals

- Testing backend code, SQL/Prisma queries, queues, or direct server-to-server RPCs.
- Visual pixel-diff craft judging (that belongs to `plumb`, `docs/spec.md:2417`).
- Running inside the sub-second post-edit `--claude` hook.
- Replacing `everystate` model checking on hand-written `.state/machines/*.json` specs.
- Fuzzing canvas geometry, drag physics, or multi-browser WebRTC sync (e.g. Excalidraw's local editor bugs).
- Adding LLM calls to the fault loop (stays 100% deterministic, $0 API cost).

---

## 15. Unverified items

Everything below was **not** checked by running code or reading external repositories during this design:

1. **Historical commit source diffs and mountability** (`supabase 1bd15e4`, `dfc8793`, `plane 5e2d93d`, `34d114a`, `mattermost 74cbcb7`, `da7127f`, `calcom 52959fe`, `outline 6a6987e`): read only metadata from `bench/recall/*.fixes.json` and `*.results.json`. Actual bare clones sit on `vm-agent` (`bench/recall/README.md:82`).
2. **Exact in-scope count of `bench/recall`** (~38–48 of 94 unique `state-bug` rows): estimated from label classes and one-line notes without reading diffs.
3. **Which exact 5 of 13 `stuck-wait` and 8 of 13 `double-submit` rows remain missed at `sm` 0.14.0**: committed `bench/recall/*.results.json` lag behind `CHANGELOG.md:12` (8/13 vs 2/13 in `report.mjs`).
4. **Public repo Storybook / CSR boot status** (Excalidraw, Cal.com, Twenty, Supabase Studio, Plane, Outline): not tested whether HEAD boots with zero backend today.
5. **Exact wall-clock latencies and GitHub Actions runner pricing** (§4.4, §9, §12.2): back-of-the-envelope estimates; `playwright` is not installed on this machine.
6. **tRPC v10/v11 batched error JSON envelope & `superjson` wrapping** (§7.2): check exact target app wire format before shipping batch partial-fail.
7. **Playwright minimum version for `page.clock`** (`>=1.45`) and **`context.route()` coverage of `SharedWorker`** (§2.2, §13.2): verify against installed Playwright docs/version in Phase 1.
8. **Storybook v6 `/stories.json` fallback schema** (§7.4): verify if needed, otherwise support Storybook 7/8 `/index.json` only.
9. **React 18 dev vs React 19 ErrorBoundary `window.onerror` re-dispatch behavior** (§10): verify in Chromium fixtures during Phase 1.
10. **SARIF 2.1.0 `result.properties.smRuntime`** (§3.3): validate against `test/fixtures/sarif-schema-2.1.0.json` in `test/fault-plan.test.mjs`.
