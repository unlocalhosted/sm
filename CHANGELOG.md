# Changelog

## Unreleased

- **`sm record`: which moves your tests take.** `sm record` runs your tests once, in a copy of the project with every
  table recorded, so your files are not touched. Tests in Node and pages driven by Playwright both send their steps.
  A saved table's recorder logs the values written, and sm reads each one as the table's move between the two states.
  `sm coverage` and `sm conform` read that recording by default. Onboarding gains a **tests** step: the agent asks to run
  the tests, settles each move the code made that a table lacks, then tells you which moves no test tries and offers to
  write those tests.
- **`sm onboard`: the setup run by your coding agent.** The README's setup is a block to paste into the agent. `sm
  onboard` gives it six steps (setup, sources, triage, tables, tests, faults), each with what to do, what to judge and the
  only questions to ask you, and checks each step from the files before it counts as done. The record is
  `.state/onboard.json`. `sm fault run` writes `.state/fault/last.json` so onboarding knows the plan was run as it is.
- **Tables are drafted in memory.** A value sm reads as a machine gets the table its code implies on every run, and
  the model checks it, so late answers are found with no table written. `sm init` writes the config, the baseline and
  the hooks; `--tables` saves tables as before. `sm/implicit-machine` is off by default (set it to `error` to require
  saved tables). On the learning app: the same bugs, 31 errors and 88 notes where there were 34 and 596.
- **Stores:** a MobX store's status written around an await is checked by the model even when only components read
  it; a Zustand action whose answer undoes another action's move is a late answer.
- **Fixes from neon's review of drafting in memory:**
  - A drafted machine's findings are keyed by the value in the code, not by an id the run picked, so two files never
    share a key and a new race is not hidden behind the baseline of another. Messages name the value
    (`ResetFlow().step`), and findings and `sm prove` point at its line.
  - `sm list`, `show`, `on`, `paths`, `reach`, `diff` and `contract` see drafted machines; the edit hook drafts the
    committed file, so it no longer blames an edit for a race that was there before.
  - `disabled={status === 'loading'}` turns that way out off as `disabled={loading}` does; where the model proves no
    answer lands late, the pattern's late-answer for the value is not reported.
  - Faster: only drafts with a request are model-checked (warm check on the learning app 1.9 s to 1.2 s), and
    `sm prove <saved id>` drafts nothing.
  - MobX: a write inside `runInAction` belongs to its method. Zustand: a guard is a
    read of the store's field from `get()`; one finding per action; a request that changes the server keeps the
    person waiting.
  - `sync` writes `generated.json` only where tables are kept; an old `.state/.gitignore` gets `models/`.
  - A value set to `null` or `undefined` has those as states of its drafted table, whatever it starts as.
  - From neon's second read: a proof clears a pattern late-answer only at a line where it saw an answer land, so a
    second request on the same value, or another component in the file, keeps its finding; a test of the state in a
    component's timer or answer callback no longer counts as a guard; Zustand guards must be read after the await,
    and `res.status` is not one; the edit hook honours `--no-prove` and `--prover`; `sm diff` works in a project
    below the repository's top; systems name saved tables only.
- **The cases neon's second read left open:**
  - MobX `flow` (a `flow(function* …)` property, a generator method of an observable class, `@flow`) is an async
    action that waits at each `yield`; a write inside `runInAction` before the await starts the wait, and the callback
    no longer makes a `try`'s `catch` look like a second request.
  - A test of the phase turns a way out off when it compares through a Zod enum member, a tagged object's tag, a whole
    number (`disabled={step === 1}`) or `null`, and only in the state it names when two states share one flight.
  - The edit hook and `sm diff` read the committed code beside the tables committed with it.
  - From neon's read of those: a callback is read in place only when it is synchronous with no `return`; a flag on one
    button and a test of the phase on another hold the same state; Spock turns a way out off as the other checkers
    do; MobX `flow` needs a MobX import and, in a `makeObservable` class, the `flow` annotation; `@flow.bound` and a
    module's `const load = flow(…)` are read; `in-file` mode reads no committed table.
  - MobX stores that answer with `.then` (also inside `runInAction` and through `action(…)`) are read as machines; a
    `return` inside `runInAction` goes on after the call; `if (this.status !== 'loading') return` after the request is
    not a stuck wait; no crash on a constructor overload; the edit hook reads the committed file beside its committed
    tables. On 41 labelled examples: 19 of 20 races found and no false alarms, where there were 6 and 3.

- **`sm check` works before `sm init`.** With no `.state/` it runs on the defaults `init` would choose and writes
  nothing, so the first run shows bugs. On the learning app, before its fixes, it listed 30 errors this way.
- **`sm init` lists what it found** (`found`, and a count per rule) before filing it in the baseline.
- **`sm check`'s JSON lists errors only.** Advice is counted in `summary.advice` and `adviceHidden`, and listed with
  `--advice`. On the learning app: 34 findings listed, not 630.
- **A rule's level in `.state/config.json`:** `"rules": { "sm/timer-handle": "advice" }` (`error`, `advice` or `off`).
- **`sm ignore <key> --why "<reason>"`** dismisses one finding, with its reason, in `.state/ignored.json`. A key `sm
  check` does not report is refused; `--remove` takes one back; `sm ignore` alone lists them.
- **Fixes from an outside review (neon) of the above, and two of our own:**
  - A turned-off button no longer hides a late answer that another way out still allows: a second button, a
    `useCallback`, an effect or timer, or the same function reached from a key handler. Each of these was missed.
  - A flag that drops between two waits, or is raised only on some paths, no longer counts as holding the button.
  - A test of the flag made before a wait no longer counts for a write after it.
  - The turned-off rule follows the waiting state, so after a timeout the way out is open again in the model.
  - Before `init`: `--root` is taken as given (it was replaced by the repository's top); a missing folder is
    `bad-root`; a stray baseline is not read; models go to a folder of the run's own, removed after it. `sm init
    --root /abs/path` no longer writes under this folder.
  - A file named outside the root is `outside-root`, not a quiet pass. `--staged` with nothing staged checks nothing,
    not the whole repository.
  - Rules: a misspelt rule name is refused with the nearest ones; the edit hook reads the committed file at the
    project's levels; turning `sm/stale-answer` off brings back the `sm/late-answer` it stood for; `sync` and
    `ignore` read every finding whatever the levels say (turning `sm/implicit-machine` off had made `sync` delete
    moved tables); a baselined error turned down to advice shows as advice.
  - Ignore: each dismissal keeps its line of code and follows it, through a rename and past a new finding of the same
    kind (which used to take its key and be hidden). An edited line brings the finding back. Duplicates are written
    once; `--remove` or `--why` with no key is `bad-args`; a malformed entry is `bad-config`; `--prover`,
    `--no-prove` and `--no-cache` reach the run that checks the key; a dismissed stale-answer takes its late-answer.
  - `init`'s `found` carries each finding's key, and says when it lists only the first 50.
  - Fewer false late-answer alarms: a turned-off button is now read as turned off when its flag comes down in the
    answer's own callback (`.finally(() => setLoading(false))`, or a promise chain with no `await`), when its click
    runs inside `startTransition` or an array method, and when `draft` named the request differently from its
    function (`handle_verify`).
- **A way out turned off while a request is out is not reported as a late answer.** When a request's function sets
  a flag before its wait and clears it after (`setLoading(true)` … `finally { setLoading(false) }`), and a button is
  drawn `disabled={loading}` or its handler starts with `if (loading) return`, `sm prove` no longer sends that
  button's click while the request is out. On the learning app this took away the one false stale-answer error, on
  its password-reset page. Spec 22.6.

## 0.16.1 (2026-12-11)

0.15.0 and 0.16.0 were tagged but not published to npm; their changes reach npm with this release.

- **Timer writes with no guard are one note per machine.** Writes from callbacks that run later (`setTimeout`, an
  answer's `.then`, a helper like `after(300, () => …)`) used to be one `source-unknown` note each. They are now one
  note per machine that lists each line, with key detail `later`. On the learning app: 495 notes became 296.
- **`sm/impure-updater`'s advice is one note per component,** and a sound played inside an updater is left alone:
  it plays twice only while developing.

## 0.16.0 (2026-12-11)

0.15.0 was tagged but never published to npm; its changes, listed below, reach npm with this release.

- **A test in an `else if` counts as a guard.** When the first branch of an `if` set the state, the test in the
  `else if` was read as stale, and its write was reported as having no guard. Each branch now reads the state as it
  was before the `if`, as a ternary's arms already did.
- **Drafts mark where the code ends.** A state that some write enters and nothing in the code leaves (a lesson's
  `complete`) is drafted as `final: true`, with a note saying so. Before, the graph checks reported it as a dead end
  and every state before it as a latch. A state whose name says something went wrong (`error`, `uploadFailed`,
  `timedOut`) is still left open, so a failure with no way out is still reported.
- **A phase whose start depends on something is drafted.** `useState(done ? 'laid' : 'predict')` was skipped with
  "its values are numbers". It is now drafted from the last arm, and the other is listed as open. A start sm cannot
  read at all now says that, instead of blaming numbers.
- **Tables hold numbered steps.** A step counted `0`, `1`, `2` gets a table whose states are `"0"`, `"1"`, `"2"`:
  `sm draft` writes it, `step + 1` and `s => s - 1` are read from each state the step can be in, and `step >= 2` is
  a test. Before, a numbered table written by hand was accepted and none of its writes were checked.
- **A handler called from another handler runs in its caller's state.** `onCorrect` drawn under
  `stage === 'predict'` calls `animate()`: `animate` leaves `predict`. sm stopped at the first call and drafted the
  write from every state, which made most of a lesson's states look like they could never get back.
- **New rule `sm/impure-updater`.** An updater (`setX(prev => …)`) that appends through another setter, dispatches,
  or starts a timer is an error: React runs updaters twice in StrictMode. One that plays a sound or calls a callback
  is advice. One that gives the same result twice (`Math.max`, a guarded append, a plain value) is not reported.
- **A late answer that changed the server is not dropped.** When the late request is `signIn`, `save`, a mutation or
  a `POST`, the `stale-answer` fix says to keep the person waiting while it is out, instead of ignoring the answer.
- **One "no way home" finding per machine,** naming every state that cannot get back. Its key detail is now `latch`.
- **A value that holds caption sentences is not a machine.**
- **`check --text` counts the advice it hides.** It said "no findings" when the JSON held advice. With `--advice` it
  lists advice; without, it says how many there are.
- **`sm`, `sm --help` and `sm help` list the commands; `sm --version` prints the version.**

## 0.15.0 (2026-12-10)

- **`sm prove` can run tla-ts or Spock.** `--prover tla-ts` or `--prover spock` (or `"prover"` in
  `.state/config.json`) checks the tables with that checker instead of everystate. Each is an optional peer
  dependency: install it to use it. If the one you name is missing, `prove`, `check` and `baseline` say so and stop;
  none falls back to another. On React Plumber's 61 checks, run with no saved verdicts, all three give the same
  verdicts, steps and state counts. A raw `tla` promise works only under everystate and tla-ts; under Spock, `check`
  reports it and names the other two. `sm conform` replays recorded runs with everystate only and refuses another
  `--prover`. `sm prove --no-cache` now checks again instead of reading saved verdicts.
- **Machines written with Zod or Effect.** sm now finds state kept as a tagged union (`{ status: 'uploading' }`,
  `{ _tag: 'Open' }`, `State.Open()`, also under a renamed constructor), as a `z.enum` value (`Stage.enum.review`),
  or in an Effect `Ref`, `SubscriptionRef` or `SynchronizedRef` held by a module or a class. It reads tag tests in
  `if`, `switch`, `$is`, `$match`, Effect's `Match.tag` and ts-pattern's `match(…).with(…)`; a write inside a
  match arm counts as made in the states that arm names. It reads a write of a `$match` result arm by arm, a
  `Ref.modify` updater's new state, and a class method written as `Effect.gen(this, …)` or `Effect.fn(…)(…)`. A
  `yield*` inside `Effect.gen` is a wait unless it only reads or writes a ref. A generated table for a tagged value
  records the tag in `binding.tag`, and `sync`, `reach` and `trace` follow it. Not read yet: a `Ref` made inside a
  function (`const s = yield* Ref.make(…)` in a service's `Effect.gen`), and `Ref.set(value)` written data-last.
  When one owner uses a name both for a ref's value and for something else, sm does not take that name as the
  value; the write it guards is drafted from every state, with a note saying so.
- **State names in sidecars can be spelled as the code spells them** (`Opening`, `unverified-email`).

## 0.14.1 (2026-12-07)

- **Three entry points for code that uses sm.** `@unlocalhosted/sm/states` reads a file's machines (`draftFile`,
  `readSidecar`, `reach`), `@unlocalhosted/sm/trace` records the steps they take (`instrument`), and
  `@unlocalhosted/sm/scrub` takes secrets out of recorded answers (`scrubRoute`, `scrubPlan`, `leaksIn` and the rest).
  These are the parts React Plumber uses, and they keep their names and shapes within a minor version.
- **Files inside `src/` can no longer be imported.** The package now lists what it exports, so an import such as
  `@unlocalhosted/sm/src/trace.mjs` fails with `ERR_PACKAGE_PATH_NOT_EXPORTED`. Use the entry points above. The `sm`
  command is unchanged.

## 0.14.0 (2026-12-07)

Upgrading redrafts every generated table once: run `sm sync` and commit `.state/`. Some findings will appear that were
not there before. They are real; `sm baseline write --allow-growth` accepts them as known.

- **`sm fault` waits for a real app.** A probe used to click within 3 s of load, so on a page that takes 7 s to draw
  it did not run. A step now waits 15 s (`stepTimeoutMs`). A probe can carry `ready`, a selector that means the page
  is drawn; without one, the first step waits until the page has asked for nothing for a second (up to 30 s).
- **A probe has its own page and its own place.** A probe can carry `url`, so one plan covers several pages, and
  `label`, `file` and `line`: a finding starts with the control's name and points at the probe's own line.
  A stuck control is named by its words (`the button "Saving..."`) and no longer by a chain of `div`s.
- **An app that retries is not called stuck.** `fail-once` used to fail every request, the app's retry included, and
  looked at the page 2.5 s later. It now fails each endpoint once and answers the next request, and the page is read
  only when no request is in flight and none has started for `quietMs` (1500 ms), up to `judgeMaxMs` (15 s). A control
  that is still busy is watched for `busyHoldMs` (now 6000 ms, was 2500). `"times": 3` on a probe fails the endpoint
  three times in a row, to show what the app does when its retries run out. Spec sections 23.4 and 23.10.
- **A page that is never quiet is still judged.** On a real app `sm fault` missed a button left disabled after its
  request failed twice. The app kept asking for an event stream the plan had no answer for, once a second, so the
  network never looked quiet and the stuck-busy check was skipped. Three kinds of request no longer hold the wait
  open: one that no route answers, one that has been out for 5 s or was out before the press (a stream, a long poll),
  and, after the press, one to an endpoint the page had already been asking for (its polling). The failed endpoint
  always counts, so a retry is still seen. A toast that counts down no longer delays the check either: after
  a failed request the page does not have to stop changing. `loadTimeoutMs` on a plan gives a slow dev server more
  than 30 s to load. Spec sections 23.4 and 23.11.
- **A fault that met no request is not a pass.** A plan with one answer missing drew an error page, the press sent
  nothing, and `sm fault run` said "no findings from 2 probes" with exit 0. That probe is now `not-run` with the
  reason (`no request met the fault: the steps sent no \`POST /graphql CreateOneTask\``) and the run exits 2. A page
  that throws an error before the first step is `not-run` too. So is a probe whose first faulted run showed
  something and whose second run could not be made (a slow load): it used to be dropped as a flake.
