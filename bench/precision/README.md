# Precision of sm's findings on real apps

A finding is worth something only when a person would agree with it. This folder holds hand labels for what `sm check`
reports on real apps, and the two scripts that score a run against them. The labels were made by reading each
finding's code; they are judgements, and the reason for each kind of call is below.

## The apps

| App | What it is | Files read | Used to tune sm before 2026-12-03 |
|---|---|---|---|
| Twenty | open-source CRM, `packages/twenty-front/src` at `b53f1832` | 6,654 | no |
| cal.com | open-source scheduling, `apps/web`, `packages/features`, `packages/ui` at `ae027bb` | 1,782 | no |
| algorecall | the owner's lessons app (private) | 3,677 | no |
| crafting-ui | the owner's site (private) | 635 | yes (spec 18) |

Added the same day, for server code and more front ends (sparse clones on vm-agent, tests and examples left out):
Node.js `lib/` (`9873287`), Bun `src/js` (`eb788fcf`), Next.js `packages/next/src` (`822a20a8`), NestJS `packages`
(`bf18b12`), socket.io `packages` (`6bc7358`), Fastify (`a319fa2`), Excalidraw `packages` (`548eff0`), VS Code
`src/vs/base` and `src/vs/platform` (`cac5153`). VS Code's 40 findings are labelled from a random sample of 18 and every
finding the later rules added.

Only the public apps' labels are kept here (`*.machines.json`, `*.bugs.json`); the private apps' labels stay on the
owner's machine. Tests, stories and generated files are left out of the sources.

## Label definitions

**Machines** (`sm/implicit-machine`): `machine` when what the value becomes next depends on what it is now (a lesson's
steps, a copy button that returns to idle, a form's sending and sent), `not` when it does not (a tab bar, a radio
choice, a value copied from data or measured, two flags only read together). Changed after a second look, each for the
reason given: hover and press on an icon (`not`: two values side by side, like the fixture's `Pointer`); a page phase
set from the scroll position (`not`: it follows data); a player's sound armed once per play, a progress pair
(impossible, then possible again) and a wrong answer cleared after 1.5 s (`machine`: each has an order).

**Bugs** (spec 21 and `sm/stale-read`): `bug` when a person can cause the order of events the message names and see the
result; `not` when they cannot (a local validation whose promises resolve in order); `unsure` when it turns on whether a
library call can fail (Apollo's lazy query), left out of the share.

## Results (2026-12-03)

| | Twenty | cal.com | algorecall | crafting-ui |
|---|---|---|---|---|
| Machine findings before → after | 30 → 2 | 17 → 5 | 670 → 566 | 26 → 20 |
| Precision on labelled machine findings, before → after | 0.20 → 1.00 | 0.36 → 1.00 | 0.88 → 0.98 | 0.73 → 0.95 |
| Labelled machines still found | 2 of 2 | 5 of 5 | 51 of 52 | 19 of 19 |
| Bug findings: real / not / unsure | 5 / 0 / 1 | 3 / 2 / 0 | 0 | 7 / 0 / 0 |
| `sm check` time, no cache | 2.8 s | 1.5 s | 13 s | 1.3 s |

Both columns are scored against the same final labels. algorecall's labels are 34 findings from two random samples of
the old run and 25 from a random sample of the new one (24 real, 1 not), so its "before" leans high; 514 of its new
findings carry no label.

## Running it

Copy an app's sources somewhere with a `.state/config.json` (`{ "schema": 1, "mode": "both", "include": ["**/*.ts",
"**/*.tsx"], "exclude": ["**/*.d.ts"] }`), then:

```sh
sm check --root <app> --no-cache --no-log --no-baseline > run.json
node bench/precision/score.mjs run.json bench/precision/twenty.machines.json
node bench/precision/score-bugs.mjs run.json bench/precision/twenty.bugs.json
```

`score.mjs` prints the machines kept, the false ones still reported, and (with `SHOW=1`) the findings no label covers;
`make-labels.mjs` adds labels to a file from a run.
