<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/unlocalhosted/sm/master/docs/readme/head-dark.png">
    <img src="https://raw.githubusercontent.com/unlocalhosted/sm/master/docs/readme/head-light.png" width="840" alt="sm: finds the state bugs in your code. it tries every order of events. Install command: npm i -D @unlocalhosted/sm. A tree of eight orders of events from start where seven end in a tick and one, traced in red through notice.show, upload.send and upload.cancel, ends broken.">
  </picture>
</p>

# sm

**sm finds every implicit state machine in your code.**

Most apps have small state machines living in `useState` hooks and class fields, or split across a couple of booleans: a form going from idle to sending to sent, or a socket that opens and closes. Almost nobody writes them down, and a lot of bugs come from missed transitions: a save button stays disabled after a request fails, a cancelled load is overwritten when the response lands, a second click creates two records, or a search displays results for an earlier query.

sm parses your TypeScript and JavaScript files to extract these machines into JSON tables under `.state/`, and checks the code for state bugs. Static checks do not run your app or call an LLM, and sm never edits your source files.

## How it works

```text
your code ──read──▶ machines it finds ──write──▶ .state/machines/*.json ──▶ sm prove: every order of events tried
    │                                                                 │
    └──────────────────────── sm check: the bugs, with a fix ◀──────────┘
```