- **`sm fault` replays a GraphQL app.** Every request to `/graphql` used to be one endpoint with one answer, so a plan
  recorded on a real app drew the wrong data and crashed. An endpoint is now `POST /graphql CreateOneTask`. A route
  takes `"op"` (one operation) and `"vars"` (the variables a request must carry), and routes with the same match
  answer in order, one per request. A probe's `endpoint` can name one operation. A GraphQL `query` is no longer
  counted as a mutation, so pressing a button that only reads is not reported as a duplicate. Spec section 23.9.
- **A probe that did not run is no longer a pass.** When a probe's steps fail (a selector that is not there),
  its entry says `"status": "not-run"` with the reason and `sm fault run` exits 2. Before, it gave no findings and
  exit 0.
- **The scrubber keeps what the page reads.** It blanked any field whose name held `key`, `token` or `session`, and
  any long string: on a real recording that was 350 pagination cursors, 113 feature-flag keys and every
  `__typename`. Now a field is a secret only when its name says so outright (`password`, `accessToken`, `api_key`),
  and a long value only when it is random: UUIDs, hex ids, cursors and names are kept. Each email becomes its own
  `someone+<hex>@example.com`, the same one everywhere, so rows still join. `--check` on a scrubbed plan reports 0
  changes. A hex session id under a name like `session.id` is no longer blanked: name it `sessionId`.
