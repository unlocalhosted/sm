# How close a generated table is to the code

`sm init` and `sm sync` write a table for every machine `check` reports, and `sm draft` prints one for any value it is
pointed at. A table is worth something when its moves are the moves the code can make. This folder holds tables read
from code by hand, and the script that scores what sm writes against them.

## Labels

`<app>.edges.json` lists machines, each with the `from → to` pairs a person read from its code:

```json
{ "file": "apps/web/…/TwoFactorAuthSection.tsx", "owner": "TwoFactorAuthSection",
  "flags": ["disableModalOpen", "enableModalOpen", "enabled"],
  "edges": [["idle", "enableModalOpen"], ["enableModalOpen", "enabled"]], "note": "why, when it is not obvious" }
```

`owner` is the class, the component or hook, or `module`. A phase is named by `field`; booleans by `flags`, with
states named as sm names them (the flags that are true, in order; none is `idle`).

How a pair is judged real:

- A person can make that move happen, and it shows: two setter calls in one handler are one move, not two.
- A public method with no guard can be called in any state. A handler drawn only in some states runs only there.
- An answer lands in the state its wait started in. A late answer landing somewhere else is a bug to report
  (`sm/late-answer`, `sm prove`), not a move of the table. A second handler moving a *different* flag meanwhile is
  the usual run and counts.
- A write of the state the value already holds is no move.

The labels so far, all read on 2026-12-04:

| File | From | Tables |
|---|---|---|
| `fixtures.edges.json` | this repository's `test/fixtures` (root: the repository) | 26 |
| `calcom.edges.json` | cal.com at `ae027bb` | 3 |
| `twenty.edges.json` | Twenty at `b53f1832` | 1 |
| `socketio.edges.json` | socket.io at `6bc7358` | 1 |
| `nest.edges.json` | NestJS at `bf18b12` | 1 |
| `node.edges.json` | Node.js at `9873287` | 2 |

One person read them, and the fixtures are small, so read the numbers as a direction. The public apps are the
sparse clones `bench/precision/README.md` describes.

## Running it

```sh
node bench/tables/score-tables.mjs --show . bench/tables/fixtures.edges.json
node bench/tables/score-tables.mjs --show <clone of cal.com> bench/tables/calcom.edges.json
node bench/tables/hook-edits.mjs
```

`score-tables.mjs` copies the labelled files to a temporary root, runs the real CLI there (`sm sync`, then `sm draft`
for a labelled value `check` does not report), and prints edge precision (drafted pairs that are real) and recall
(real pairs that are drafted). Event names are ignored. `--bin <path to another bin.mjs>` scores another version;
`--show` lists each false and each lost pair.

`hook-edits.mjs` is the agent's view: five edits that each add one step to a labelled fixture machine, sent through
the edit hook after `sm init`. It counts the "now lets …" statements the hook makes and how many name a move the edit
added.

## Results (2026-12-04, draft precision)

"Before" is sm 0.13.1 (`67d87e2`), scored with `--bin` on the same labels.

| | Tables | Pairs drafted, before → after | Real among them | Labelled | Precision | Recall |
|---|---|---|---|---|---|---|
| Fixtures | 26 | 148 → 130 | 125 → 125 | 126 | 0.84 → 0.96 | 0.99 → 0.99 |
| cal.com | 3 | 39 → 19 | 12 → 12 | 13 | 0.31 → 0.63 | 0.92 → 0.92 |
| Twenty | 1 | 8 → 5 | 4 → 4 | 4 | 0.50 → 0.80 | 1.00 → 1.00 |
| socket.io | 1 | 6 → 6 | 5 → 5 | 5 | 0.83 → 0.83 | 1.00 → 1.00 |
| NestJS | 1 | 2 → 2 | 2 → 2 | 2 | 1.00 → 1.00 | 1.00 → 1.00 |
| Node.js | 2 | 14 → 15 | 10 → 10 | 12 | 0.71 → 0.67 | 0.83 → 0.83 |
| **All** | **34** | **217 → 177** | **158 → 158** | **162** | **0.73 → 0.89** | **0.98 → 0.98** |

No real pair was lost. The bar set for this work was precision 0.90 and recall 0.95; precision is just under it.

Edit hook, five single-step edits: 18 "now lets" statements of which 7 were true, before; 8 of which 8 are true, after.

What is still wrong, by cause:

- **A flag step is one run of writes.** A method that sets one flag, does something, then sets another is drafted as
  two moves through a combination nobody sees (`SigintWatchdog.start()`; a form that sets `success` and clears
  `loading` after one answer). This is the four lost pairs and most of the false ones on Node.js and cal.com.
- **A guard on data, not on the state.** `user?.twoFactorEnabled ? setDisableModalOpen(true) : setEnableModalOpen(true)`
  says nothing about which modal is already open.
- **A handler named inside another function** (`press` calls `get()` or `stop()` by the phase) stays wide.
