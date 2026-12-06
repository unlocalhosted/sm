### Core diagnosis

The 0.14.0 results expose a clean line between what `sm` can check statically and what it cannot:

- **Every rule that works checks a local, intent-independent mechanism invariant.** `sm/stale-closure` (`set`/`updater`: 10/12 real, [CHANGELOG.md](../../CHANGELOG.md#L31-L33)), `sm/stuck-wait` (9/12 judged real, 3 unsure), `sm/double-submit` (5/6 real), and `sm/effect-race` (4/5 real; public counts in [next-five.md](../../docs/lld/next-five.md#L119-L130)). Nobody writes `setFiles([...files, url])` after an `await` wanting concurrent writes dropped, or `setLoading(true); await req(); setLoading(false)` wanting a permanently stuck spinner on throw.
- **Every rule that failed turns on unstated intent or invisible runtime lifecycle.** `sm/stale-closure` (`read` ~2/8 real in commit `bb3d8c8`; `prop` 0/7 real in [spec.md](../../docs/spec.md#L2794-L2796)), `sm/stale-read` (0/1 judged real, 1 unsure), `sm/copied-once` (2/20 real unfiltered; 0/20 real with prop index, [spec.md](../../docs/spec.md#L2639-L2640), [spec.md](../../docs/spec.md#L2787-L2793)), and `sm/not-ready` (0 findings in 57,000 files, 0/16 unique `order-race` fixes, [spec.md](../../docs/spec.md#L2721-L2725)).

**The strategic mistake in 0.14.0:** `bench/recall` showed two separate gaps — missing 24 of 26 real fixes (`report.mjs` has 13 `stuck-wait` + 13 `double-submit`: 2/24 in `shape`, 0/2 in `words`; [README.md](../../README.md#L125) says 25) on classes `sm` *already* checks at ≥75% precision, versus missing bug classes (`other` 38%, `order-race` 24%, `missing-reset` 18%, `stale-closure` 11% in `words`). Instead of fixing the glaring syntactic blind spots in the proven rules first, 0.14.0 built ~1,548 LOC of cross-file AST indexes ([usages.mjs](../../src/usages.mjs), [summary.mjs](../../src/summary.mjs), [facts.mjs](../../src/facts.mjs), [resolve.mjs](../../src/resolve.mjs)) aimed at the least statically decidable classes. Even call-summary resolution in [facts.mjs](../../src/facts.mjs) added **0 new findings**, dropped **1** false positive, and left **133 of 195** call questions unknown ([spec.md](../../docs/spec.md#L2584-L2592)).

---

### 1. Which bug shapes are worth checking statically (and which are not)

| Worth checking statically (intent-free local contradictions) | Repo evidence |
| --- | --- |
| **Asymmetric wait flags & promise caches** (`stuck-wait`, including `.then()` chains, MobX/Zustand stores, `this.setState`, reset-only-in-`catch`, pre-`await` early returns) | 9/12 real in `bench/precision`; 11/13 misses in `bench/recall` are syntactic blind spots (see Recommendation #1). |
| **Unguarded mutations & unused `isPending` flags** (`double-submit`, including `mutate()` hooks, `delete` confirmations, `handleSubmit()`) | 5/6 real in `bench/precision`; 0/13 recall in `bench/recall` (`calcom` alone has 8/13, 5 of them `delete`). |
| **Read-modify-write from stale closure** (`stale-closure` `set`/`updater`, 1-hop locals, boolean toggles, subscription callbacks, Zustand `get()` before `await`) | 10/12 real on 7 apps ([CHANGELOG.md](../../CHANGELOG.md#L31-L33)). |
| **Effect races without fetch-linked cleanup** (`effect-race`) | 4/5 real in `bench/precision`; caught `outline af22ed4`. |
| **Unowned timer/interval leaks** (`timer-leak`: `useEffect` interval/recursive timeout without clear; pre-`await` delayed spinner without `clearTimeout` in `finally`) | 3 fixes in `bench/recall` `shape` (`excalidraw 26d2296`, `outline 3cc39e6`, `supabase 8bebf82`); `timerHandle` already exists in [lint.mjs](../../src/lint.mjs#L632-L661) but only runs on table-bound owners. |
| **Same-handler concurrent overwrites** (search/fetch handler with no reentry guard, abort, or run token writing response data or clearing `isFetching`) | All 3 unique mined `late-answer` fixes (`outline 6a6987e`, `outline 75a868e`, `plane 060fe8e`) are same-handler, not 3-state/2-handler. |
| **Framework-specific store invariants** (TanStack Query `onMutate` without `onError` rollback; MobX component reading observable store without `observer()`; post-`await` observable write outside `runInAction`) | `store` is 35% of bugs in both `words` (19/55) and `shape` (15/43); e.g. `outline 70ef12b`, `mattermost 20f0ed9`. |

| Not worth checking statically alone (stop writing AST rules) | Why it fails in this repo |
| --- | --- |
| **General `order-race`** ("act before loaded", step reordering, already-fired events) | Heterogeneous domain protocols (`outline 6660cd6`, `34d4209`, `3ddffdd`, `e09826d`, `plane 7a47ce9`, `mattermost 4efa83a`). Same-function `x(); read(x.a)` doesn't survive manual testing (0 hits in 57k files, [spec.md](../../docs/spec.md#L2721-L2725)). |
| **General `missing-reset` / `copied-once` on props** | Requires proving mount lifetime across portals, routes, modal managers, registries, and cell editors — plus whether copying was intentional (`0/20` real, `0/8` mined `missing-reset` fixes even matched `useState(prop)`, [spec.md](../../docs/spec.md#L2787-L2801)). Query-`data?.` copy is valid but negligible volume (2 hits in 11,026 files, [spec.md](../../docs/spec.md#L2633-L2636)). |
| **Plain state/prop read after `await`** (`stale-closure` `read`/`prop`, `sm/stale-read`) | Syntax cannot tell "intentional snapshot from when the user clicked" (6/7 read in [spec.md](../../docs/spec.md#L2794-L2796)) from "should have read latest tab" (`supabase e690e45`). |
| **Long-tail `other` (38% of `words`)** | Cache invalidation (`excalidraw 5191cdb`), derived loading conditions (`mattermost 6910947`), inverted lifecycle flags (`outline cd86877`), cross-tab loops (`outline 9f3dd51`), CSRF rotation (`outline 999004f`). No reusable AST shape. |

---

### 2. Evaluation of alternative techniques

- **TypeScript Compiler API (types):**
  - *Helps* replace the fragile parts of the 1,049-line hand-rolled resolver ([resolve.mjs](../../src/resolve.mjs), [summary.mjs](../../src/summary.mjs), [facts.mjs](../../src/facts.mjs)): reliably answers "returns `Promise`", "is callable", "is a TanStack/tRPC/Apollo mutation return", and resolves `this.field.method` (VS Code had ~37 unknown calls because of field-held services, [spec.md](../../docs/spec.md#L2591-L2592)).
  - *Does not fix* the core failures: TS types don't encode throws vs. `{ error }`, idempotency, mount lifetime, or temporal order. And real "unloaded store" bugs typically initialize fields to `[]`, `""`, or `false` (`calcom 52959fe`, `outline 64b2718`, `supabase b6abae6`), bypassing `strictNullChecks`. Booting `ts.createProgram` also exceeds the ~0.5–1.3 s edit-hook budget without a daemon, so use it only for CI if at all.
- **Runtime fault-and-interleaving injection (vs. passive traces):**
  - *Passive tracing* ([trace.mjs](../../src/trace.mjs) + [conform.mjs](../../src/conform.mjs)) is weak on its own because happy-path runs rarely drop requests, reorder responses, or double-click.
  - *Active perturbation over existing Playwright E2E suites* is the **strongest technique for the classes static analysis failed on**. Intercepting requests (`page.route`) sees straight through Redux thunks, MobX stores, Zustand, portals, modal managers, routes, and cell editors — and yields near-100% precision with reproducible video/traces. It needs a bootable app + E2E tests, so it belongs in CI, not the edit hook.
- **Test generation:**
  - Whole-app E2E generation from [reach.mjs](../../src/reach.mjs) doesn't pay off on real apps (auth, DB seeding, portal prerequisites). Perturbing *existing* tests, or generating focused async-interleaving unit tests around edited store methods (controllable deferred promises resolved out-of-order / rejected), has far higher ROI.
- **Model checking extracted machines (`sm prove` + `everystate`):**
  - **Dead end for finding real bugs in arbitrary code without hand-written specs.** On Twenty (6,650 files) `sm` reports 3 machines; on cal.com (1,770 files) 6; on Excalidraw 4 ([details.md](../../docs/details.md#L269-L271)). Public bug labels for `sm/late-answer` (what `sm/stale-answer` replaces) are **0** ([next-five.md](../../docs/lld/next-five.md#L129)). Single-owner finite-literal generated tables strip out data payloads, queues, cross-store dependencies, and invariants, so TLA+ only proves `NoStaleMove` — which doesn't require a model checker. Keep `everystate` strictly for opt-in human-edited specs and `systems/*.json`.
- **LLM judgment on static candidates (with a Bayes' rule constraint):**
  - `sm` already produces small, fast candidate sets where the bottleneck is pure intent (`stale-closure` `read` ~2/8 real; 133/195 unknown callees; ~200 unawaited same-file calls across 57k files). Putting an opt-in LLM Stage-2 judge on compact AST slices (caller + callee + setters, ~100–300 lines) fits PR review and `sm`'s existing `--claude` audience.
  - **Critical caveat (Bayes' rule):** an LLM judge *cannot* rescue near-zero base rates. At 10% base rate (`copied-once` unfiltered, 2/20), even 80% recall and 90% specificity gives only **47% precision**; at 0/27 (cross-file props), it gives mostly noise. Restrict LLM filtering to candidate streams whose Stage-1 base rate is **≥20–25%** (or narrowly scoped PR diffs touching async/store code).
- **Learning from mined fixes:**
  - At **95 unique `state-bug` rows** across 6 repos (with singletons for `timer-overlap` and `optimistic-no-rollback`, and 38% of rows from Outline), supervised ML / fine-tuning will purely overfit. Use mined fixes for two things instead: (1) mandatory `missReason` taxonomy before writing new rules, and (2) multi-repo fix-delta clustering (require ≥5 repos hitting the same syntactic fix before building a rule — avoiding one-commit rules like `calcom 52959fe` → `copied-once`).

---

### 3. How to measure (and what's broken now)

Current benchmark defects found in `bench/recall/`:
1. **Stale & incomplete scoring:** [score.mjs](../../bench/recall/score.mjs#L13) and [report.mjs](../../bench/recall/report.mjs#L9) were last run on **0.13.1**, **file-alone** (dropping all cross-file `facts`/`usages` resolution), and omit `stale-closure`, `copied-once`, and `not-ready` from `RULES`. [bench/recall/README.md](../../bench/recall/README.md#L78) still has raw `RESULTS` and `REPOS` placeholders.
2. **Severe single-repo skew & duplicates:** Outline is **44%** of `words` (24/55) and **56%** of `order-race` (10/18); cal.com is **62%** of `double-submit` (8/13); Plane is **46%** of `stuck-wait` (6/13). Three `(repo, sha, file)` entries overlap between `words` and `shape` (`excalidraw d53ac2a`, `outline 64b2718`, `outline 6a6987e`: 98 rows → 95 unique).
3. **Keyword bias & single labeller:** `WORDS` in [mine.mjs](../../bench/recall/mine.mjs#L23) omits `reset`, `clear`, `flicker`, `flash`, `leak`, `unmount`, `infinite`, `disabled`, `pending`, `overwrite`, `revert`, while `race` over-samples Outline's commit-message style. All labels are single-model (`"by": "model"`) with no kappa, and 0.14.0's precision labels (`stale-closure` 10/12, `copied-once` 1/2, `prop` 0/27) are not committed to `bench/precision/`.
4. **No train/holdout split & no yield metric:** [spec.md](../../docs/spec.md#L2787-L2793) tuned `usages.mjs` directly on the 20 inspected findings from the 7 repos. Precision without yield also let 0- and 2-finding rules survive.

**Fix before spending more rule weeks (~3 days):**
- Score full git worktrees in [score.mjs](../../bench/recall/score.mjs) across *all* rules (including `stale-closure`, `copied-once`, `not-ready`) and commit every 0.14.0+ precision label to `bench/precision/`.
- Add a **`missReason`** enum to every missed recall row (`wrapper-invisible`, `store-dialect`, `promise-chain`, `callee-unknown`, `excluded-verb`, `handler-shape`, `semantic-only`).
- Gate every rule on **precision ≥0.75** *and* **yield ≥1 real bug per 1,000 files** (or ≥10 findings across the corpus) on a **held-out set of 4 never-tuned repos** (add Redux Toolkit, Zustand, TanStack Query apps to balance Outline's MobX weight).
- Add a **PR-introduction bench** (last 200 merged PRs per repo) matching `--claude` hook / CI usage, time P95 single-file edit-hook latency ([spec.md](../../docs/spec.md#L2810-L2811) notes the tag scan was untimed), and open 5–10 upstream PRs from `sm/stale-closure`'s 10 real findings to validate labeller judgment against real maintainers.

---

### 4. What to cut

`src/` is **11,883 LOC**. The rules that actually found almost all real bugs ([bugs.mjs](../../src/bugs.mjs) + [stale-after-await.mjs](../../src/rules/stale-after-await.mjs) minus `staleProps`) are **~990 LOC (~8%)**.

1. **Immediate live bug — stop executing `usages.mjs` when props are disabled (then delete it):** [cache.mjs](../../src/cache.mjs#L86) and [cache.mjs](../../src/cache.mjs#L100) unconditionally open `usages` on every cache miss; [rules/index.mjs](../../src/rules/index.mjs#L12-L16) passes it to every rule — triggering full-repo JSX tag scanning, caller parsing, and cache `deps` inflation in [copied-once.mjs](../../src/rules/copied-once.mjs#L200) and [stale-after-await.mjs](../../src/rules/stale-after-await.mjs#L129) — only to drop `_prop` findings on line 16! Passing `PROPS ? usages : null` fixes the leak today; deleting [usages.mjs](../../src/usages.mjs) (499 LOC) + `_prop` code (~73 LOC) removes 0/27 dead complexity.
2. **Cut [not-ready.mjs](../../src/rules/not-ready.mjs) (365 LOC) + `lateFields`/`step()`** in [summary.mjs](../../src/summary.mjs#L50-L80) & [facts.mjs](../../src/facts.mjs#L257-L269): 0 findings in 57k files, 0/16 mined `order-race` fixes. Keep `fields`/`supers` resolution *only* if `SM_FACTS` proves it materially cuts the 133/195 unknown calls in `stuck-wait`.
3. **Cut [react.mjs](../../src/react.mjs) (`sm/stale-read`, 144 LOC):** 0 real / 1 not / 1 unsure in public `bench/precision`, 0 in `bench/recall`. It duplicates `sm/stale-closure` (`read`), except it fires at `error` level by default ([findings.mjs](../../src/findings.mjs#L17)) without `guardedByRun` or pre-wait snapshot exemptions.
4. **Gut or cut [copied-once.mjs](../../src/rules/copied-once.mjs) (287 LOC):** Only 2 hits in 11,026 files (1 real). Drop it completely, or strip the ~200 lines of unused prop/store tracking down to a ~60-line query-`data?.` check.
5. **Freeze & demote default `.state/machines/*.json` generation + `sm prove` on generated tables:** The table/sidecar/TLA+ stack ([machine.mjs](../../src/machine.mjs), [writes.mjs](../../src/writes.mjs), [lint.mjs](../../src/lint.mjs), [implicit.mjs](../../src/implicit.mjs), [draft.mjs](../../src/draft.mjs), [tla.mjs](../../src/tla.mjs), [model.mjs](../../src/model.mjs), [sync.mjs](../../src/sync.mjs), [systems.mjs](../../src/systems.mjs), [promises.mjs](../../src/promises.mjs), [diff.mjs](../../src/diff.mjs), [sidecar.mjs](../../src/sidecar.mjs), [graph.mjs](../../src/graph.mjs), [contract.mjs](../../src/contract.mjs)) is **5,196 LOC** (44% of `src/`, though `machine.mjs` hosts shared React owner helpers), plus **845 LOC** of runtime plumbing (`reach`, `conform`, `coverage`, `trace`). For bug finding, stop making `sm init` commit generated JSON tables by default — zero-config `sm check` is where almost all user value is, while tables add repo churn for 3–6 machines per 1,700–6,650 files ([next-five.md](../../docs/lld/next-five.md#L142-L144)). Keep tables/TLA+ opt-in (`sm init --tables`).

---

### 5. Top 5 recommendations (ranked by expected real bugs found per week of work)

*(Run the ~3-day benchmark repair & `missReason` triage from §3 first so every item below is measured honestly.)*

#### 1. Unblind `sm/stuck-wait` and `sm/double-submit` on real React/store idioms (~1 week)
- **What to build:**
  - Unwrap HOCs (`observer`, `connect(...)(...)`, `with*`) and anonymous `export default function`/`class` in [machine.mjs](../../src/machine.mjs#L712-L740) and [parse.mjs](../../src/parse.mjs#L122-L134).
  - In `sm/stuck-wait` ([bugs.mjs](../../src/bugs.mjs#L68-L93), [bugs.mjs](../../src/bugs.mjs#L157-L194), [bugs.mjs](../../src/bugs.mjs#L605-L627)):
    - Drop the `tested.get(w.field)` gate for class loading/busy fields (store classes set `this.loader = true`; *components* test it).
    - Skip synchronous wrappers like `runInAction(() => { this.loader = true })` when picking `w.fn` ([bugs.mjs](../../src/bugs.mjs#L160) currently pins `w.fn` to the inner arrow, so `awaitsIn` sees zero awaits).
    - Handle `.then()` without `.catch`/`.finally`, React class `this.setState({ loading: true })`, promise-caching fields (`this.loadingX = req()`), Zustand `set({ loading: true })`, symmetric stuck-wait (reset in `catch` only, not success), and early returns *between* set and `await`.
    - Add `@apollo/client` `useMutation` (verify rejection behavior empirically — single row resolves 43 of 133 unknown calls in [spec.md](../../docs/spec.md#L2590-L2591)), tRPC `mutateAsync`, and SWR `trigger` to [clients.mjs](../../src/clients.mjs).
  - In `sm/double-submit` ([bugs.mjs](../../src/bugs.mjs#L315-L408)):
    - Add a high-precision check for **mutation hooks with unused pending state** (`m.mutate(...)` / `m.mutateAsync(...)` triggered from a button/dialog/form that doesn't wire `m.isPending`/`m.isLoading` to `disabled`/`loading` or guard reentry) — including **`delete`** mutations in confirmation controls.
    - Unwrap `onSubmit={form.handleSubmit(onSave)}` ([bugs.mjs](../../src/bugs.mjs#L382)) and scan `onConfirm`/`onAction`/`onPress`.
    - Tighten `held` ([bugs.mjs](../../src/bugs.mjs#L396)) so validation early returns (`if (!name) return;`) and `setError(null)` stop suppressing findings; tighten `stops` ([bugs.mjs](../../src/bugs.mjs#L350)) so a disabled `<input>` inside a `<form>` doesn't exempt the submit button.
- **Evidence:** Both rules already have proven precision (9/12 and 5/6 real), yet hit 2/13 and 0/13 in `bench/recall` due to these exact omissions: `observer()` blinds Plane (6/13 `stuck-wait` fixes) and Outline (44% of `words` bugs); `plane fa02716` is `.then()`; `plane ff4de9a` is a store class; `outline cab9a1e` is a promise cache; `supabase 29f5fde` resets only in `catch`; `supabase f9cbf66` is an early return; 5/13 `double-submit` fixes are `calcom` deletes (`bf9e9b4`, `a7d8f0c`, `7151c65`, `2a53614` ×2); `calcom d7226fc` and `plane 5e2d93d` are form submits.
- **How you'd know it worked:** On full-tree `score.mjs`, `stuck-wait` recall moves from **2/13 (15%) → ≥8/13 (≥60%)** and `double-submit` from **0/13 (0%) → ≥6/13 (≥46%)**, with **≥0.75 precision** on ≥30 blind-labelled findings across 4 held-out React repos and 0 regression on clean-after rate.

#### 2. Expand the proven local, intent-free invariant family (~1 week)
- **What to build:**
  - Widen [stale-after-await.mjs](../../src/rules/stale-after-await.mjs): follow 1-hop derived locals (`const next = [...items, x]; setItems(next)` — currently missed at line 205), flag boolean toggles (`setOpen(!open)`) and `new Set(s)`/`new Map(m)` rebuilds after `await`, handle `addEventListener`/subscription callbacks, class `this.setState({ items: [...this.state.items, x] })`, and Zustand actions that destructure `get()` before `await`. Test same-tick `setX(next); use(x)` (`excalidraw f2d2f97`) as advice first.
  - Ship a table-free **`sm/timer-leak`** rule (reusing logic from [lint.mjs](../../src/lint.mjs#L632-L661)): `setInterval` / recursive `setTimeout` in `useEffect` without a cleanup clearing it, and delayed-spinner `setTimeout` started before an `await` without `clearTimeout` in `finally`.
  - Add **same-handler re-entrancy** to `sm/late-answer` ([bugs.mjs](../../src/bugs.mjs#L94-L105)): an unguarded search/input/fetch handler (`onChange`, debounced, `search*`/`fetch*`) with no busy reentry check, run token, or `AbortController` that overwrites state with response data (or unconditionally clears `isFetching`) after `await`.
  - Fix `cleansUp` in [bugs.mjs](../../src/bugs.mjs#L684-L693) so returning an unrelated cleanup function doesn't silence `sm/effect-race` when the fetch itself isn't aborted or guarded by a flag.
- **Evidence:** `sm/stale-closure` took ~180 LOC in commit `bb3d8c8` and yielded **10/12 real** across 7 apps. `bench/recall` has **3** `timer-leak` fixes (`excalidraw 26d2296`, `outline 3cc39e6`, `supabase 8bebf82` — more than `effect-race` or `timer-overlap`) and **3** unique `late-answer` fixes, all same-handler (`outline 6a6987e`, `outline 75a868e`, `plane 060fe8e`).
- **How you'd know it worked:** Each sub-rule ships as `error` only if it produces **≥10 findings** on the held-out corpus at **≥0.75 precision**; recall hits **≥2/3** on `timer-leak` and **≥2/3** on unique `late-answer` fixes, with edit-hook latency staying **<1.5 s**.

#### 3. Add an opt-in Stage-2 LLM judge on medium-base-rate slices & PR diffs (~1 week)
- **What to build:** Keep `sm check` 100% deterministic and offline by default. Add `sm review --diff <ref>` for CI that feeds compact AST slices (handler + state declarations + setters + resolved callee, ~100–300 lines) to an LLM with a structured dismiss-unless-provable rubric, strictly limited to **≥20% base-rate candidate streams**:
  1. `sm/stale-closure` `read` (snapshot vs. latest UI state intent),
  2. `sm/stuck-wait` / `sm/double-submit` with unknown callees (the 133/195 unknowns),
  3. Widened unguarded `late-answer` candidates, and
  4. Touched async store methods / `useEffect`s in a PR diff, judged against a compact rubric drawn from `bench/recall` (`order-race`, `missing-reset`, missing rollback, stale selection across tab switch).
  - Do *not* feed `0/27` prop findings or unfiltered `copied-once` into the judge.
- **Evidence:** Directly attacks the semantic wall behind 133/195 unknown callees ([spec.md](../../docs/spec.md#L2589-L2591)), `stale-closure` `read` (~2/8 real in `bb3d8c8`), and the un-patternable 62% of `words` (`order-race` 24% + `other` 38%). Works on *every* TS/JS repo with no running app required.
- **How you'd know it worked:** Benchmark on the 95 unique `bench/recall` pre-fix commits (`sha^`) mixed with their fixed versions (`sha`) plus 100 non-bug commits from the same `*.fixes.json` files: target **≥0.75 precision**, **≥25% recall** across `stale-closure`/`order-race`/`missing-reset`, ≤5% still-flagged-after-fix rate, and **≤$0.05/PR** median cost. (If precision falls below 0.65 in a 2-day prototype, kill it.)

#### 4. Ship a Playwright network-fault & interleaving runner wrapping existing E2E tests (~2 weeks)
- **What to build:** A drop-in Playwright fixture / `sm fuzz` wrapper using `page.route('**/*', ...)` (optionally layered with [trace.mjs](../../src/trace.mjs)) that replays existing E2E suites under four deterministic perturbations:
  1. **Fail-once:** reject/500 each XHR/fetch once → assert no spinner/`aria-busy` or disabled trigger sticks after settle.
  2. **Double-trigger:** hold first POST/PATCH/DELETE, repeat the click/submit → fail on duplicate request or 4xx/500.
  3. **Reverse-order GETs:** when matching reads overlap (search typing, tab/doc switch), release #2 before #1 → fail if UI reverts to #1's data.
  4. **Slow initial load:** delay mount GETs by 500–1500 ms → fail if rendered form inputs stay empty/default once the response lands.
- **Evidence:** Covers the exact runtime bugs static analysis missed in `bench/recall` (`calcom` delete 500s, `mattermost 74cbcb7` modal-closing double submit, `mattermost da7127f` blank page on failed Redux thunk, `calcom 52959fe` form defaults before user load, `outline 6a6987e`/`75a868e` overlapping search, `plane 7a47ce9` flicker) regardless of store framework, routes, portals, or modal managers. Ranked #4 only because of the ~2-week build and app-boot requirement; on a single production app with Playwright CI, its severe-bug yield and precision (~100% reproducible traces) beat every static check.
- **How you'd know it worked:** Run on 3 public apps with existing Playwright suites (e.g., Excalidraw, Cal.com, Outline/Twenty): uncovers **≥5 new reproducible state bugs** missed by `sm check`, with **≤15% false/flaky alarms**.

#### 5. Add targeted store/cache-library invariants (backed by TS types if needed) (~1–1.5 weeks)
- **What to build:** Instead of generic cross-file AST summaries, write 3–4 sharp rules for the actual libraries where 35% of bugs live:
  - **TanStack Query:** `useMutation({ onMutate })` that calls `setQueryData` with no `onError` restoring previous cache data (`optimistic-no-rollback`).
  - **MobX:** React component reading fields of an imported/context store class with `@observable`/`makeObservable` while *not* wrapped in `observer(...)`; async action assigning an observable field after `await` outside `runInAction`/`flow`.
  - **Redux/Zustand:** Thunk/action dispatching a `*_REQUEST` / `pending` loading action before `await` without dispatching a failure/reset action in `catch`/`finally`.
  - If resolving store instance types requires more than shallow import matching, read them from an optional CI-mode TypeScript `Program` rather than expanding [summary.mjs](../../src/summary.mjs).
- **Evidence:** `store` holds **35%** of bugs in both `words` (19/55) and `shape` (15/43) — matching or exceeding `useState` (13% `words`, 42% `shape`); concrete fixes include `outline 70ef12b` (non-observable read left indicator stuck), `outline ab7515b`, `mattermost 20f0ed9` (missing optimistic rollback), and `mattermost da7127f` (missing `FAILED` dispatch).
- **How you'd know it worked:** Same bar as #2 — **≥0.75 precision** and **≥10 findings** per promoted rule across 4+ apps using each library (e.g., Outline/Plane for MobX, Supabase/cal.com for TanStack Query, Mattermost for Redux), validated on held-out repos.

---

*Summary note: no files were modified.*