- **`sm fault scrub` takes the secrets out of a fault plan.** A plan made from real answers (React Plumber's overlay
  can record one) loses its auth and cookie headers, the values of fields named like a secret, and anything that looks
  like a JWT, an API key, a private key or an email. What replaces a value has the same type, so the page still reads
  the answer. `--check` writes nothing and exits 1 when a plan is not safe to commit. Spec section 23.8.
- **`SM_CHROMIUM` picks the browser `sm fault` runs.** Set it to a Chromium's path on a machine that keeps a build
  other than the one Playwright downloaded.
- **`sm fault run` finds state bugs that only show when a request goes wrong.** It opens your built page in Chromium,
  answers every request from a plan you write (no backend, no database, no login), and breaks requests one way at a
  time: fail, answer late, answer out of order, press twice. It reports what the page then does that a normal run does
  not: a button stuck disabled, a failure nobody is told about, the same create or delete sent twice, an old answer
  drawn over a newer one, a crash. Each finding is confirmed by a second run and comes with a Playwright trace and a
  replay command (`sm fault replay`). On three real fixes from open-source apps that `sm check` misses, it reported
  all three before the fix and none after. Playwright is an optional peer dependency: `npm i -D playwright`. `sm check`
  does not load it. Spec section 23.
- **`sm/stuck-wait` reads the code real apps are written in.** Components behind `observer(…)`, `connect(…)(…)`,
  `with*(…)` and unnamed default exports are found, for every rule. A loading flag in a MobX store class, a Zustand
  `set({…})` or `this.setState({…})` is checked, as is a wait put back only in a `.then` with no `.catch`, only in
  the `catch`, past an early return, or in one branch of an if/else, and a request kept in a field that is never
  cleared. Of 13 real stuck-wait fixes mined from open-source apps it now reports 8 before the fix (was 2); of 8 new
  findings on seven public apps, 6 are real. Eight earlier findings that were false alarms are gone.
