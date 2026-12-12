# Journey: the state oracle

The story of this project as it happened, in plain words, for the owner to turn into posts and media. Every claim here is
checked against a commit or a file; numbers name their source. Unfinished work is in **Open gaps** at the end.
References behind each chapter: `docs/references.md`.

Words: a **machine** is a table of states, events and transitions; the **oracle** (`sm`) is the command-line tool that
reads such tables and checks code against them; a **finding** is one error or one piece of advice it reports, with a
file, a line, a message and one fix; **plumb** is React Plumber, the app the oracle was built for.

## 1. Two questions nobody had asked the code (2026-11-07)

**The itch.** React Plumber's overlay had grown a dozen panels, editors and drags, each steering on booleans and string
fields set from many places. Bugs came as interleavings: Esc during a write, a read landing after stop, a drag with no
way out. The owner shared two prompts as the way in: *"find all of the implicit state machines in my app"* and *"find
every invariant my app relies on but doesn't explicitly enforce"*.

**How we found it.** A read-only audit of `overlay/src` and the engine produced `docs/state-machines/overlay.md` (27
machines) and `docs/state-machines/engine.md` (21 machines) in plumb: 48 implicit machines, each with its states, its
worst risk and a confidence mark. Row 1: the fix panel, about 12 states encoded in six booleans, "Esc while `#writing`
leaves Blueprint; the write then finishes into a closed panel". Row 3: the words editor, "`saving`/`error` swallow every
key (incl. Esc)". Row 16: the API batcher's `batched = false`, "a permanent latch after one non-OK batch". The second
prompt produced the invariants documents (plumb commits `fcb6bee`, `d03077e`, `37e6744`).

**The system behind it.** Agents write most of the code, and an agent reasons badly about state × event × async
interleaving when the state is spread over flags. The bugs fell into six kinds (brief, "Problem"): impossible flag
combinations, missing exits, late results, one fact in two places, leaked listeners and timers, untested interleavings.

**Media hooks.** The two audit tables side by side; the "worst risk" column alone is a story.

## 2. Five hand conversions, each with its proof

**The itch.** Before building a tool, prove the shape by hand on the worst rows.

**What we did.** On plumb's `explicit-machines` branch: `190efd1` "the fix panel is one machine; Esc mid-write leaves
Blueprint and stays left"; `78bee38` "the words editor is one machine; no dead keys while the words are saved";
`2d49db8` "clean-up runs one at a time; Esc during Apply's show writes nothing, Enter twice writes once"; `630d16f` "a
reader answer counts only for the reading that asked"; `87fb314` "every drag has a way out; pointercancel puts it
back". Each carries a browser test of the behaviour it names.

**What we learned.** Three shapes recurred: one phase field written in one place; a token captured before an `await`
and compared after it; a table of what each state does with Esc, close and unmount. The later spec (section 2) is these
three, made exact. One dead end: `190efd1`'s `const mine = this.#phase === 'writing'` as the late-result guard; the spec
rejects a phase comparison as a guard because a state can be left and re-entered while the work is out (spec 3.3,
build note 16 records where the phase check is still right).

## 3. What exists, and why none of it fit

**How we found it.** `docs/research.md`: XState v5, pstack's `statechart` skill, Zag, ESLint's `require-atomic-updates`,
typescript-eslint, oxlint, Semgrep, CodeQL, Infer, fast-check, Quint, the Stately MCP.

**What we chose and why.** XState was rejected as a runtime: it would cover the missing-exit and late-result bugs, but
by rewriting each owner around an actor, and `@xstate/graph` answers questions only once the machine is an XState object
in a module you can import and run. pstack's `statechart` is a prompt-plus-script bundle: the agent writes a TLA+ model
and TLC checks it deterministically, but the model is the LLM's and nothing ties it to the code, so it cannot say
whether the code drifted; it also needs a JVM and seconds to minutes per run. No linter checks plain-class code for the
audit's kinds 2, 3 and 5; the typed ones cost about a build per run.

**The owner's push.** Deterministic (same input, same bytes, no LLM inside), agent-facing (JSON with `rule, file, line,
message, fix`), fast (under 100 ms per file, under 2 s per repo), and blocking rules with no known false positives
(brief, "Goals and budgets"). That became the design: the table is plain data in the source file, read by parsing alone;
the checks are static; the tool answers questions.

## 4. Layers 1 to 5: the oracle, one proven layer at a time

Each layer was committed alone with its proof in the message (spec section 10). Numbers are from the commit messages.

- **Layer 1, `4786a33`** (plumb, `tools/sm/`): the `@machine` format, 20 format errors, 5 graph checks,
  `list/show/on/paths/gaps/check` as sorted JSON. Proof: 36 tests, each spawning the real CLI on fixtures cut from the
  audit's bugs. Timings (median of 20): `sm on` 53.4 ms against a 100 ms target; whole repo (253 files) 419.8 ms with no
  cache against 2 s.
- **Layer 2, `26e3b62`**: the core lint: `single-writer`, `send-shape`, `known-event`, `flight-check` (a write after an
  await with no check that this run is still current), `sm/parse`. Proof: 50 tests; fixtures are overlay #2, #4, #7, #16
  and engine #1, cut to the owner; `before` yields exactly the documented findings, `after` is clean; the repo check is
  byte-identical with and without the cache. 14 build notes record where the spec met real code.
- **Layer 3, `276bfc8`**: the fix panel, the words editor and the clean-up declare their tables (6, 5 and 9 states);
  `#send` is the only writer; flights carry a token. A refactor: nothing the person sees changes. Found on the way: the
  rule's "after an await" test was wider than the spec (it matched a write inside the await) and was tightened with a
  fixture. Not proven: the three browser tests, because the laptop was under 1 GB free with swap in use (build note 21).
- **The move, `6e59eeb`** (this repo): the tool becomes its own package; plumb keeps `.state/config.json` and its
  tables and points `npm run sm` at `../oracle` (plumb `645a294`). Proof: 51 tests pass here; `check` and `list` over
  plumb are byte-identical before and after.
- **Layer 4, `0170a8f`**: `pointer-pair`, `listener-pair`, `timer-handle`, `mode-flags` (advice), `diff <ref>`, the
  log (drift → aligned by a stable key), the cache and the index. Proof: 71 tests; every blocking finding on the real
  corpus (257 files, 49k lines) checked by hand: 12 dropped timers in the three machine owners, scrub's drag with no
  cancel, four leaked window listeners, no false matches. Timings: whole repo 683.6 ms cold, 77.2 warm, 641.1 with no
  cache; `sm on` 44.1 ms.
- **Layer 5, `0b7ff19`**: `check --hook` for Claude Code's post-edit hook (findings on stderr, exit 2; silence when
  clean), `baseline write/show`, and `check` applying the baseline so old debt passes and only new findings fail.
  Plumb's wiring in `fa9ae7c`: the hook script, the first baseline of 20 keys, a CI step, a one-line `CLAUDE.md`. Proof:
  76 tests; a scratch copy with one new anonymous `keydown` listener fails with exactly that key, suppressed 20.

**Media hooks.** The six timing lines across layers 1, 2 and 4 as one chart (the budget line at 100 ms and 2 s); a
terminal clip of an edit, the hook's JSON, the fix, silence.

## 5. The second place for a table: config-bound machines (2026-11-07)

*A correction to the record.* Commit `73cfd2f` called this work "layer 6". It was not: the spec's build order (§10)
names layer 6 as the engine owners, and this chapter is the extra layer the owner asked for between 5 and 6, spec
section 13. Chapter 6 below is the real layer 6, built on top of it.

**The itch.** Layers 1 to 5 require the table to be a `/** @machine */` literal in the owner's file and the code to
change state only through `#send`. The owner: *"is there no way to achieve the same without changing like code file,
config file is fine"*, and then: *"support both. mode"*. The point of the tool is to check code agents already wrote;
asking every owner to be rewritten first is the cost that keeps it from being used.

**How we found it.** The owner's words, against the audit: 45 of the 48 machines are still implicit. Converting them all
by hand is the layer-3 work times fifteen.

**The system behind it.** `#send` bought two things: every target is a literal the oracle can read, and every write
goes through the table's lookup. The second was exactness by construction. Without `#send`, the code's own writes have
to be read where they are, and the source state of each write has to come from the guards around it, which the syntax
does not always pin down.

**What we tried, what we chose and why.** Three forms were weighed. (1) Bind the sidecar to a `send` the code already
has: no old owner has one, so it changes nothing. (2) Infer the machine from the code: the brief's non-goal, and the
inference would be a guess the oracle cannot stand behind. (3) Read every assignment to the bound field and compute its
source from the guards with a small, exact lattice: a test gives knowledge when true and when false; `&&`, `||`, `!`,
`if`/`else`, early returns, `switch` labels, a second write in the same block, all compose; an `await` or a call to a
method that writes the field resets what is known (spec 13.4). Where the source is known, a transition the table lacks
is an error; where it is not, the oracle says so as advice and never guesses. For owners with no phase field at all (the
old fix panel's six booleans, the old words editor's nullable `#edit`) a **flag form** declares each state as a
combination of fields, advice only (13.5). A **mode** (`in-file`, `config`, `both`) says where tables may live (13.1).
Chosen: (3) with the flag form, because it is the only one that checks code with zero edits and stays honest about what
it cannot see.

