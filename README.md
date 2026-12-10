<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/unlocalhosted/sm/master/docs/readme/head-dark.png">
    <img src="https://raw.githubusercontent.com/unlocalhosted/sm/master/docs/readme/head-light.png" width="840" alt="sm finds the state bugs in your code. A tree of eight orders of events from start: seven end in a tick, and one, traced in red through notice.show, upload.send and upload.cancel, ends broken.">
  </picture>
</p>

# sm

sm finds the state machines in your code and the bugs in them.

A state machine is a value that moves between a few known states: a form that goes from idle to sending to sent, a
wizard's steps, a socket that opens and closes. Most apps have many of them, and almost nobody writes them down. They
live in a `useState`, a class field or a couple of booleans.

A lot of bugs come from them. The save button stays disabled after a request fails. You press Cancel and the answer
comes back anyway. A second click creates two records. A search shows results for what you typed before.

sm reads your code, finds these machines, writes each one down as a small table, and reports which of these bugs your
code has. It reads the code without running your app, and it uses no LLM. It never edits your code; everything it
writes goes in a `.state/` folder.

## From your code to a report

```text
your code ──read──▶ machines it finds ──write──▶ .state/machines/*.json ──▶ sm prove: every order of events tried
    │                                                                 │
    └──────────────────────── sm check: the bugs, with a fix ◀──────────┘
```

1. sm parses your files and looks for values whose next state depends on their current one. A wizard's step counts. A
   tab bar doesn't, because any tab can follow any tab.
2. Each machine gets a small JSON table beside your code, listing its states and the events that move it from one to
   the next.
3. `sm check` compares the code with its table and looks for the bugs listed below. Finding bugs needs no table.
4. You can add a promise to a table, such as "the notice only shows while sending". `sm prove` then tries every order
   of events against it (clicks, answers, cancels) and shows the steps that break it.

## Set up

```sh
npm install --save-dev @unlocalhosted/sm   # Node 22 or newer
npx sm init --claude --git --ci
```

Commit the `.state/` folder that `init` writes. `init` finds your source folders, writes a table for each machine it
finds, and records today's findings as known, so only new ones fail from now on. The three flags set up the three
places sm runs:

- `--claude`: after each edit an agent makes, sm checks that file and tells the agent what the edit broke.
- `--git`: before each commit, sm updates the tables for the staged files and adds them to the commit.
- `--ci`: on each pull request, sm fails if the tables are out of date or there are new findings, and puts each new
  finding on its line in the pull request.

`init` doesn't overwrite a file that's already there. If your repo uses husky or lefthook, it prints the line to add
instead.

## Bugs it reports

| Rule | What a person sees |
| --- | --- |
| `sm/stuck-wait` | A request fails and the button stays disabled, or the spinner keeps spinning |
| `sm/late-answer` | You press Cancel, and the answer lands anyway and undoes it |
| `sm/effect-race` | You type a new search, and the results for the old one arrive last and win |
| `sm/timer-overlap` | You click Copy twice, and "Copied" disappears early |
| `sm/double-submit` | You press Create twice before it answers, and get two records |
| `sm/implicit-machine` | A value that acts like a machine has no table yet (`init` and `sync` write one) |

Once a machine has a table, `sm prove` tries every order of events against it with
[everystate](https://www.npmjs.com/package/everystate) and shows the exact steps that break it.

## Using it from an agent

Every command answers in JSON, and every finding comes with a `fix`.

```sh
sm check [files…]          # findings for these files, or the whole repo
sm check --text            # the same, as short text
sm sync [files…]           # bring the tables in .state/machines/ up to date with the code
sm contract <file>         # what the machines in a file may do, before you edit it
sm prove [machine…]        # try every order of events against the tables
sm draft <file>            # the table a file's code implies, to read or edit
```

With the `--claude` hook installed, the agent doesn't need to run anything. After each edit it gets a few lines like
these, only for what that edit introduced:

```text
Your edit to src/Checkout.tsx brought 1 finding:

src/Checkout.tsx:42  stuck-wait
  `Checkout().paying` is set to `true` before the await on line 44 and put back only when it succeeds: if `pay(…)` fails, `paying` stays `true` until the component remounts.
  Fix: Put it back in a `finally`: `try { await … } finally { setPaying(false) }`, or in the `catch` as well.
```

sm updates the tables as the code changes. When an agent renames a component or adds a step, its table follows. If a
person has edited a table, sm leaves what they wrote alone.

## Compared with other tools

| | sm | everystate | XState | Spock |
| --- | --- | --- | --- | --- |
| What it is | a checker for state in your existing code | a TLA+ model checker | a library to run state machines in your app | a model checker with its own language |
| You write | nothing to start | a TLA+ spec | your machine, in XState's API | a `.spock` model |
| Reads your existing code | yes | no | no | no |
| Finds machines nobody wrote down | yes | no | no | no |
| Finds bugs with no model | yes | no | no | no |
| Tries every order of events | yes, through everystate | yes | no | yes |
| Runs inside your app | no | no | yes | no |

You can use them together. XState is for writing a machine on purpose, and everystate and Spock check a model you
wrote by hand. sm starts from the code you already have, finds the machines in it, and uses everystate to check them.

## How often it is right

We ran it on twelve codebases, among them VS Code, Twenty, cal.com, Next.js, Node and Bun, and read what it reported.
91% of the machines it reports are real. Of the bug reports that could be checked by hand, 25 of 32 are real. On VS
Code (8,485 files) the edit hook takes 1.3 seconds; on most codebases it takes under half a second.

It works best on React components and TypeScript classes. To decide whether a call can fail, it reads the function
being called, up to three files away, and it knows common clients such as fetch, axios and Supabase. If you use a
client it can't read, list it under `calls` in `.state/config.json`.

It still misses many state bugs. We took 26 real fixes for stuck spinners and double submits from six open-source apps:
sm flags 13 of them in the code before the fix, and none after it. Other kinds of bug, such as order races and
missing resets, usually depend on code in other files or on what the author meant, and sm rarely catches them.

The full numbers and every rule are in [`docs/details.md`](docs/details.md) and [`docs/spec.md`](docs/spec.md).