- **`sm/double-submit` finds the shapes people fix.** A mutation hook (`useMutation` of TanStack Query, tRPC and
  Apollo, `useSWRMutation`, a generated `use…Mutation`) that creates or deletes, fired from a button, a dialog's
  confirm or a form, is reported when its pending flag stops nothing. Handlers are read from `onConfirm`, `onAction`,
  `onPress` and `<Form handleSubmit>` too, and through `form.handleSubmit(onSave)`. A validation return, `setError(null)`,
  `disabled={!name}` and a disabled field inside the form no longer count as stopping a second press. Of 13 real
  double-submit fixes mined from open-source apps it now reports 5 before the fix (was 0), and none after.
- **`sm/stale-closure` reads more ways of writing the same mistake.** A setter after a wait is now also reported when
  the old value goes through a local first (`const next = [...items, x]; setItems(next)`), is flipped
  (`setOpen(!open)`) or copied (`new Set(picked)`), in a listener an effect adds once (`addEventListener`,
  `.subscribe`, `.on`), in a class that took the value from `this.state` before the wait, and in a Zustand action
  that took it from `get()` before the wait. On seven public apps this adds 7 findings: the 4 in function components
  and hooks are real; the 3 in classes read `this.state` at the moment of the call and are not, so that form is
  advice (`class:<state>`). The error-level shape now stands at 14 real of 16 read.