**The fix and the proof.** Spec section 13 (written first), then `src/sidecar.mjs`, `src/writes.mjs`, `src/collect.mjs`
and the plumbing; `npm test` → 112 tests, 112 pass (36 new, every one the real CLI on a temp root). The proof the owner
asked for: the words editor **as it was before any conversion** (`git show 190efd1^:overlay/src/text-edit.js`, cut to
the class, no edit to its logic) with a sidecar in the flag form on `#edit`. The oracle reports `` `saving` does not
decide what `cancel` does `` (and the same for `unmount`, and for `error` and `resolving`): the audit's row 3, "keys dead
while saving", found from a table and an unedited file. It also reports the three dropped timers the converted editor
later stored, and advises that the owner has async work but no token. The old fix panel's six flags in the flag form:
`celebrate()` leaves `#done = true, #holding = false`, a combination no state had; adding `done` to the sidecar clears it.
The real corpus still yields exactly its 20 baseline keys (`check --no-baseline`: error 20, the same key set; with the
baseline: 0, suppressed 20). A copy of the corpus with two sidecars (Blueprint's `#state` in the field form, the API
batcher's `batched` flag on a module owner) binds both and adds two real dropped-timer errors in `blueprint.js`, an
owner that now has a machine. Timings (bench, median of 20, on a machine under load average 16, whose Node start-up
floor read 51.1 ms against 30.9 ms in layer 4): `sm on` 70.6 ms; `sm check` on one file 67.3; corpus `list` 126.9;
`engine.ts` 104.6 warm / 161.7 no cache; whole repo 1137.9 cold, 97.5 warm, 736.9 no cache. Under the 2 s budget; the
no-cache figure rose from 641.1 with the floor.

**Media hooks.** Before/after of one sidecar beside the unedited editor and the five cancel-gap lines; the lattice as a
small diagram (true/false knowledge through `if`, `||`, `await`); the flags fixture's one advice line turning into a
new state.

## 6. Layer 6: the engine's owners, declared without touching the engine (2026-11-07)

**The itch.** The audit's two engine rows nobody had a table for: #2, the analysis worker that could die and leave the
engine waiting on it forever, and #4, an apply-all whose one boolean flag another apply could overwrite while the Vite
host held the page's hot updates on it. The spec's layer 6 said: declare both in TypeScript and fix the bugs through
them. But another session was editing `src/session/engine.ts` and `src/hosts/vite.ts` at the same time, so this layer
could not touch `src/` at all. That made it the first real test of chapter 5: checking the engine with a sidecar and
zero code edits.

**How we found it.** Reading the code at `fa9ae7c`, which carries `0d6e39f`, the merge of the worker-restart fix, against
the audit's rows (written before the fix), and asking the oracle.

**The system behind it.** Two rules of the oracle met the engine's shape. One machine per owner (spec 1.3): both concerns
live on the same class, `Session`, so they could only be one table. And a sidecar binds a class field or a module-level
`let` (spec 2.5, 13.2): the hold's real state (`held`, `held.ending`) lives in closure variables inside Vite's `plumb()`
factory, out of reach. So the one table, `engine-session`, is the flag form on four `Session` fields: `lost`,
`starting`, `closed`, `transaction`; five states (`running`, `starting`, `lost`, `applying`, `closed`), `cancel:
["close"]`, no graph gaps.

**What we tried, what we chose and why.** Two sidecars (refused by the owner-duplicate rule), a sidecar on the Vite
module (its module has no `let`s; the owner would not bind), one merged table (chosen: it is what the code has). The
`applying` state is a projection: a crash mid-apply leaves `lost = set, transaction = true` for a moment the table has
no row for, and the oracle does not report it because the exit handler writes `lost` alone (13.5's stated limit).

**The fix and the proof.** plumb's `.state/config.json` says `mode: both`; `.state/machines/engine-session.json` is the
table. `sm check` on the whole repo: 0 errors, 1 advice (`Session` has async work but no flight token), 20 suppressed,
exit 0; `sm gaps engine-session`: nothing; `check src/session/engine.ts` 50 ms warm, 110 ms without the cache. A
positive control first: a temp copy whose `close()` also sets `transaction = true` is reported at `engine.ts:1848`,
"a combination no state of `engine-session` has", so a clean answer means the walk happened. Then the before/after the
owner asked for: the same sidecar against `git show 0d6e39f^:src/session/engine.ts` fails to bind, exit 1, `` `Session`
has no field `lost` `` and `` no field `starting` ``: before the fix the class had no field that could hold "the worker
is gone", which is the bug itself (a dead worker read as a running one); at HEAD the table binds and every write fits
a state. Honest about its reach: the oracle checks writes, not their absence, so it shows the lifecycle could not be
stated against the old code, not a missing transition in it. Row #4 read against the code: `applyAll` still runs
outside `serialize()` with no guard on `transaction`, so two direct callers of the engine `Session` can overlap and the
Vite side releases the first apply's files mid-write; every shipped host goes through the coordinator, which runs a
write call alone, so no user can reach it. The flag form cannot see it (no source-state check), so it is written up for
the engine's owner in plumb's `docs/state-machines/engine-findings.md`, not fixed, and not baselined (the baseline is
unchanged; the only new finding is advice, and advice is never debt). The e2e sanity runs (`worker-crash`, the three
`apply-all-*`) were not run: 975 MB unused with 2.1 GB of swap in use, under the bar set for them.

**Media hooks.** The two `sm check` answers side by side, `0d6e39f^` against HEAD, with the one-line sidecar diff that
is no diff at all; the five-state table drawn as a ring with `closed` off to the side; the control's one advice line.

## 7. Two limits, lifted: several machines on one owner, and state that lives in a closure (2026-11-07)

**The itch.** Chapter 6 ended with two things the oracle could not say. `Session` carries two stories that have nothing
to do with each other, the analysis worker that boots, dies and restarts, and the apply-all transaction that the Vite
host holds hot updates for, and the rule "one machine per owner" forced them into one five-state table whose states
were products (`applying` meant "worker fine *and* writing"). And the Vite hold itself, the thing audit row #4 is really
about, keeps its state in `let held` inside the `plumb()` factory: a closure, not a class field, not a module `let`, so
nothing could bind to it and the hold stayed a comment in someone else's table.

**How we found it.** Writing chapter 6: the `engine-session` sidecar refused by `owner-duplicate` when drafted as two,
and the hold sidecar that would not bind (`Owner module is not declared`, because `vite.ts` has no top-level `let`).
Both are in that chapter's "what we tried" and in plumb's `engine-findings.md` under "limits found".

**The system behind it.** Two early rules written for the fix panel, where one class is one machine and fields are
fields. 1.3 said two machines may not name one owner because the in-file form has one `#send`, one phase, one token, and
nobody had asked what "one owner" means when a class has two concerns. 2.1 bound classes and the module's top level
because every audited owner in the overlay was one or the other; Node code that builds a plugin from a factory with
closure state was not in the sample.

**What we tried, what we chose and why.** For the first: keep one machine per owner and tell people to split the class
(rejected: the oracle must read code that was not written for it, §13's whole point); allow several machines and let
them share a token (chosen: the token is the owner's by 1.2's own words, "when the owner has any await"; what two machines
may not share is a *field*, a *send*, or a *token name*, each its own error on the later machine). Per-machine rules
stay per machine (a write is attributed by the field it hits, an event by the send it goes through); flight-check and
timer-handle become per-owner, run once, and say which machine's field moved. For the second: hoist the state to the
module in `vite.ts` (rejected: `src/` is another session's, and the oracle must bind code as it is); a `binding.function`
that names a top-level function whose `let`s are the fields (chosen). The hard part was shadowing: an inner `let held`,
a parameter named `held`, a `catch (held)`, each is another variable, and the old resolver (a name set per enclosing
function) would have called them the field. It is now a scope-exact pre-pass (`src/scope.mjs`) that also tightens the
module form the same way.

**The fix and the proof.** Spec §14 (written first), `bindGroup` in `machine.mjs`, owner-level lint contexts, the
function owner, the shadow pre-pass; 119 tests pass (`npm test`, 5 new in `test/owners.test.mjs` on fixtures cut from
`engine.ts` and `vite.ts` at plumb `b403f96`, plus two constructed in-file owners that pin the attribution and every
shadowing form). In plumb: `engine-session` split into `engine-worker` (4 states) and `engine-transaction` (2 states,
with `applying.on.apply → applying`, the overlap the engine allows, as a row you can ask about), and `vite-hold` on
`plumb()`'s `held` (2 states, `cancel: [relinquish]`). `npm run sm -- check`: 0 errors, 2 advice (one token note per
owner, not per sidecar), 20 suppressed, exit 0; `gaps` clean; `--no-baseline --no-cache` gives exactly the baseline's 20
keys; `check src/session/engine.ts` 0.06 s warm / 0.17 s without the cache, `vite.ts` 0.05 / 0.07, whole repo 0.08 s
warm; three `check` runs (cached, `--no-cache`, cached) byte-identical. Controls on temp copies of the real files:
`let held` hoisted out of `plumb()` → `` `plumb()` has no field `held` ``; `close()` also setting `lost` → the
`engine-worker` combination advice at `engine.ts:1848`. And one honest loss: `close()` also setting `transaction = true`,
chapter 6's control, is now silent, because a one-flag table fits any value of its flag. The product table checked a
cross-concern combination the two honest tables cannot. The hold sidecar found no new bug: the two reachable edges
(a second `start` while holding releases the first mid-write; five seconds of silence reloads mid-apply) are rows in
the table now, written up with verdicts in plumb's `docs/state-machines/engine-findings.md` (real but unreachable
through any host; by design and bounded).

**Media hooks.** `sm list` before and after: one `engine-session` row becoming three, the last with `function: plumb`;
the shadowing fixture with its five "not a write" lines against the one that is; the three-run `cmp` that prints
nothing.

## 8. One name: `sm` (2026-11-07)

- **The itch:** the project had two names. The command was `sm`, but the folder, package and GitHub repo were called
  "oracle". The owner: "change the name ... instead of oracle make it sm".
- **The system behind it:** "oracle" was the working name for the idea; `sm` is what agents and people actually type. Two
  names for one tool means every path, script and doc has to remember which one applies where.
- **What changed:** the GitHub repo `unlocalhosted/oracle` became `unlocalhosted/sm` (private; GitHub redirects the old
  URL), the folder `~/unlocalhosted/oracle` became `~/unlocalhosted/sm`, the package became `@unlocalhosted/sm`, and
  plumb's script, hook, CI step and docs point at `../sm`. "State oracle" stays as the description of what it is.
- **Proof:** the test suite passes in the renamed folder, and plumb's `npm run sm -- check` through `../sm` gives the
  same output as before the rename.

## 9. A transition may end what the state started (2026-11-10)
- **The itch:** in plumb, the three owners that declared a machine still held 12 of the oracle's 20 findings, all
  dropped timer handles. A table names the states; it doesn't own the timers and listeners a state started.
- **How we found it:** plumb got a `Scope` (one object that owns a state's listeners, timers and frames, and ends
  them together). The natural place to end it is the transition itself, inside `#send`. `sm/send-shape` refused that:
  it allowed only the bare assignment.
- **What we chose:** the assignment may be the first statement of a block; what follows it says what leaving a state
  means for the owner. The lookup and the single assignment to the field are checked as before. The other option, a
  second method wrapping `#send`, would have hidden every event name from `sm/known-event`.
- **The fix and the proof:** fixture `send-shape/with-scope` must pass; `npm test` 120 of 120. Spec 3.8 says it.
- **Shipped:** merged to `master` and pushed on 2026-11-10 (0.3.1), so plumb's CI reads it.

## 10. State with no table blocks, and everystate checks the tables (2026-11-29)
- **The itch:** the owner shared everystate (a TLA+ model checker in Rust, no Java) and asked to "find all of the
  implicit state machines in my app" and to "combine both to make sure such things never exist".
- **How we found it:** on plumb, the only rule for state with no table (`mode-flags`, advice) named 1 class; the hand
  audit of 2026-11-07 named 27 in the overlay alone.
- **What we chose:** `sm/implicit-machine` (spec 3.10), an error, for string phases, steering booleans and busy flags
  held across an await; `mode-flags` is retired into it. `sm prove` (spec 15) writes each table with a flight as a
  TLA+ model, with the answers and token changes read from the code, and everystate checks that a late answer never
  moves a state it does not belong to; `sm check` runs it as `sm/stale-answer`. The first model took every event out
  of a flight state as its answer, and faulted a lamp whose toggle is a button; the answers are now read from the code.
- **The fix and the proof:** plumb has 17 implicit machines, now in its baseline (plumb `8f1cd81c`). Its three machines
  with flights pass; with no token changes, clean-up fails in four steps and the other two hold. `npm test` 122 of 122.
- **Shipped:** 0.4.0, committed on `master`, not pushed.

## 11. The engine's own way of being safe (2026-11-29)
- **The itch:** in plumb, binding a token on the engine asked for 79 checks after awaits, some in `finally` blocks that
  must always end a write's transaction.
- **What we chose:** the oracle learns the engine's queue instead (spec 15.4: `binding.queue`, `binding.serialCalls`),
  a counter bracket, and an await in a branch that always returns. The tests caught three wrong first versions: a
  bracket rule that hid engine-traced's save-and-restore bug, a dead end that forgot `finally`, and a callback inside a
  queued method counted as queued.
- **The fix and the proof:** plumb's engine, worker and Vite host check at 0 with their queues declared and the paths
  outside them guarded. `npm test` 123 of 123. 0.5.0.

## 12. Promises and systems (2026-11-29)
- **The itch:** the owner chose, from a list of what to bake into sm next, promises in a table and machines checked
  together, with "dx, and ax … top notch" and "no half measure".
- **What we chose:** plain-word promises (`answered`, `oneAtATime`, `settles`, `never`, `tla`), systems in
  `.state/systems/` with `then`, `only` and `unless` links, one run per promise with its own story, every mistake a
  finding at its key with the closest name, verdicts cached by the model's text (spec 16). Along the way: `timeout` and
  `checksPhase` on flights (the second checked against the code, rule 3.11), a state's `ignores` counted as declining
  an answer, and token changes read path by path. The first all-green plumb run was wrong because the old reading
  counted the fix panel's close as a token change.
- **The fix and the proof:** `npm test` 134 of 134; on plumb, 33 checks over 12 models kept, and the `fix-flow` system
  found Apply in Changes racing a clean-up write (fixed in plumb). 0.6.0.

## 13. Checking recorded runs against the tables (2026-11-29)
- **The itch:** the owner said "next", and the largest open gap was this one: the links and a flight's answers were
  claims. `prove` showed the tables keep their promises, and nothing showed the code moves the way the tables say.
- **How we found it:** the open gaps list ("a system's links are claims about the code … a recorded run replayed with
  everystate's `conform` would").
- **The system behind it:** sm reads code by parsing alone, so it can say where state changes but not when, or in what
  order with other machines. Order is what a link claims.
- **What we tried, what we chose and why:** each machine's send already has one assignment that sm finds (3.8), so the
  recorder is one call beside it, added when the file is served. The code keeps no recording of its own, and no line
  moves. The first version let everystate assume up to two unrecorded steps before each observation, for answers the
  code drops. The candidate states grew past 100,000 at the first line, and those freedoms could also hide a broken
  link: the model could leave a state and come back. Answers that are dropped need no step, because in the model they
  simply have not landed yet, so the check now takes every step as recorded. Steps a `then` link joins are one
  observation when the code took them in the same task. An owner made again gets a `Renew` step that exists only in
  the model built for a run.
- **The fix and the proof:** `sm conform` (spec 17). A hand-made run where the fix panel closes one task after Blueprint
  leaves is caught, and the reason is said in the tables' words, with a fix. In plumb, with recording on, a Ledger
  session conformed on all 7 models it touched. The overlay's browser tests on vm-agent then recorded 62 runs and 597
  steps: all 272 checks conform, in 11 s. The links the runs reached held: Blueprint leaving closed the fix panel in the
  same task, and the clean-up read and wrote only while the panel allowed it.
- **Media hooks:** the late-close finding beside the recorded steps; the 272 checks that conform, over 62 runs of the browser tests.

## 14. Tried on a React app it was not built for (2026-11-30)

- **The itch:** before releasing, the owner asked to "test sm on crafting ui": does it work on an app it was never
  shaped around?
- **How we found it:** a copy of crafting-ui's `src` (commit e3a0fc9, 629 files) in a scratch folder, with a
  `.state/config.json` reading every `.ts`, `.tsx`, `.js` and `.jsx` file. `sm check --advice --no-prove` read 628 files
  in 0.9 s and reported nothing: no errors, no advice. `sm list` had no machines.
- **The system behind it:** sm reads state in two forms: a class's fields (`this.#phase`) and a function's own `let`s.
  plumb's overlay is written that way. crafting-ui keeps its state the React way: `useState` 439 times, `useReducer`
  never, one class. sm does not read `useState` or a `useRef` holding flags, so the app's machines are invisible to it.
- **What it can't see there:** the copy button's feedback (`'idle' | 'copied' | 'failed'`, back to idle after 1.4 s),
  written 10 times across the pages; drags in 43 files with pointer handlers; gesture state kept in refs
  (`press.current`, `g.current.active`).
- **What it got right:** no false alarms. The 71 plain `let` flags it did read are an effect's "still mounted" flag or a
  touch gesture that already ends on `touchcancel`, and it left them alone. A first grep found 11 files with
  `pointerdown` and no `pointercancel`; reading them, each one is a click, reads `e.buttons`, or has its cancel wired by
  the component that uses the handlers (the home page's letters: `onPointerCancel={play.onPointerUp}` in another file).
  A React form of `pointer-pair` would have to follow handlers through props like that, or it would raise those false
  alarms.
- **The fix and the proof:** none yet. This is the biggest gap before sm is useful to React apps in general: reading
  `useState` (a setter is the one writer, its calls are the transitions), refs holding state, and handlers passed as
  props. The changelog now says plainly which forms it reads.
- **Media hooks:** the empty `check` result beside the ten copy-button machines it can't see.

## 15. React state, read (2026-11-30)

- **The itch:** chapter 14. On crafting-ui sm read 628 files and said nothing, true or false, because it did not read
  `useState` or refs. The owner chose "React first": teach sm React before it is released. They also asked whether sm
  could write the tables itself, with no LLM.
- **How we found it:** the same scratch copy of crafting-ui, checked after each layer, and every finding read in the
  code before it was kept.
- **The system behind it:** sm had one idea of a field: a class's `this.#x`, or a function's `let`. React keeps state
  behind a setter and refs behind `.current`, and a component's variable holds the value of one render, which no
  class field does.
- **What we tried, what we chose and why:**
  - React state became a field like any other (`setX(v)` is a write, `r.current` a read), so the implicit-machine check,
    sidecars, write-site checking, the queries and prove all work on it with no second copy of any rule.
  - The first run found 28 machines, and reading them showed the boolean rule grouping toggles that have nothing to do
    with each other: a player's `playing` and its mute. Booleans now count as one machine only when one function writes
    them or one condition reads them together, one call deep. Card's `copied` and `playing` split apart; a magnifier's
    drag, glide and linger joined, once calls and `||` reads counted.
  - `sm/stale-read` started with five findings, and none of them held up in the code: a branch that returned, a frame
    callback, hysteresis code reading the old value on purpose, a property named like the state. Each became part of the
    rule. It now catches a decision on state after an `await` or in a timer, and stays quiet on crafting-ui, where
    the code reads state correctly.
  - `sm draft` answers the owner's question: yes, as far as the syntax goes. States, the start and each guarded
    transition come from the code; a write with no guard is drafted from every other state; what only a person can say
    (cancel events, what a late answer does) is listed as `open`. Its first version wrote duplicates on a second run and
    drafted a latch as one state. The tests caught both before release.
  - prove had a hole older than React: it read answers from send calls only, so every sidecar-bound machine passed
    with nothing checked. It reads writes now; plumb's verdicts are the same.
- **The fix and the proof:** on crafting-ui, from nothing to 26 machines with no table; `draft --write` writes 25
  tables; `check` after it reports 13 dropped timer handles and 6 graph errors in the two tables whose writes are variables.
  142 tests pass, 5 of them new, on components written after crafting-ui's shapes. plumb's `check` and `prove` are
  unchanged. Version 0.8.0, because cached results from 0.7.0 would otherwise be served.
- **Media hooks:** the copy button's drafted table beside its code; the before/after count on crafting-ui (0, then 26).

## 16. The tables at work on the tests and the edit (2026-11-30)

- **The itch:** a plan the owner put forward to triage and build: join the table (what should happen), everystate
  (every ordering) and recorded runs (what the tests exercise), so the model chooses which tests are worth running
  instead of adding more, and agents reason in states and events instead of lines.
- **How we found it:** the plan itself, checked against what existed. Two of its nine ideas were already built that
  day (React state, drafting from code, chapter 15); the recorded runs had no test names, so nothing could be said per
  test.
- **The system behind it:** sm already held the three pieces apart: tables, proofs, runs. What joined them was missing:
  which test made a run, which module a test loaded, which method sends an event.
- **What we tried, what we chose and why:**
  - Coverage and test selection first: no extra CI, and they pay for the rest. plumb's runner now passes each test's
    name to the server, which stamps it on every step; the recorder in the page did not change.
  - The first `affected` said "run everything" for almost every commit. Three causes, each fixed in the rule: untracked
    leftovers from other sessions (a run is of a commit, so they are out), docs and images (they change nothing a test
    sees), and overlay modules that hold no machine. For the last, the server now records which modules each test's
    page loaded, so a change to one picks the tests that load it. Engine code is still "every test": its loads are not
    recorded.
  - The contract before an edit runs as a Claude Code hook after a Read, and the edit hook says what an edit changed in
    behaviour against HEAD, in states and events, before any finding.
  - The reproduction is the counterexample as calls on the owner's methods, read from the code that sends each event.
    A runnable script that makes the owner and holds its awaits was left out: it needs a fake for every dependency, and
    the calls and their order are what an agent needs to write that test.
  - The race-test policy is written, not automated: a race test may go when its promise is kept, its steps conform and
    its edges are taken elsewhere (spec 19.5).
  - Deferred, each a task of its own: drafting from recorded runs, `useReducer` and XState readers, conformance always
    on while developing, model walks driving the app.
- **The fix and the proof:** plumb's 46 browser test files, recorded on vm-agent (161 passed, none failed):
  2,074 steps in 203 page loads, and every one conforms (789 checks). `coverage`: tests take 47 of the 251 edges of the
  31 machines the recorder sees; 16 of those machines are never driven (the words card, the shape view, the clean-up's
  naming steps); the fix panel's tests take 6 of its 28 edges, and none undoes, keeps, or closes while writing; 4 of
  the 11 links never fire. 32 of the 39 tests that drive a machine take no edge another does not; most check craft
  rules no table holds, so that is a question, not a deletion. `affected`, on the last 60 plumb commits with this map:
  on average 19 of the 46 browser files, 44% of their time (410 s of 935 s), would have run; 15 commits needed none,
  11 needed all (a file no recorded test loaded: new overlay files, the runner itself, bench data). The real run
  caught two of my mistakes before they shipped: `affected` said a shape module needed no test (shape.test.mjs reaches
  it by a route the first recorder missed), and a server change looked like 31 tests when the build it compiles to is
  loaded by 45. Now only a recorded load explains a change, and every Node process of a test records what it loads.
  Recording also made a type-roles test fail on the busy box: the page came back before the app drew, and the test
  threw instead of waiting; it now waits, and passes with recording on.
- **Media hooks:** the coverage list of untaken edges beside the test that would take them; the hook's contract as an
  agent sees it after reading `fixpanel.js`.
- **Wired in plumb (same day):** plumb's `--changed` drops the files the map shows a change cannot reach. Over 60
  commits, weighted by time: the area rule alone 58% of the suite, with the map 40%. Recording a Next app found two
  recorder faults, fixed in `trace.mjs` and plumb's server: keepalive posts fail outside an https page's certificate,
  and a route-forwarded post had no peer address.

## 17. Every state, driven and judged (2026-11-30)

- **The itch:** the first of the triaged directions, "Yes, every state": the model knows every state a component can
  reach; drive the real app into each one and let plumber judge what a person sees there.
- **How we found it:** crafting-ui's copy of its source with the drafted tables (chapter 15), its dev server with
  plumber in it, and a driver in plumb.
- **The system behind it:** sm knew the states and the paths between them; plumber could judge a live page in place,
  scoped to an element. Nothing joined an event in the table to a thing a driver can do.
- **What we tried, what we chose and why:**
  - `sm reach` joins them from the code alone: the write that makes a step, its handler, the JSX attribute that calls
    it (located the way plumber's stamps are), whether it waits on an await and on which side of a `try` it sits, and
    a timer. A state it cannot tie to an element is listed as not reached, with the step, never guessed.
  - The driver first looked for components on the app's 18 top-level pages and found 2 of 12. It now crawls the app
    once through its own links and indexes which page draws which stamped line.
  - Short states (a "Copied" that reverts after 1.4 s) are held: the app's long timers wait while the state is
    photographed and judged.
  - Judged one state at a time, every state looked fine. Side by side, the failure looked exactly like the success.
    Only the model knows which state is the failure (the `catch` of the clipboard write), so the comparison is the
    check: a failure and an answer from the same element with the same colours, borders and fills is a finding.
- **The fix and the proof:** on crafting-ui, 10 components driven through all three states (30 states), each
  photographed and judged; all 10 copy buttons draw "Clipboard blocked" in the same blue as "Copied", and the report
  says so for each. Not reached, with sm's reason: GetButton (its handler is passed to a child component) and two of
  PatternPage's states (its draft has no edge into them). Boolean machines (drags, dialogs) are not driven yet.
- **Media hooks:** the report's cards: copied, failed and idle side by side, and the finding above them (local only:
  crafting-ui is private).
- **Booleans, the same day ("yes"):** `reach` learned the flag form (a step is the flags that change), handlers that
  reach a write through calls, and handler objects spread on an element; `instrument` learned to record a sidecar-bound
  machine's writes, so the driver reads the state a component is really in. That showed the drafted paths were often
  impossible (a write with no guard is drafted from every state: closing a dialog never opened), so the driver stopped
  following them and explores instead: from each state the app reaches, every action the table knows, keeping the first
  real way into each state. On crafting-ui: 24 machines, 105 drafted states; 58 reached (each confirmed by the
  recorded writes, photographed and judged; 42 of them with something plumber says), 8 passed through but not held (an
  exit animation, a frame), 39 not reached, many of them combinations the widened drafts invented (pressed with no
  hover, a dialog closing that never opened). The open dialog has 19 findings against 14 closed. Open: a state an
  animation ends cannot be held yet; a handler passed to a child component is not followed; a state that needs another
  machine's state first (a toast to hover) is not reached.

## 18. Only real machines and the bugs in them (2026-12-03)

**The itch.** The owner was about to announce sm and asked whether it finds what it says it finds. Run on algorecall, an
app it had never seen, it reported 670 machines with no table. The owner: "we lack data and your algorecall test proved
it ... make the library robust so it stops picking false signal, only find real machines and then can i also make it
so i find bugs as well not just machine?"

**How we found it.** Labels, by hand, on four apps: Twenty and cal.com (public, never used to tune sm), algorecall (the
owner's, never used), crafting-ui (the app spec 18 was tuned on). Each finding's code was read and called real or not.
On Twenty, 2 of the 10 phase and flag findings were machines; on cal.com, 4 of 11. The rest were tab bars, radio
choices, monthly or yearly, focus left or right, a text field's value, a measured alignment, and loading flags joined
because one `disabled={a || b}` read them together. Twenty's other 20 findings, and cal.com's other 6, were single busy
flags: real states, but a finding that says "no table" tells nobody what goes wrong.

**The system behind it.** 3.10 judged a machine by its syntax: strings written from two places and compared. That is
true of a tab bar too. What a table adds is the order of events, and a tab bar has none: any tab follows any tab.

**What we chose.** A value is a machine when what it becomes next depends on what it is now (spec 18.3): a write under a
test of the value itself (directly, in JSX, or through a named handler used only there), or a later step of a function
that entered another state first (after its await, in its timer). Three or more states, or two where one is left by
time. Booleans join only when one handler moves them. Every rule came from a labelled miss: the named handler from
algorecall's `useCallback` steppers, the app's own `after(300, …)` timer helper, the handler climbed out of a frame
callback for crafting-ui's menu, a reset that joins nothing, a branch that is no reset (cal.com's login). Dead ends: the
first version kept only 11 of 26 real algorecall machines, because it missed handlers named once and the declaration
counted as a use.

Then the bugs. A busy flag across an await is the most common state in a React app, and its common mistake is the
failure path. Four checks, each named for what a person would see (spec 21): a request that fails leaves the button
disabled (`sm/stuck-wait`); a cancel undone by the answer that lands after it (`sm/late-answer`, the loader bug the
review found only after a table was drafted, now found with none); an effect's older answer landing last
(`sm/effect-race`, React's own warning); a second click cut short by the first timer (`sm/timer-overlap`). Each was cut
back by its own labelled misses: Twenty's metadata calls report failure as a value (`result.status`), its import steps'
own handlers catch, cal.com's integration forms clear an error message (not a wait), `sleep(200)` before a mutation
cannot fail but the mutation can, a closing animation's timer finishes the close and ends the same from either click,
an answer of `true` is the same from every run. The old `sm/stale-read` had 7 findings on the two apps and none was a
bug; it now needs another handler that can change the value meanwhile, and 1 is left.

**The fix and the proof.** `bench/precision` holds the labels and two scoring scripts. Same final labels, before and
after: Twenty 0.20 to 1.00, cal.com 0.36 to 1.00, algorecall 0.88 to 0.98, crafting-ui 0.73 to 0.95; 77 of 78 labelled
machines still found (the lost one, a game session written from three functions with no test of itself, cannot be told
from a tab bar by its code). Bug findings: 15 real of the 17 labelled, 1 more unsure. On Twenty's 20 busy flags, the 15
not reported each put the flag back in a `finally` or `catch`, or waited on a call that reports failure as a value.
`sm check` on Twenty (6,654 files) takes 2.8 s. The suite: 153 of 153.

**Media hooks.** A before/after count per app (30 to 2 on Twenty); cal.com's `PremiumTextfield`, a username check whose
older answer can land last as you type; the copy button that loses its "Copied" on a second click.

**Second pass, the same day.** The owner: "lets test a few more open source repos online but not just react ... run it
on vm agent bring it test it, tune it to make it work with it and then fix it", and asked whether the four things sm
could not see should be seen. Eight more codebases were cloned on vm-agent and read: Node, Bun, Next.js, NestJS,
socket.io, Fastify, Excalidraw, VS Code. Server code had its own false signal: a config value or a log level counted as
a machine, and every boolean in a class was one machine (VS Code's `CopilotAgentSession`: 10 unrelated flags). The same
history test fixed the first; grouping by the method that moves them, or by one written only while another holds,
fixed most of the second (VS Code 0.64 to 0.78; Next.js 0.50 to 0.80; NestJS 0.67 to 1.00). Of the four blind spots, three
are now read: state in a store, a request behind a helper of the same file, and a double submit, kept to calls that
create something after Twenty's view updates showed that an update sent twice does no harm. A fourth kind of stuck wait
came from VS Code's find widget: a cancelled search returns early and leaves `asyncWorkInProgress` set. An error path
through another file is still not followed: it needs a summary of every exported function, which the per-file cache does
not allow yet. A labelling slip of mine (a shuffled sample read in the wrong order) swapped two algorecall labels; it
was found by a finding that looked wrong, and fixed. Across twelve codebases: 139 of 144 labelled machines found, 0.91
of reported machines real, 25 of 32 judged bug findings real.

## 19. Onboarding without touching the code (2026-12-03)

**The itch.** The owner: "in most of the organizations editing a file would be a no, like a straightforward no. So we
need to come up with the side loading kind of pattern ... Let's make it robust ... it keeps getting updated with time as
agents keep changing", and asked for timings on a large codebase and for how findings reach an agent.

**How we found it.** A scratch repository with the bug fixture, walked through what a team would do. Five things broke.
`sm draft --write` drafted tables for a tab bar and a hover toggle too, and its drafted wizard raised "no way home"
errors on day one. Renaming the component left its table pointing at nothing. The edit hook printed every finding in the
file as 4 KB of JSON (12 findings for an edit that brought one), so an agent in a codebase with debt would chase old
bugs or learn to ignore the hook. The behaviour summary called every sidecar machine new on every edit. And after a file
moved, the baseline no longer matched, so all accepted debt came back.

**The system behind it.** sm assumed a person writes tables and keeps them. In a team where code is off limits, the
tables have to be sm's to keep, and sm has to know which ones a person took over.

**What we chose.** `sm init` writes `.state/` only, and `sm sync` keeps generated tables in step: drafted, moved (by
field and states, so a rename or a moved file is followed), redrafted, removed. A hash per generated table says whether a
person edited it; an edited table is never rewritten, only rebound. Sync runs at the agent's edit (immediate), at the
commit (people and agents without the hook) and in CI (`sync --check`, the one place that cannot be skipped). Pre-push
and post-commit hooks were weighed and left out: the first repeats CI, the second leaves the tree dirty. The hook now
answers in text with only the edit's findings; old ones are a count. A dead end on the way: the hook scripts first
called `npx sm`, and `sm` on npm is another person's package; `npx --no-install` refused to fetch it, the hook took the
refusal for findings, and blocked the commit. The scripts now call `./node_modules/.bin/sm` and step aside when it is
missing.

**The fix and the proof.** `test/onboard.test.mjs` walks it end to end on a git repository: init edits no code and
generates tables for the two real machines and none for the tab bar; a rename is followed; a new step updates the table;
a dropped `finally` is the one finding the hook reports; a moved file is rebound by the staged sync and its known
finding stays known; deleted code removes the untouched table and keeps the edited one. Then seven codebases on
vm-agent, timed end to end. VS Code found two more faults. A controller with twenty flags made a table name longer than a
file name may be, and `init` crashed (ids are now cut to 64 characters with a hash). And the cached check took 20 s and
the edit hook 4.4 s: a class check read every file once per table, and the hook started one git process per table. Both
were fixed and measured again: cached check 1.7 s, edit hook 1.3 s, CI's `sync --check` 4.2 s (from 23 s). On the six
other codebases every hook answers in under 0.7 s. The table is in the README.

## 20. Breaking requests on purpose, with no backend (2026-12-06)

**The itch.** Static checks miss the state bugs that need a request to go wrong: of the mined fixes in
`bench/recall`, 0.14.0 reports none of the order races and misses 4 stuck waits and 7 double submits. The usual answer,
fault injection against staging, needs a database, logins and seeded data, so most teams never run it.

**How we found it.** An outside review (`docs/research/neon-review-2026-12-06.md`, recommendation 4) and its design,
`docs/lld/fault-injection.md`. The design's claims about the mined commits were unverified, so each diff was read first.

**The system behind it.** A happy-path run never fails a request, reverses two answers or presses twice mid-flight.
The bug is in a path nobody takes on purpose.

**What we tried, what we chose and why.** Playwright answers every request in Node (`context.route`), so the page
needs no server at all: built files are served the same way. Each probe is three runs: no fault, the fault, the fault
again; only a difference from the no-fault run that shows twice is reported. Dead ends and corrections:
- The design named plane `5e2d93d` as missed; 0.14.0 reports it. Plane `34d114a` keeps its loader in a store drawn
  by another component, so mounting it would have meant writing the thing under test. Both were dropped.
- Plane `ae2e1a4` is labelled "reset only on success" in the bench. The diff shows `finally` was already there. The
  real bug is that a failed delete rejects with nothing catching it and the dialog says nothing. That is what is reported.
- Pages served from `http://sm-fault.test/` had no `crypto.randomUUID` (not a secure context), which broke supabase's
  own fetch wrapper. `sm-fault.localhost` is secure.
- The plane dialog mounted already open closed itself on the first press (Headless UI saw the press as outside). Opened
  by a press, as in the app, it behaves. A mount has to start the way the app starts.

**The fix and the proof.** `sm fault run|replay` (spec 23), `src/fault/`. On vm-agent, Chromium 1255, no backend:
supabase `1bd15e4` stale-view, supabase `dfc8793` duplicate-mutation, plane `ae2e1a4` unhandled-failure, each 3 of 3
before the fix and 0 of 3 after (`bench/fault/results.json`; `node bench/fault/gate.mjs`). One probe takes 2.7 to 4.2 s.
`node --test test/fault.test.mjs`: 6 of 6 there; on the laptop the 5 browser tests skip.

**Media hooks.** The Playwright trace of the invoices page going back to page 2's rows after page 1 was drawn
(`bench/fault/work/supabase-invoices/before/run-1/probe-1.trace.zip`, made by the gate; not kept in git).

## 21. Other checkers, and machines written with Zod or Effect (2026-12-10)

**The itch.** `sm prove` could only use everystate, and sm found no machine in code that keeps state as a Zod enum, a
tagged union or an Effect `Ref`, which is how a growing share of TypeScript apps write it. The owner asked for tla-ts
and Spock as checkers and for Zod and Effect machines to be read, without sm ever touching the user's code.

**What we built.** `--prover tla-ts` and `--prover spock`, each an optional install that stops with an install message
when it is missing, and a reader for tagged values, `z.enum` values and Effect refs. Then the owner asked that all of it
be "100% accurate" before anything else was added.

**How we checked it.** Neon (Gemini, at high effort) audited the code without seeing my conclusions and listed 19
problems (`docs/research/neon-audit-2026-12-10.md`). I rebuilt each one as a small file and ran sm on it: 15 were
real. Among them: a class method written as `Effect.gen(this, …)` was not found; a `switch` on a tag inside a method
was drafted from every state; a state spelled `unverified-email` gave an event name that is not a name; a write in a
`Match.tag` arm after a wait drafted three waits instead of one; `sm sync` never matched a tagged machine;
`--no-cache` did not stop `prove` from reading saved verdicts; and an error under Spock still named everystate. The
changelog also claimed `z.union` and `Schema.Literal` added something; they did not, and the claim is gone.

**What we rejected.** Neon thought Spock's bound might count states differently from TLA+ on linked machines. Plumb's
largest linked system gives 70,301 states under all three checkers, so that one stays as it is.

**The proof.** After the fixes, every reproduction drafts the expected table. sm's suite: 209 pass, 0 fail, 14
skipped. Plumb, run with no saved verdicts: all 61 checks agree across everystate (14 s), tla-ts (43 s) and Spock
(7 s). Seven open-source apps (Twenty, cal.com, Documenso, Formbricks, LiveStore, effect-atom, Quilt): no machine lost,
three new ones found, every other finding the same, key by key.

**Media hooks.** One machine proved three ways: the same counterexample steps printed by everystate, tla-ts and Spock.

## 22. Run on a private learning app (2026-12-11)

**The itch.** The owner asked to install sm on a private React app of theirs, see what it files, say whether each
issue is right, and fix what sm gets wrong. The app teaches algorithms: about 3,700 source files, most of them lessons
that move a learner through phases.

**What it filed.** `init` took 43 seconds, wrote 539 tables and saved 33 findings as known. A check with nothing
hidden gave 2,102 findings: 33 errors and 2,069 pieces of advice.

**Which were right.** Read against the code, one by one:
- Two `pointer-pair` errors are real. Two sliders add window listeners on pointerdown and remove them only on
  pointerup. When the browser takes a touch for a scroll it sends pointercancel and no pointerup, and the slider keeps
  following the pointer.
- The `stale-answer` error on the password reset is a real order: submit the code, press "send another" while it is
  checked, and the answer moves the page to the "done" step. sm's fix is wrong there, though. That answer says the
  password was changed, and ignoring it would hide that. The right fix is to disable the way out while the code is
  checked.
- The `timer-handle` error is true and harmless: the timer only takes away a red flash that a wrong tap added.
- Of the 29 values reported as machines with no table, 27 are steps and phases a person would call a machine. Two
  hold a step's caption text and are not.
- 1,513 of the 2,069 pieces of advice were sm reporting on tables it had drafted itself.

**What sm got wrong, and the fixes.**
- A test in an `else if` was read as stale when the first branch had set the state, so a guarded write was reported
  as unguarded. Each branch now reads the state as it was before the `if`, as a ternary's arms already did.
- Drafts never marked where the code ends. A lesson's last phase came back as a dead end and every phase before it as
  a latch. A state that some write enters and nothing in the code leaves is now drafted as final, unless its name says
  something went wrong.
- A phase whose start depends on a prop was skipped with "its values are numbers". It is now drafted from the last
  arm, with the other arm listed as open.
- The fix for a numbered machine pointed at `sm draft`, which refuses numbered machines, and a hand-written table
  cannot hold numbered states either (checked: `"0"` is refused as a state name). The fix now says what works today.
- `check --text` printed "no findings" while the JSON held advice, so a file looked clean. It now counts the advice
  it hides.
- `sm --help`, `sm help` and `sm --version` were refused as unknown.

**The proof.** The same copy of the app at the same commit, run from scratch with the fixed sm: 1,121 findings where
there were 2,102. `init` writes 542 tables (three more). Advice on sm's own drafts went from 1,513 to 527. Errors went
from 33 to 30. The four bug reports are unchanged, and three values that start with a choice now have tables. Two new
tests fail on the old code and pass on the new one. sm's full suite on vm-agent: 211 pass, 0 fail, 14 skipped (225 tests, 88 s).

**Media hooks.** The before and after counts by rule, as two bars per rule.

## 23. Closing the four gaps from the learning app (2026-12-11)

**The itch.** Chapter 22 left four things open, and the owner wanted them fixed before sending sm out for testing:
22 step counters with no possible table, no check for an updater that does things twice, a late-answer fix that would
hide a password change, and 461 notes saying a state could never get back.

**How we found the system behind them.** The 461 notes were one problem. A handler such as `animate` was called only
from another handler, `onCorrect`, which was drawn under `stage === 'predict'`. sm looked one step up, found no test,
and drafted `animate`'s write as possible from every state. With every state able to jump forward and nothing going
back, each state was reported as stuck. Twenty lines of code showed it the same way.

**What we chose.**
- sm now follows the call: a handler called from another handler starts in the state its caller was drawn in,
  unless the caller waited or set the state before the call.
- Tables hold numbered steps (`"0"`, `"1"`, `"2"`). Trying it showed something worse than the gap said: a numbered
  table written by hand was accepted, and none of its writes were checked at all. Now a missing `1 → 2` is reported.
- The new updater check first reported 58 places, most of them harmless: `setCompleted(true)` gives the same result
  however often it runs. It now reports only what changes when run twice (an append, a count, a timer, a dispatch),
  and lists a sound played twice as advice. 28 errors; every one read by hand doubled something real, such as a tweet
  added twice or a chip moved to the tray twice.
- The late-answer fix reads the name of what was awaited. `signIn`, `save`, a mutation or a `POST` changed
  something, so the fix says to keep the person waiting instead of ignoring the answer.
- The remaining latch notes are true (a lesson only moves forward), so they now come as one note per machine.

**The proof.** On the same app, from a fresh copy: machines with no table went from 26 to 2, "no way home" notes from
461 to 108, and all findings from 1,121 to 862, 149 of which are the new check. Each fix has a test that fails on the
code before it (6 of 6). sm's full suite on vm-agent: 215 pass, 0 fail, 14 skipped. Seven public apps: no new error,
every finding the same. Plumb keeps all 61 checks under everystate, tla-ts and Spock.

**Media hooks.** The lesson table before and after: eleven states with a way out to everywhere and none back, then a
straight line from `predict` to `done`.

**Then the flood.** Two kinds of note were true but came in hundreds. 495 said a write had no guard naming the state it
left, and most were timers: `after(1200, () => setPhase('find-bug'))`. The person can move the phase during those 1.2
seconds, so each note is right, but one per timer buries the few that matter. They are now one note per machine that
lists every timer line: 296 notes in all, 115 of them grouped. The updater check had 121 advice notes, almost all a
sound played inside an updater. A sound heard twice only while developing is not worth a note, so sounds are left out,
and a callback such as `onScore` gets one note per component: 88. The 34 errors are the same before and after.

**The button that was already off.** After the learning app's fixes one error stayed: its password-reset page, where
"send another code" could take the person back while the code check was still out, and the late answer would then
move the page on. The page was fixed by turning the button off while `loading` is set, and returning early from its
handler too. sm still reported it, because the model let the person click at any moment: a flag raised before the
wait and lowered in a `finally` was not part of what it knew. sm now reads that shape. A way out is held by a flight
when its button is drawn `disabled={loading}`, or its handler returns while `loading` is up, and `loading` is raised
before that flight's wait and lowered after it. The model then does not send the click while that answer is in the
air. Four small pages prove it: the button disabled, the handler returning, nothing guarding it, and the flag lowered
before the wait. The first two are clean and the last two still report the late answer, under all three checkers.
The new test fails on the code before the change. On the learning app the one false error went, and nothing else
moved (598 findings to 597). Plumb keeps all 61 checks.

## 24. The first run shows bugs (2026-12-11)

The owner asked neon what basic things stand between sm and four or five times the impact, "not fancy features but
foundational and core". Its first three answers were cheap and checked out when run: `sm check` refused to start
without `.state/`; `init` filed every bug it found as known and showed a count; and the JSON an agent reads held 597
findings on the learning app, of which 2 were errors. Nothing let a team set one false alarm aside with a reason, so
the choice was to accept everything into the baseline or turn CI off.

Now a check before `init` runs on `init`'s own defaults and writes nothing. On the learning app as it was before its
fixes, that first run listed 30 errors, each one a real bug fixed since: 28 updaters with side effects that run twice, and
the two sliders that missed `pointercancel`.
`init` lists what it found before filing it. The JSON lists errors and counts advice (34 listed, not 630). A rule's
level can be set in the config, and `sm ignore <key> --why` dismisses one finding with its reason, refusing a key
that no check reports. Four tests cover the slices through the real CLI.

What the first run still misses: without tables, the checks that try every order of events do not run, so the late
answer on the reset page and one timer note were only found after `init`. Drafting the tables in memory for the
first run would close that.

### Neon reads the new code for bugs

The owner asked neon to look over the code just pushed and find any bugs. It listed 15, each traced through the code;
I had found two myself while it read. Run through the CLI, the pushed code missed four real late answers: a button
turned off while a request is out, beside a second way out that is not (another button, a `useCallback`, a timer in an
effect), was read as covering every way out, because only methods and inline handlers were walked. The same function
reached from an Escape handler slipped through the same way. A flag that dropped between two waits, or was raised only
on some paths, still counted as holding the button. Each case is now a test example that fails on the pushed code.

The system behind them: the guard was read from the places a send usually sits, and an event counted as held when
every send *found* was held. A send the walk missed made the answer more confident, not less. Now every write in the
component is walked, at any depth, and anything unproven leaves the way out open.

The rest were in the first-run work. `--root` was replaced by the repository's top; a stray baseline was read before
`init`; models went to one shared temporary folder. Turning `sm/implicit-machine` off made `sync` delete moved tables,
because `sync` read the same filtered findings a person sees. The edit hook read the committed file without the
project's rule levels. And a dismissal matched a key whose last part counts findings of the same kind, so a new
finding above a dismissed one took its key and was hidden. Dismissals now keep the line of code they were about and
follow it; an edited line brings the finding back. Neon's lighter points were false alarms, and the owner asked for them fixed
too: a flag brought down in the answer's own callback (`.finally(() => setLoading(false))`, or a promise chain with
no `await`), a click run inside `startTransition`, and a request whose function `draft` had renamed (`handle_verify`
became `handleVerify`, so the flag search never found the function). Each is now held, and each is a test example
that the pushed code got wrong. The same code without the turned-off button still reports, and so does a timer
started from the turned-off button, which can fire while the request is out.

## 25. Tables drafted in memory, and stores (2026-12-11)

The itch was the gap we had just measured: the model checked 4 of the 564 tables `init` wrote, writing them took 30
seconds, and the other 560 brought only notes. A codebase had to commit hundreds of generated files before sm could
find a single late answer. The owner said to fix both of the root changes: draft and prove tables in memory, and run
the bug checks on stores and classes.

The system behind the first: the model read only saved tables, so a table had to be written before anything could be
proved. Now a check drafts each table it needs in memory, the way `sm draft` would, and hands it to the model with
the saved ones. Drafts are cached by the file's text, so a warm check on the learning app takes 1.1 seconds. Only the
model's findings come from a drafted table; its graph notes are not shown. `init` writes the config, the baseline and
the hooks, three things to commit, and `init --tables` still writes every table. A value with no saved table is no longer
an error by default. Plumb keeps it blocking through its own config, because its working rules say so.

The proof, on the learning app before its fixes: with no table saved, the same bugs as with 564 tables (the stale
answer in the password reset, 28 impure updaters, 2 pointer pairs), 31 errors and 88 notes where there were 34 and
596.

The store checks found less than hoped. A MobX store's status is watched by components in other files, so the class
never tests it, and sm skipped it. Now a string status that an observable class writes before and after an await
counts as a machine, and with tables in memory the model finds a late answer in it. Zustand actions get the same
check directly: one action waits and moves the status on, another moves it elsewhere, and the answer undoes it. Small
examples of each are found, and the guarded versions are quiet. On the store folders of two open-source apps (148
files) the new checks report nothing, so they raise no false alarms there and find no new bugs either. The recall
bench did not move: 27 of 98 labelled bugs before and after. Reading the labelled store bugs showed why. Outline's
login race is the app acting before its auth store has loaded, and Plane's is a user kept in the store after a 401.
Both need to know who reads the store and when, across files, and no shape inside the store shows them.

Media hooks: the learning app's check before and after (34 errors and 596 notes, then 31 and 88) as two terminal
screenshots; the `.state` folder before (564 tables) and after (three files).

### Neon reviews the drafting

Per the standing rule, neon reviewed the new code before we called it done (its notes:
`docs/research/neon-memory-tables-2026-12-11.md`, not committed). It named ten problems. The one that mattered most:
a drafted table gets an id the run picks, and a finding was keyed by that id. Two files could draft a table called
`reset-flow-step`, and a new race in one would hide behind the baseline entry of the other. We reproduced it on a
copy of the learning app before fixing it. The cause: an id was standing in for "this value in this
code", which only holds when the id is saved. Keys and messages now name the value (`ResetFlow().step` in its file),
and findings point at its line instead of a table file that does not exist.

The rest came from the same root: commands that read only saved tables. `sm list`, `show`, `diff`, `contract` and the
edit hook did not see drafted machines, so an agent reading a file was told it held no machine while `check` reported
a race in it. They all draft now. The edit hook also drafts the committed version of the file, so it does not blame
an edit for a race that was there before. On the copy: an unrelated edit to the password-reset page exits 0; deleting
the `disabled` from a reset button exits 2 and names the race.

Trying neon's null-phase case turned up a false alarm of our own. `disabled={status === 'loading'}` was not read as
turning the button off, because 22.6 knew only boolean flags. A test of the phase now counts like a flag, and where
the model proves no answer lands late, the pattern check for the same value stands down.

Smaller fixes: only drafts with a request are model-checked (warm check 1.9 s to 1.2 s), MobX writes inside
`runInAction` count, Zustand guards must read the store, and `sync` no longer turns a project into one that keeps
generated tables. On vm-agent, with Playwright pinned to the Chromium the box has, the 14 browser tests ran for the
first time in a while; all 238 tests pass, and pass again after the second round below.

A second neon read of those fixes found that two of them reached too far. The rule that lets a proof clear a pattern
finding cleared every late-answer on the value, including one from a second request the drafted table did not model,
and for a module-level value it cleared the whole file. It now clears only a finding at a line where the model saw an
answer land. The new Zustand guard reader took a value read before the await, and `res.status`, as guards; both were
real races going quiet. Those are fixed, with neon's six store cases giving the right answer each way (three
reported, three quiet), and a test inside a `setTimeout` in a component no longer counts as a guard, since it reads
an old render. What neon found that we did not fix is in Open gaps; the spec no longer claims MobX `flow` support,
which only one of five places read.

### Closing what the second read left open

The owner asked for the open gaps to be fixed. We wrote one small file per gap, a guarded and an unguarded version
of each, and read what sm said before touching the code. Three were false alarms: a button turned off through a
tagged object (`state.status === 'loading'`), through a Zod enum member, and a MobX `try` whose `catch` was drafted as
a second request. Two were missed races: a cancel during a `runInAction` load, and anything in a MobX `flow`.

Each had one cause. The test that reads `disabled={…}` read a string beside the field and nothing else, while the
drafter already read Zod members, tags and numbers; the test now reads the value the way a write is read. A
`runInAction` callback was its own function to the code that drafts, so the write before the await never started a
wait and the one in a `catch` looked like a callback landing later; a callback that runs once, at once, is now read in
its method, in order. A `flow` generator was missed in five places, because each asked "is this a wait?" without
knowing it was in a `flow`. The fix marks those yields once, when the file is read, so every reader sees the same
answer, and the generator keeps the instance as `this` and takes its property's name.

Two states of a saved table waiting on one flight: a test of one turned off the way out in both, because the model was
told the flight, not the state. It is told the state now. In the example, a cancel left open while retrying is
reported; before the fix sm said nothing there.

The edit hook and `sm diff` now read the committed code beside the tables committed with it. On the examples, saving
a table, deleting one and leaving one alone each gave the right answer before and after, so this changed what the
answer rests on more than what it says. `coverage`, `affected` and `conform` stay on saved tables: they read recorded
steps, and a drafted table has no send to record, so it could only be listed as never taken. The spec says so.

Proof: every unguarded example is reported and every guarded one is quiet (eighteen example files, kept outside the
repository). The learning app copy gives the same 31 errors and 88 notes, warm check about 1 s.

Neon read these fixes too (`docs/research/neon-gaps-check-2026-12-11.md`, not committed) and named eleven problems,
each with an input. Reading `runInAction` in place was the root of four: a callback that returns early, an async one
(`startTransition(async …)`), one read a second time on its own, and the branches and helpers that still stopped at it.
A callback is now read in place only when it is plain (synchronous, no `return`); anything else is read as before.
The `disabled` test compared a flight on one button with a state on another and found nothing in common; both are
states now, and a comparison with a choice in it (`status === (locked ? 'loading' : other)`) names no state. Spock was
still told flights, so it disagreed with the other two checkers. MobX `flow` was marked in files that do not import
MobX, and in `makeObservable` classes that never asked for it; it was missed for `@flow.bound` and a module's
`const load = flow(…)`. A committed table deleted in the working tree, `in-file` mode, and id clashes in `sm diff` were
handled wrong at the edges.

Each has an example file, and each gives the right answer. The three checkers report the same findings on both sets of
examples. Two cases neon did not raise, which we found while testing, stay quiet as they were before this work: an
early `return` inside `runInAction` ahead of the request, and a request chained with `.then` inside one. They are in
Open gaps. All 238 tests pass on vm-agent, the 14 browser tests included, now that the suite script installs the
Playwright that matches the box's Chromium.

### The last two MobX shapes, and a measure of the gain

The owner asked for the two MobX shapes left open to be fixed, and for a measure of the improvement. The `.then` case
was wider than it looked: no MobX store that answers with `.then`, inside `runInAction` or not, was read as a machine,
because the check that a field is written before and after a request knew only `await`. A write in a `.then`,
`.catch` or `.finally` of the same method now counts, also through `action(…)`. The early return was read
correctly once a `return` in an in-place callback was taken as leaving the callback, not the method. What that reading
shows is that the code itself does not say where the answer lands, so sm leaves a note there and reports no race
(Open gaps).

Trying it turned up an older false alarm: `if (this.status !== 'loading') return` after the request was reported as
leaving the status stuck, though it returns only when something else has moved it. Neon's read of this layer
(`docs/research/neon-mobx-check-2026-12-11.md`, not committed) found nine more problems, the worst a crash on a
TypeScript constructor overload in any MobX file. Also found: a guard before the request hiding a real stuck wait,
`function` callbacks taken as the method's own, more ways to write a MobX `flow`, `.then(action(…))`, and the edit hook
blaming a saved table's own findings on an unrelated edit. Each has an example and is fixed.

**How much better.** We ran sm as it was before chapter 25's gap work (commit `70a383b`) and as it is now on every
example file written along the way: 41 files, 20 with a late-answer race and 18 without, each labelled by hand. Before:
6 of the 20 races found and 3 false alarms. Now: 19 of 20 found, no false alarms. The one missed is the early return
above. The "return leaves the status stuck" warnings on those files went from 6 to 1; five of the six were false, and
the one left is real. The examples were written to cover these shapes, so they show the shapes work, not how common
they are. On real store code, the store folders of Plane (77 files) and Outline (71 files), both MobX apps, old and
new sm give the same findings: no new false alarms, and no new races, since neither keeps a request's progress in a
string status that another action can change. The learning app is unchanged at 31 errors and 88 notes. The three
checkers agree on every example.

## 26. The agent sets sm up (2026-12-11)

**The itch.** The checks that need intent were left to a person: saving tables and judging them, writing a fault
plan, and deciding what each finding is. The owner, on the plan where a person reviews each saved table: "person dont understand
to review it either ask the user to let llm test it", and the copied install command "should also contain text for
llm ... so that all the cognitive task can be delegated to llm".

**The system behind it.** sm's setup was written for a person at a terminal, and stopped where judgement started. The
judgement steps were described in the spec and the README, but nothing walked anyone through them or checked them.
So on every project the extra checks stayed off.

**What we chose.** `sm onboard`: the setup as steps for the agent, printed by the tool that is installed, so the steps
never fall behind the version. Each run reads the repository and says which step is next, what to run, what to judge,
and the only questions for the person: permission (add hooks, change code, open the app in a browser, download a
browser) and product choices, in plain words. The README's setup opens with a block to paste into the agent, which
installs sm and points it at `sm onboard`. The record (`.state/onboard.json`) is committed, so a second agent can
carry on.

**Neon's review** (`docs/research/neon-onboard-check-2026-12-11.md`, not committed) changed the design in five ways:
the agent asks once before changing app code; the baseline is written again after triage; the faults step is marked
not for this project when there is no browser front end; `--done` is refused while a step's blockers remain; and the
step for which moves the tests take was dropped, since saved tables are not recorded and no project could finish it.

**The proof.** I followed it as the agent on two small repositories. In one, with a React dependency and a built page,
it went through all five steps:
- triage: a late answer fixed with a run number, two findings kept with a note, the baseline written again;
- tables: one store's table saved, its "no way back" finding dismissed as the design;
- faults: a plan with one probe, run in Chromium. The run found the real stuck Save button; once the page was fixed,
  the run found nothing.

Two gaps showed only by running it, and both are fixed:
- Playwright was installed but its browser was not downloaded, and onboarding did not say so.
- Scrubbing the plan made the last run look like a run of another plan.

Also checked: on a repository with no front end the faults step shows as not for this project, and a person's no
skips it with the reason. I ran these as the agent myself; no independent agent has tried it yet.

**Media hooks.** The paste block in the README; `sm onboard --text` before and after each step.

## 27. Recording the project's own tests (2026-12-12)

**The itch.** Onboarding set up the checks a table turns on, but not the question a team asks next: do the tests try
the flows the tables describe? `sm coverage` and `sm conform` answer it from a recorded test run, and only plumb could
record one. The owner, after hearing what a recorder is: "build the test recorder and add it to onboarding".

**The system behind it.** Recording was built for one host. plumb serves its own files and could add the recorder as
it served them, and only for tables written in the code with one send function. A project set up by `sm onboard` has
neither: its tables are saved beside the code, its tests run under whatever runner it uses, and its pages come from
its own dev server.

**What we chose.** `sm record` runs the project's tests in a copy of the project, with the recorder added to each file a
table is read from, so it works the same for any test runner, dev server or bundler, and never touches the project's
files. A saved table's code has no send, so the recorder logs each value written, and sm turns each write into the
table's move between the two states. A write the table has no move for is reported as a move the code made that the
table does not allow. Tests in Node write their steps to a file. A page posts each step to sm as it is taken: a short
blocking post, because a batch sent a moment later was lost when the test closed the browser.

Onboarding gains a tests step between tables and faults. The agent asks to run the tests, records them, settles each
move a table lacks (fix the table or the code), then tells the person which moves no test tries, in a user's words, and
offers to write those tests.

**The proof.** Two small projects, each with one saved table of an upload (idle, sending, done, failed, cancelled; 10
moves):
- A Node test project. Its two tests took 3 of the 10 moves. With "cancel while sending" taken out of the table, the
  recording reported it: "the code changed `upload-status` from `sending` to `cancelled`, and the table has no move
  between them". Going through onboarding as the agent: the step refused `--done` while 7 moves were untested and the
  person had not been asked; after the yes, I wrote one test for a failed upload sent again, and the next recording
  took 5 of 10. The step closed.
- A page test in headless Chromium (Playwright): 4 of 10 moves, sent from the page, every step fitting the table.

Three faults showed only by running it, and are fixed: the recorder's message channel kept Node test processes from
exiting; the newline between logged steps was flattened when the recorder is squeezed onto line 1, so no line could be
read; and the page's batched posts were lost when the test closed the browser.

**Neon's review** (`docs/research/neon-record-check-2026-12-12.md`, not committed) found the recorder would mislead on
real projects in five ways, and each is fixed and tried:
- A React component's writes named no copy, so two mounted uploads shared one history: the second upload's moves were
  credited to the first. Each write now names its copy by the component's setter, which React makes once per mounted
  copy. On a page with two uploads, one sending and one failing, the two histories came out apart, and `conform`, which
  now checks each copy on its own, found both fit the table (before, it gave up: "two copies take steps in turns").
- The added line broke strict TypeScript and a `'use client'` after a comment. It is now typed in TypeScript files
  (`tsc --strict` with `noUnusedLocals` passes) and goes where the first statement starts.
- In a monorepo, a workspace package imported by name resolved to the project's own files, which have no recorder.
  node_modules in the copy is now a folder of links that point workspace packages at their copies, and tool caches stay
  in the copy. A test importing `@acme/store` was recorded.
- A test command that crashed counted as a recording, and a yes to writing tests ended the step before any test was
  written. Both now block, and the questions are matched loosely, so the agent can ask in its own words.
- A functional update (`setStatus(s => …)`) was logged with no value. It is now logged with the value it returns.

Not fixed, and in Open gaps: when several events go between the same two states the recorder guesses which one, and
naming tests under Vitest is written but not tried (no Vitest project was at hand).

**Media hooks.** `sm record` on the upload sample, before and after the new test (3 of 10, then 5 of 10 moves); the
"no move between them" finding; the two-upload page, one history per copy.

## Directions, triaged (2026-11-30)

The owner put seven directions forward that would change what verification is, and asked for a triage. Each against
what exists, and in the order it should be built:

1. **Every reachable state, rendered and judged (plumb + sm), first slice next.** `sm paths` gives the way into each
   state; stamping (`data-plumb-source`) ties a handler to the element that runs it; plumber's page runner already
   routes the page's network, so an answer can be held (a `loading` state) or failed (a `failed` one). The hard part is
   reaching a state: an event the code sends with no element (a timer, an answer) needs a held network or a clock.
   First slice: the copy buttons and drags of crafting-ui, every state reached and judged by plumber. Unique to the two
   products, and it shows.
2. **Behaviour diff on every change, thin version next.** Mostly built: `draft` derives tables from code, `diff` and the
   edit hook say what changed. Missing: draft at the base and at the head of a change and diff the two, so a change
   with no hand-written table still gets a behaviour diff. Not true as stated: "no one writes tables" holds for states
   and edges, not for promises, which are intent; a derived table proves only what someone promised.
3. **Proof-carrying agent edits, small, after 2.** The behaviour delta already exists; what is missing is the agent's
   claim to check it against (a commit trailer, or a declared delta the hook compares). Strong guardrail for little.
4. **One model across the stack, a slice in plumb.** plumb has both halves: the overlay's machines and eleven engine
   sidecars (`engine-transaction`, `engine-batch`, the worker). A system linking Changes' Apply to the engine's
   transaction would prove apply-versus-retry in one model. Recording the engine side waits on recording sidecar
   machines (open gap above).
5. **Production as the test suite, later.** It needs a collector, sampling, privacy and shrinking a trace to its
   smallest counterexample. Its development half (conformance always on while clicking) is the earlier deferred idea
   and comes first.
6. **A global atlas of state bugs, later.** A research project: mining fix commits and reducing each to a promise. The
   classes sm already checks (late answer, latch, drag without cancel, dropped timer, stale read) are its seed.
7. **The spec writes the code, not now.** A skeleton (`#send`, token, scope) is small, and the fixes already print the
   canonical send; generating the rest is an LLM's job with sm as the check, which is what the hooks already do.

## Open gaps
- **What `sm record` cannot tell apart (chapter 27):** when several of a table's events go between the same two
  states, which one was taken is a guess. A copy that starts somewhere other than `initial` reads its first move from
  there. Tables of flags are wrapped but not read. Steps from a page name no test, and naming tests under Vitest is not
  tried yet.
- **`sm draft --write` saved nothing for a React upload `check` drafts in memory (chapter 27):** on the two-upload
  sample, `check` found the late answer on the drafted `status`, but `draft` returned no draft, so onboarding's tables
  step (which tells the agent to run `draft --write`) has nothing to save for it. Found while building the recorder;
  not looked into.
- **A `runInAction` that may return before starting the request (chapter 25):** when the callback returns early, the
  method still waits and still writes the answer, from whatever state it was in. sm reads that faithfully: the answer
  is drafted as landing from any state, so the model cannot single out a late answer there. A drafted note says so;
  the race itself is not reported.
- **Order races and missing resets in stores (chapter 25):** the labelled ones need to know who reads a store and
  when, across files (an app acting before its auth store has loaded; a user kept after a 401). Recall stays 27 of
  98; nothing inside one store file shows these.
- **What limits sm at the root (measured 2026-12-11 on the learning app, before its fixes, and on the recall bench;
  the first two steps were done in chapter 25):**
  the model checks 4 of the 564 tables `init` writes (the rest have no request in them), drafting them all takes 30
  s, and the other 560 bring only notes; a request usually spans several fields (`loading`, `error`, the next step),
  while a table holds one. On the mined real bugs sm flags 22 of 93; order races (0 of 18) and missing resets (0 of
  9) score nothing, and most of those live in stores and classes that the bug checks barely read. Ranked next steps,
  with neon's independent read: draft and prove in memory and commit a table only when someone adds intent; run the
  bug checks on stores, classes and module state; make the edit hook trustworthy; let `sm fault` run from existing
  Playwright tests.

- From the run on a private learning app (chapters 22 and 23, 2026-12-11):
  - A phase that starts from a value sm cannot read (`useState(init.lit)`) is not drafted. Flags in the same spot
    are drafted with a note; a phase could be drafted the same way.
  - Timer writes with no guard are grouped, not judged. sm could tell which timers can fire after the person has moved
    on (nothing clears them when the state is left) and report only those.
  - Whether a request changed the server is read from the name of what is awaited. A write named `fetchResult` or a
    read named `submitQuery` is taken by its name.

- A Zod or Effect schema only names states (2026-12-10). Two uses are parked until the work on it is picked up:
  the schema as the full list of states (a declared state nothing sets, a set value the schema does not allow), and
  a failed `safeParse` of an answer as an event `sm prove` tries and `sm fault` sends. `z.discriminatedUnion` and a
  TypeScript union type are not read. Nor is a `Ref` made inside a function (`const s = yield* Ref.make(…)` in a
  service's `Effect.gen`), the usual way an Effect service keeps state: sm reads refs held by a module or a class.
  `Ref.set(value)` written data-last is not read either. When one owner uses a name both for a ref's value and for
  something else, the write it guards is drafted from every state. A callback inside a function (`forEach`) counts
  as code that may run while the function waits, so a state can get more ways in than it has.
- The Zod and Effect reader was checked on seven apps that use little of either (effect-atom and LiveStore gave no
  machine). It has not met a large Effect codebase yet.
- `sm fault` (chapter 20) runs a plan written by hand. It does not pick triggers from `sm check`'s findings or
  `reach`, find the line, or build answers from a HAR or types. The three real mounts stub the UI kit and app state by
  hand, and supabase's two ran on React 18 where the app had 17. Not built: HAR scrubber, `record`, early-idle and
  unfilled-form rules, `--serve`. Precision on whole apps is not measured: 9 runs on fixed code gave 0 findings.
- React state kept in a reducer, a store or a ref holding an object is not read (chapter 15). A drag's
  `pointercancel` in JSX is not checked: on crafting-ui every drag handled it, so there was no case to build it from.
- `affected` saves little on an overlay change: almost every page loads the whole overlay, so a change to one of its
  modules picks about 40 of 46 browser files. A change to a machine selected by its steps alone would be narrower, but
  is not sound while loading the module is enough to reach it (chapter 16).
- The map `affected` reads covers the browser tests only; the CLI and host tests are not recorded and always run.
- `sm draft` cannot draft writes through a helper function (`open(via)`) or of a variable (`setPhase(next)`): those
  tables come out with states and no way between them, and the graph checks say so.
- prove's model takes it as given that entering a flight state starts a new run of the token; for sidecar-bound
  machines nothing checks that the code does (chapter 15).
- One real edit in a live Claude Code session through the hook, including an edit to a sidecar, is the owner's to try
  (build notes 37, 47).
- The CI step in plumb has not run on GitHub (nothing pushed; `ORACLE_TOKEN` to add).
- Layer 3's three browser proofs (Esc while a fix is written, words being saved, Esc during the clean-up show) were
  not run for lack of memory (build note 21).
- Plumb's 45 unconverted owners have no sidecars yet; the two used for timing were a temporary copy, not committed.
- `source-unknown` is advice: an unguarded write to the phase is reported, not blocked. The in-file form remains the
  only one that blocks it, by construction.
- The flag form sees literal values only; a flag set from a parameter (`this.#on = on`) is unknown to it.
- Neither form follows a write through two method calls (spec 13.4's stated limit).
- Spec layer 7 (a human view of the log) is not built. Layer 6 is built as a sidecar (chapter 6), not as the in-file TS
  form §10 named; the two engine bugs it was to fix through the table are one fixed elsewhere (`0d6e39f`) and one
  written up for the engine's owner (overlapping applies at the engine API), not fixed.
- The flag form cannot say "this write has no guard"; only the field form's `source-unknown` can.
- Splitting an owner's machines loses the product table's cross-concern combination check (chapter 7's silent
  control); a later form could declare a combination two machines may never be in at once.
- `held.ending` (the hold's "waiting for the watcher" half) is a depth-two write the oracle does not read, so `vite-hold`
  has two states where the code has three (chapter 7).
- Layer 6's e2e sanity runs (`worker-crash`, `apply-all-*`) were not run for lack of memory.
- A system's links are checked against recorded runs (chapter 13), but only the steps a run takes: a link no run
  reaches is still a claim. Config-bound machines (the engine's sidecars) and the session's own machines are not
  recorded yet.
- The first `check`/`list` after this version logs one `machine-changed` line per in-file machine: the canonical JSON
  gained keys, so every hash moved (build note 45).

## Shipped · 2026-W45

- A deterministic state oracle, `sm`, as its own package: tables declared as plain data, read by parsing alone, checked
  statically, queried as sorted JSON with documented exit codes (chapters 3–4; commits `4786a33`…`0b7ff19`).
- Twenty format rules and five graph checks that turn "missing Esc/close/unmount" and "a latch with no way home" into
  file:line errors with one fix each (layer 1).
- Lint rules for the audit's bug kinds: a phase written outside its one writer, an unknown event, a result landing after
  the state moved on, a drag without `pointercancel`, a window listener never removed, a timer handle dropped (layers 2,
  4).
- Three real owners converted and proven clean: the fix panel, the words editor, the clean-up (layer 3).
- `diff <ref>`, a log of drift and alignment keyed so line shifts do not reopen findings, a cache and index that make
  one-file answers 40–70 ms (layer 4).
- The agent loop: a post-edit hook that shows the agent only the findings its edit introduced, over a committed baseline
  of accepted debt (layer 5; plumb `fa9ae7c`).
- Config-bound machines: a table in `.state/machines/<id>.json` checks code that never changed for the oracle; the
  code's own writes are read where they stand; a flag form for owners with no phase field; a project `mode` to choose
  where tables live. Proven on the pre-conversion words editor, which it faults for dead keys while saving (chapter 5).
- The engine's own lifecycle declared as a sidecar with no edit to the engine: five states on four `Session` fields,
  checked clean at HEAD and shown unbindable before the worker-restart fix (`0d6e39f^`), with the one remaining engine
  bug (overlapping applies at the engine API) written up for its owner (chapter 6; plumb `state-oracle`).
- An owner can now hold several machines, each on its own fields (a shared field, send or token name is a named error),
  and a machine can bind the `let`s of a top-level function, with exact shadowing; plumb's engine is three honest tables
  (worker, transaction, the Vite hold) instead of one product table, checked clean at 0 errors (chapter 7; spec §14;
  oracle `0.3.0`).

## Shipped · 2026-W46
- A machine's `#send` can end what the state it leaves had started (its scope) on the same line as the transition, and
  the oracle still checks the lookup and the single assignment. [Chapter 9](#9-a-transition-may-end-what-the-state-started-2026-11-10)

## Shipped · 2026-W48
- A recorded run of the real code is checked against the tables, and a run that differs says why in their words:
  `sm conform`. [Chapter 13](#13-checking-recorded-runs-against-the-tables-2026-11-29)
- State that behaves like a machine but has no table is an error with its states named, and every declared machine
  with a flight is model-checked by everystate for late answers. [Chapter 10](#10-state-with-no-table-blocks-and-everystate-checks-the-tables-2026-11-29)

## Shipped · 2026-W49

- 0.8.0 is ready to publish (0.7.0 was tagged and never published): `sm prove` and `sm conform` now work after an
  install from npm (everystate was only a development dependency), and the package has an MIT license and a changelog.
  A clean install of the packed file ran `list`, `check`, `prove` and `conform` on plumb, all with exit 0. Not yet done,
  and waiting for the owner: making the repository public and publishing to npm.
- React state is read: machines with no table are found in components and hooks, a component's state is bound from a
  sidecar and checked, and a decision on an earlier render's state is reported. On crafting-ui: 26 machines, where there
  were none. [Chapter 15](#15-react-state-read-2026-11-30)
- `sm draft` writes the table a machine's code already implies, with no LLM, and lists what only a person can decide.
  [Chapter 15](#15-react-state-read-2026-11-30)
- `sm coverage` shows which edges no test takes (on plumb: 204 of 251), `sm affected` which tests a change needs (on
  plumb's last 60 commits: 44% of the browser tests' time), an agent reads a machine's contract before it edits, and a
  broken promise comes with its reproduction. [Chapter 16](#16-the-tables-at-work-on-the-tests-and-the-edit-2026-11-30)
- sm reports a React value as a machine only when it has a history, and finds four bugs with no table: on Twenty and
  cal.com every machine it reports is real (6 of 21 were), and 8 of its 11 bug findings there are bugs a person can
  hit. [Chapter 18](#18-only-real-machines-and-the-bugs-in-them-2026-12-03)

## Shipped · 2026-W50

- `sm prove` can check the tables with tla-ts or Spock instead of everystate, and on plumb all three agree on all 61
  checks. sm also finds machines kept as Zod enums, tagged unions and Effect refs, and an outside audit's 15 real
  problems with it are fixed. [Chapter 21](#21-other-checkers-and-machines-written-with-zod-or-effect-2026-12-10)
- Run on a private learning app of 3,700 files: six things sm got wrong are fixed. A guard in an `else if` counts,
  drafts mark where the code ends, a phase that starts with a choice is drafted, `check --text` counts the advice it
  hides, and `sm --help` and `--version` work. The app's findings went from 2,102 to 1,121, with the same four bug
  reports. [Chapter 22](#22-run-on-a-private-learning-app-2026-12-11)
- Numbered steps get tables, a handler called from another handler is read in its caller's state, a new check finds
  updaters that do things twice, and a late answer that changed the server is no longer to be dropped. On the same
  app, findings went from 1,121 to 630, with timer notes grouped per machine. [Chapter 23](#23-closing-the-four-gaps-from-the-learning-app-2026-12-11)
- Tables are drafted in memory: sm finds late answers with no table written, and `init` writes three files instead
  of hundreds. MobX and Zustand stores get the late-answer check. [Chapter 25](#25-tables-drafted-in-memory-and-stores-2026-12-11)
- MobX `flow` and `runInAction` stores, and buttons turned off through a Zod enum, a tagged object or a step number,
  are read right: two missed races are reported and three false alarms are gone. [Chapter 25](#25-tables-drafted-in-memory-and-stores-2026-12-11)
- Your coding agent can set sm up: paste one block from the README and it installs sm, decides each finding, saves
  and judges the tables, and tries failures in a browser, asking you only for permission and product choices.
  [Chapter 26](#26-the-agent-sets-sm-up-2026-12-11)
- `sm record` runs a project's tests once, in a copy, and says which moves of each table they take and which move the
  code made that a table does not allow. Onboarding uses it to tell you which steps of each flow no test tries, and
  offers to write those tests. [Chapter 27](#27-recording-the-projects-own-tests-2026-12-12)