1. sm parses your files and looks for values whose next state depends on their current state. A wizard's step counts; a tab bar does not, because any tab can follow any other.
2. Each machine gets a JSON table in `.state/machines/` listing its states and the events that move between them.
3. `sm check` compares the code against its table and runs the bug checks below, including on state that has no table.
4. `sm prove` uses [everystate](https://www.npmjs.com/package/everystate) to test every order of events against the tables and print the exact steps that let a late answer land or break a promise you added (such as "the notice only shows while sending"). To run [tla-ts](https://github.com/aidenybai/tla-ts) or [Spock](https://spock.leostera.dev/) instead, install it and pass `--prover tla-ts` or `--prover spock`, or set `"prover"` in `.state/config.json`. All three give the same verdicts on the same tables, except that Spock cannot read a promise written as raw TLA+.

sm also finds machines written with Zod or Effect: a union tagged on `status`, `_tag` or `type`, a `z.enum` value, an Effect tagged enum, or a value kept in an Effect `Ref` that a module or a class holds (a `Ref` made inside a function is not read yet). It reads them; it never changes your code.

## Setup

To see what it finds first, run a check in your repository. Before `init` it uses the same defaults and writes nothing:

```sh
npx @unlocalhosted/sm check --text   # Node 22 or newer
```

Without tables it runs the checks that need none; `init` adds the tables, and with them the checks that try every order
of events. To set it up:

```sh
npm install --save-dev @unlocalhosted/sm
npx sm init --claude --git --ci
```

Commit the `.state/` folder that `init` creates. `init` finds your source folders and writes a table for each machine it detects under `.state/machines/`. It also saves existing findings in `.state/baseline.json` so only new findings fail from then on.

- `--claude`: merges hooks into `.claude/settings.json` so reads hand the agent that file's machine contract (`sm contract --hook`), and edits sync that file's tables and report only findings the edit introduced (`sm check --hook`).
- `--git`: installs a pre-commit hook that syncs and stages tables for staged files and blocks the commit on new error findings.
- `--ci`: writes `.github/workflows/sm.yml` to fail pull requests when tables are out of date or new findings appear, annotating each new finding on its line and summarizing changed tables.

`init` lists the errors it found (`found` in its output) before it files them in the baseline. `init` never overwrites an existing file. If your repo already has a pre-commit hook or uses husky or lefthook, `init` prints `sh .state/hooks/pre-commit` for you to add yourself.

When a finding is not a bug in your code, dismiss it with the reason, which stays beside its key in `.state/ignored.json`:

```sh
sm ignore '<key from sm check --advice>' --why "the timer only resets a colour"
sm ignore                    # the list; --remove <key> brings one back
```

To change a rule for the whole project, set its level in `.state/config.json`: `"rules": { "sm/timer-handle": "advice" }`, where a level is `error`, `advice` or `off`.

## What it checks

| Rule | What goes wrong |
| --- | --- |
| `sm/stuck-wait` | A request fails or returns early and a loading flag stays set, leaving the button disabled or the work stuck |
| `sm/late-answer` | You press Cancel while a request is in flight, and the response lands anyway and undoes it |
| `sm/effect-race` | A dependency changes while an effect's request is out, and the older answer arrives last and wins |
| `sm/timer-overlap` | You click Copy twice within the delay, and the first timer clears "Copied" early |
| `sm/double-submit` | You press Create twice before it answers, and get two records |
| `sm/stale-closure` | After an await or timer, a setter computes the next value from state captured in an earlier render and overwrites changes made meanwhile |
| `sm/implicit-machine` | A value that acts like a machine has no table yet (`init` and `sync` write one when they can read its states; numbered steps need names first) |

Four more rules run by default as advice (included in JSON and SARIF output without failing `sm check`): `sm/copied-once` flags request data copied into `useState` or `useForm` `defaultValues` before it has loaded, `sm/not-ready` flags code that reads a field right after starting an unawaited async step that sets it, `sm/timer-leak` flags intervals or timers left running past cleanup, and `sm/not-observed` flags a component reading a MobX observable during render without `observer(...)`.

## For agents

Every command answers in JSON, and every finding includes a `fix` field. `sm check` lists the errors; advice is counted in `summary.advice` and listed with `--advice`.

```sh
sm check [files…]          # findings for these files, or the whole repo
sm check --text            # the same, as short text
sm sync [files…]           # bring the tables in .state/machines/ up to date with the code
sm contract <file>         # what the machines in a file may do, before you edit it
sm prove [machine…]        # try every order of events against the tables
sm draft <file>            # the table a file's code implies, to read or edit
```

With the `--claude` hook installed, the agent does not need to run commands itself. After each edit it receives a short report covering only what that edit introduced:

```text
Your edit to src/Checkout.tsx brought 1 finding:

src/Checkout.tsx:42  stuck-wait
  `Checkout().paying` is set to `true` before the await on line 44 and put back only when it succeeds: if `pay(…)` fails, `paying` stays `true` until the component remounts.
  Fix: Put it back in a `finally`: `try { await … } finally { setPaying(false) }`, or in the `catch` as well.
```

Generated tables follow code changes automatically. When a component is renamed or a step is added, `sm sync` updates its table. If someone edits a table by hand, sm leaves its contents alone and only rebinds it if the code moves.

## Runtime fault testing (`sm fault`)

Some state bugs only appear when a request fails, answers late, arrives out of order, or is sent twice, and static analysis misses most of them. `sm fault run` opens your built page in Chromium, answers every request from a local JSON plan (`.state/fault/plan.json` by default) with no backend or login, and injects one fault at a time (`fail-once`, `slow`, `reverse-order`, `double-trigger`). It compares each faulted run against a normal run, confirms findings on a second run, and reports controls stuck disabled or busy, unhandled failures the page does not show, duplicate mutations, stale answers drawn over newer ones, and crashes.

Playwright is an optional peer dependency (`npm install --save-dev playwright`) that `sm check` never loads. Each finding writes a Playwright trace and a `sm fault replay` command, and `sm fault scrub` removes auth headers, secret fields, tokens, and emails from recorded plans before you commit them. On three real open-source fixes that `sm check` misses, `sm fault run` reported all three before the fix and none after.

## Compared with other tools

| | sm | everystate | XState | Spock |
| --- | --- | --- | --- | --- |
| What it is | static checker for state in existing code | TLA+ model checker | runtime library for state machines | model checker with its own language |
| You write | nothing to start | a TLA+ spec | machines in XState's API | a `.spock` model |
| Reads existing code | yes | no | no | no |
| Finds unwritten machines | yes | no | no | no |
| Finds bugs without a model | yes | no | no | no |
| Tries every order of events | yes, via everystate, tla-ts or Spock | yes | no | yes |
| Runs inside your app | no | no | yes | no |

XState is for writing state machines explicitly in your app, while everystate and Spock verify models written by hand. sm starts from existing code to find the machines already in it, and calls everystate (or tla-ts or Spock, if you choose one) when you run `sm prove`.

## Accuracy and limits

Tested on twelve codebases, including VS Code, Twenty, cal.com, Next.js, Node, and Bun. Of the machines sm reports, 91% are real, and of the bug reports that could be checked by hand, 25 of 32 are real. On VS Code (8,485 files), the edit hook takes 1.3 seconds; on most codebases it takes under half a second.

It works best on React components and TypeScript classes. To decide whether an awaited call can fail, sm reads the called function up to three files away and knows common clients such as fetch, axios, ky, and Supabase. For a client it cannot read, list it under `calls` in `.state/config.json`.

It still misses many state bugs. Across 26 real stuck-spinner and double-submit fixes mined from six open-source apps, sm flags 13 before the fix and none after. Other kinds of state bugs, such as order races and missing resets, mostly depend on code in other files or on what the author meant, and sm rarely catches them.

The full numbers and every rule are in [`docs/details.md`](docs/details.md) and [`docs/spec.md`](docs/spec.md).