- **New rule `sm/timer-leak`**, advice: an interval an effect starts and its cleanup does not clear, a `setTimeout`
  loop that survives the cleanup, a delayed spinner whose timer is not cleared on every way out, and a timer kept in
  a ref that no cleanup clears. It reports 2 of the 3 mined timer fixes before the fix and none after (the third
  commit is not a fix). On seven public apps it reports 5 findings, 2 of them real. It stays advice until a shape is
  real three times in four on ten findings.
- **New rule `sm/not-observed`**, advice: a component that reads an observable field of a MobX store while it renders
  and is not wrapped in `observer(…)`, so it keeps the first value. The store's fields are read from its class,
  through the hook or import that leads to it. On seven public apps it reports 14 findings (Outline 10, Plane 4), 3 of
  them real; it reports none of the mined fixes. Two more store rules were written and are not shipped, because they
  found nothing real on those apps and none of the mined fixes: a TanStack Query `onMutate` with no rollback (0
  findings; all 6 optimistic mutations there roll back) and a Redux thunk with no failure action (0 findings).
- Known clients: tRPC's `mutateAsync` (its hooks wrap TanStack Query's, so it throws on an error). Apollo's
  `useMutation` function stays out: no page of its docs says what its promise does on an error.
- A finding in a component written as an arrow with no state of its own is now keyed `module.<Name>` (was `module`),
  as a function component already was. Such findings show once as new: `sm baseline write --allow-growth`.
