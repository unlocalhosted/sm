# Recall of sm's bug rules on real fix commits

The precision bench (`bench/precision`) asks whether what sm reports is real. This folder asks the other question: of
the state bugs people actually fixed in real apps, how many would sm have reported before the fix? It also counts
which kinds of state bug those fixes were, and where the state lived, so we know which rules and frameworks to add
next. This is LLD 5 in `docs/lld/next-five.md` (section 6).

## Who labelled

One labeller, a model (Claude), marked `"by": "model"` in every label. There was no second person, so there is no
agreement figure (Cohen's kappa) for these labels, and none for the labels in `bench/precision` either. The fix
commits themselves are the independent evidence: a maintainer who fixed a stuck spinner judged it a bug without ever
seeing sm. The labeller decided only whether a commit fixed a state bug, which kind, and in which function. Treat the
counts as one careful reading, not as settled.

## How it works

1. `mine.mjs <repo>` takes two samples from a repository's history.
   - **By shape**: commits whose diff adds something one of sm's rules is about (`git log -G`), confirmed by parsing
     the file before and after. The function must already exist before the commit, it must set state and wait on
     something, and it must hold more of the construct after the commit than before:
     a `catch`/`finally` (or `.catch`/`.finally`) that puts state back (stuck-wait), an effect cleanup, abort or
     `cancelled` flag (effect-race), a `clearTimeout` next to a `setTimeout` (timer-overlap), an early return on a busy
     value or a `disabled`/`loading` prop on a control that acts (double-submit), a run-number or `aborted` test after
     an await (late-answer).
   - **By words**: commits whose message matches
     `race|stale|stuck|spinner|twice|double.?(click|submit)|loading forever|cancel|rollback|optimistic`, shuffled with a
     fixed seed, the first 100 that touch a source file (fewer when the history has fewer).
   Tests, stories, fixtures, `dist` and `.d.ts` files are left out.
2. A labeller reads each candidate's diff (`show.mjs` prints them) and writes `<repo>.fixes.json`.
3. `score.mjs <repo> <repo>.fixes.json` takes every label marked `state-bug`, writes the labelled file alone at `sha^`
   and at `sha` into a scratch folder with a minimal `.state/config.json`, and runs
   `sm check <file> --no-baseline --no-log --no-cache` on each. A fix is **found** when sm reports the label's rule in
   the labelled function before the fix, and **clean after** when it does not report it after. It also records any
   other bug rule sm reported in that function before the fix. Results go to `<repo>.results.json`.
4. `report.mjs` prints the tables below from all the label and result files.

The file is checked alone. Imports are missing, so whatever sm would learn from another file is lost. A function
name matches when it is equal, one contains the other (`Save` and `Save.onSave`), or the last names agree.

## Labels

```json
{ "sha": "…", "sample": "words | shape", "subject": "…", "file": "…", "fn": "…",
  "class": "…", "where": "…", "is": "state-bug | not", "by": "model", "note": "…" }
```

`is` is `state-bug` when the commit fixes a wrong value or order of values in client state that a person can hit: a
flag left on, an answer landing late, a value read from an old render, two steps in the wrong order. Features, refactors,
style, server-side behaviour, parsing and geometry are `not`, even when the message matched. A feature commit that
also removes a bug the old code clearly had (a list that spun forever when its fetch failed) is labelled a state bug.

`class`, matching sm's rule definitions in `docs/spec.md` (21, 21.1) where one exists:

| Class | Meaning |
| --- | --- |
| `stuck-wait` | a waiting value set before a request is not put back when the request fails |
| `effect-race` | an effect's request answers after its dependency changed (or after unmount), and the old answer lands |
| `late-answer` | a handler's answer lands after the person moved on or after a newer request, and overwrites |
| `double-submit` | the same action can run twice before the first finishes |
| `timer-overlap` | a second run starts a timer while the first one's timer is still set |
| `stale-read` | a decision on a state value after an await, or in a callback that runs later, sees an old value |
| `stale-closure` | a handler or callback uses a value captured at an earlier render (no await involved) |
| `order-race` | two steps run in the wrong order: acting before data is loaded, an event that already fired, two inits racing |
| `missing-reset` | state that should be cleared when the context changes (another document, a cancel) is kept |
| `fail-path` | a call fails and leaves state half changed, with no waiting value involved |
| `optimistic-no-rollback` | state changed before a call is not restored when the call fails |
| `timer-leak` | a timer outlives its component or its work and fires late |
| `other` | a state bug that fits none of the above (the note says what) |

`where`: `useState` (React state in a function component, including hooks built on it), `class` (a class
component's `setState` or a class's own fields), `reducer` (`useReducer`), `zustand`, `store` (Redux, MobX, Recoil,
Jotai, Apollo or React Query cache, an app's own observable store), `other` (refs, the DOM, module variables,
editor plugin state).

## Results

RESULTS

## Rerun

On a machine with the clones (the owner's server, `vm-agent`; clones are bare and shallow, `--shallow-since` as
below):

```sh
git clone --bare --single-branch --shallow-since=2021-01-01 https://github.com/outline/outline.git repos/outline
node bench/recall/mine.mjs repos/outline --since 2021-01-01 --paths app,shared --words 100 --seed 1 > outline.candidates.json
node bench/recall/show.mjs repos/outline outline.candidates.json words --subjects     # first pass
node bench/recall/show.mjs repos/outline outline.candidates.json shape --only 3,7      # diffs
node bench/recall/score.mjs repos/outline bench/recall/outline.fixes.json --out bench/recall/outline.results.json
node bench/recall/report.mjs
```

REPOS

The candidate files are in `candidates/`, so the labels can be checked against exactly what was sampled. After LLD 1
(facts from other files) the scorer should check out the whole tree at each commit instead of the file alone; that
was not done here.