- **Calls into other files.** `sm/stuck-wait` and `sm/double-submit` read what an awaited function does, through
  imports, barrels, tsconfig paths, workspace packages, CommonJS and what a hook returns, up to three files away. A
  helper that catches its own failure is no longer reported; one that fetches without a catch is, whatever its name.
  When the reason is in another file the message says where, and the finding carries `evidence`.
- **Known clients**, each from the library's own docs: fetch, axios, ky, got, graphql-request, Apollo's lazy query and
  client, TanStack Query's `mutateAsync`, supabase-js and `node:fs/promises`. For anything else, list it under the new
  `calls` key in `.state/config.json` (`request`, `byValue`, `safe`, `change`).
- **Tables hold only the moves the code can make.** A handler drawn under a test of the state is a move from that
  state only; a write after an await is a move from where the wait began (`lands-late` in `open`); a flag step only
  from the combinations its guards allow. On 34 hand-read tables, 89% of drafted moves are real (was 73%), and 98% of
  real moves are found (unchanged). The edit hook's "now lets" lines went from 7 true of 18 to 8 of 8 on five sample
  edits.
- **`sm prove` runs after `init`.** A state an awaited answer comes home to gets a flight, so generated tables are
  checked instead of skipped. A late answer the code lets land is reported as `sm/stale-answer` at the line that
  writes it, with the steps and a fix in the code (a run number, or abort). It replaces `sm/late-answer` for the same
  field.
- **Findings on the pull request.** `sm check --format github` writes annotations on the changed lines (10 errors per
  step, then a note with the count); `--format sarif` writes SARIF 2.1.0 for code scanning. `--text` still works.
- `sm sync --check` says what to do when it fails, also as `--format github`. `sm diff <ref> --text` describes in words
  what a change did to each table, for a job summary. `sm init` names the source folders it left out and writes a
  workflow that uses all three.
- The cache reads a file again when a helper, tsconfig or package.json its findings stood on changed.
- **Three new bug checks**, built from real fixes mined from open-source apps:
  - `sm/stale-closure` (error): after an await or in a timer, a setter rebuilds a list or object from the value
    captured before the wait (`setTodos(todos.filter(…))`), so a change made meanwhile is lost. 10 of 12 findings on
    seven public apps were real. A plain read of state after a wait is advice.
  - `sm/copied-once` (advice): a request's data is copied into state or form defaults before it has loaded, and nothing
    puts it back when it arrives.
  - `sm/not-ready` (advice): an async step is started without waiting, and the same function then reads what it
    sets. It finds nothing on the public apps yet; the real races of this kind read the result from another file.
- **Following state across files.** sm now indexes where each component is rendered (props passed, `key`, the
  condition it is mounted under) and records which fields a method sets after it waits, through imports, typed
  fields and parent classes. `sm/not-ready` follows a step on another object in another file. Findings about props
  that cross files are off by default (`SM_EXPERIMENTAL=props`): on seven public apps none of 27 read was a real bug.

- **Four gaps from the outside review, measured before they were given a level.** `sm/late-answer` now also reports
  one search, load or input handler that can run twice with nothing to tell its answers apart (no run number, no
  abort, no busy check), in a component or a store class. It reports all 3 mined late-answer fixes before the fix
  (was 0 of 3) and none after. It is advice: of 15 findings read on seven public apps, 5 are surely real and 6 more
  are real only when the page is switched while a request is out. `sm/effect-race` no longer goes quiet when the
  effect's cleanup only clears a timer or removes a listener (3 new findings, advice). `sm/stuck-wait` reports a busy
  value that a handler sets before a request and nothing sets back (1 new finding and 1 more mined fix, advice).
  `sm/double-submit` needs a call that looks like a request when it cannot read the called function: 6 findings are
  gone, 5 of them false alarms on work done in the page (`generateAppleSecretKey`, `getCroppedImg`, two settings
  loads). No mined fix that was found before is lost.

## 0.13.1 (2026-12-04)

- **Fixed: `sm init` hid real bugs.** A generated table switched off `sm/stuck-wait` on a class's flags and
  `sm/late-answer` on a component's state, deferring to table checks that only run when a table names a token, which a
  generated table never does. After `init`, a stuck flag was no longer reported at all. Both checks now run on state a
  generated table binds (late-answer still defers to a table with a token).
- `sm/stuck-wait` no longer reports an early return on a check that this run was replaced (`if (this.#flight !==
  flight) return`): a newer run owns the value. A return on a cancel flag still counts: nothing takes over.

## 0.13.0 (2026-12-03)

- **`sm init`**: onboard a repository without editing its code. Writes `.state/` only: a config for the source folders it
  finds, a generated table for each real machine, today's findings as the baseline, and the hook scripts. `--claude`,
  `--git` and `--ci` wire them, never over a file that is there.
- **`sm sync`**: generated tables follow the code: drafted for a new machine, bound again when the code is renamed or
  moved, redrafted when it changes (unless a person edited the table), removed with their code (an edited one is kept
  and reported). `--staged --stage` for a pre-commit hook, `--check` for CI.
- **The edit hook** syncs the edited file, then blocks only on the findings that edit brought, measured against the file
  as committed, in a few lines of text instead of the full JSON. Findings that were already there are counted, not
  listed. A failure of sm never blocks an edit or a commit.
- **`sm check --text`**: the same short form, for people and CI logs.
- The baseline follows a file that moved; graph checks on a generated table nobody edited are advice, not errors; the
  behaviour summary reads the sidecars as committed (it called every sidecar machine new).

## 0.12.0 (2026-12-03)

- **Only real machines**: `sm check` reports a React value as a machine with no table only when what it becomes next
  depends on what it is now: a write under a test of the value itself, or a step after an await or a timer that the
  same function started. A tab bar, a radio choice and a value copied from data are no longer reported; booleans are
  joined only when one handler moves them, not when one condition reads them. On Twenty and cal.com, precision on
  hand-labelled findings went from 0.20 and 0.36 to 1.00, with every labelled machine still found. `sm draft` drafts as
  before. Spec 18.3; the labels and scoring scripts are in `bench/precision`.
- **Bugs with no table** (spec 21): `sm/stuck-wait` (a value set before a request and put back only when it succeeds),
  `sm/late-answer` (a cancel undone by the answer that lands after it), `sm/effect-race` (an effect's older answer
  landing last) and `sm/timer-overlap` (a second click cut short by the first timer). A busy flag held across an await
  is no longer a machine finding; it is read by `sm/stuck-wait`, which says what goes wrong.
- **`sm/stale-read`** is reported only when another handler can change the value while the work waits.
- **`sm/listener-pair`** leaves alone a listener added at a module's top level, which lives as long as the page.
- **Server code**: `sm/stuck-wait` reads a class's flags (`this.running` set before a request and cleared only on
  success, or skipped by an early `return`); a class's phases and flags pass the same history test as React's. Tried on
  Node, Bun, Next.js, NestJS, socket.io, Fastify, Excalidraw and VS Code.
- **`sm/double-submit`**: a button that creates something, with nothing that stops a second press.
- **Stores**: `useAtom`-style pairs and a value hook beside its setter hook are read as state.
- **CommonJS**: a `.js` file with a top-level `return` is parsed.
- **README**: how often it is right on twelve codebases, and how it compares with everystate, XState and Spock.

## 0.11.0 (2026-12-02)

- **`singles`, for tools that show states**: `draftFile(file, text, mode, taken, sidecars, { singles: true })` drafts
  a React component's one boolean (set true and false from two or more places, read in a condition) as a two-state
  table. A copy button's `copied` becomes Idle and Copied. The lint never asks for it, so `sm check` reports nothing
  new for a lone toggle.
- **A phase written through a condition or an updater** is found and drafted: `setTheme(t => t === 'dark' ? 'light' :
  'dark')` writes both strings, and a start of `null` (read from storage on mount) is no state of its own. `sm check`
  can now report such a field as a machine without a table, as it does a phase written with plain strings.

## 0.10.0 (2026-11-30)

- **`sm reach <machine…>`**: the way into every state of a machine, as things a driver can do in the running app: for
  each step, the element whose handler makes it (placed where a plumber stamp points), what it waits on and whether its
  answer or its failure leads on, and a timer. Phase and flag machines; handlers followed through calls, through
  objects spread on an element, and into child components; what each element needs to be on the page; every action of
  the component with what it writes.
- **Recording sidecar-bound machines**: `instrument()` takes `sidecars` and records each write of a bound field (a
  React setter, `r.current = …`), so a driver knows the state a component is really in. `conform` leaves these out.
- **Fixed**: the recorder's posts use keepalive only as the page goes; on an https page they failed and showed as a
  console error.

## 0.9.0 (2026-11-30)

- **`sm coverage <runs…>`**: per machine, the edges recorded runs took and by which tests, the edges none took, steps off
  the table; per test, the edges only it takes.
- **`sm affected <ref> <runs…>`**: the test files to run for a change: tests that drove a changed machine or loaded a
  changed module (from load records), changed tests, or every test when the change reaches code the runs say nothing
  about.
- **`sm contract <file>`** and `contract --hook`: what a file's machines may do, for an agent before it edits.
  `check --hook` also says what an edit changed in behaviour against HEAD.
- **`prove`**: a broken promise carries `reproduce`, the counterexample as calls on the owner's methods in order.

## 0.8.0 (2026-11-30)

The first published release. Earlier version numbers were used only inside React Plumber, where `sm` was built.

What it does:

- **Tables.** A machine is declared as plain data: a `/** @machine */` object literal in its own file, or a sidecar in
  `.state/machines/<id>.json` bound to code that was not changed for it. Several machines may share an owner, each on
  its own fields, and a function's own `let`s can be an owner.
- **`check`.** Thirty-two format rules (twenty for in-file tables, nine for sidecars, three for owners with several
  machines), five graph checks (a state nothing reaches, a state with no way out, a latch with
  no way home, a cancel event a state doesn't decide, a flight that can never land) and lint rules for common state
  bugs: a phase written outside its one writer, an unknown event, an answer landing after the state moved on, a drag
  without `pointercancel`, a window listener never removed, a timer handle dropped. Each finding has a file, a line and
  one fix.
- **State with no table blocks.** A string phase, steering booleans, a busy flag held across an `await`, numbered
  phases and flags kept in an object are found and reported as `sm/implicit-machine`.
- **Questions as JSON.** `list`, `show`, `on`, `paths` and `gaps` answer the same way for the same input, with
  documented exit codes.
- **Promises and systems.** A table can promise that its answers are taken, its waits end, its flights run one at a
  time, or a TLA+ property. Machines that act on each other are joined in `.state/systems/<id>.json` with `then`,
  `only` and `unless` links, and a system can promise that some of their states are `never` held at once. `prove`
  model-checks them with everystate and caches each verdict until the model changes.
- **Recorded runs.** `instrument()` in `src/trace.mjs` adds one call beside each machine's single assignment,
  without moving a line. `conform` checks the recorded steps against the tables and names the link or edge a
  differing step broke.
- **React.** `useState` state and refs holding a literal are fields (`setX(v)` writes, `r.current` reads). Machines
  with no table are found in components and custom hooks; booleans count as one machine only when something joins them.
  Sidecars bind a component's state (`binding.function`), and setter calls, updaters and ref tokens are checked like any
  write. `sm/stale-read` reports a decision on state after an `await` or in a timer or promise callback.
- **`prove` on sidecars.** It read a sidecar-bound machine's answers only from send calls (it has none), so the model got
  no answers and passed with nothing checked. It reads the machine's writes now.
- **`sm draft`.** Writes the sidecar a machine's code already implies, with no LLM: states, the start, each transition a
  guard pins down, and an `open` list of what only a person can decide. `--write` never overwrites a file.
- **Adopting it.** `check --hook` runs as Claude Code's post-edit hook. `baseline write` records today's findings so
  only new ones fail. `diff <ref>` lists the machines that changed since a commit.

It reads state kept in a class's fields, a function's own `let`s, and React's `useState` and refs. State kept in a
reducer (`useReducer`), a store or a ref holding an object is not read yet.

Needs Node 22 or later. Other known limits are listed under **Open gaps** in the repository's `docs/journey.md`. The
main ones are that a write is not followed through two method calls, and that a link no recorded run reaches is
still only a claim.
