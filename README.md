<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/unlocalhosted/sm/master/docs/readme/head-dark.png">
    <img src="https://raw.githubusercontent.com/unlocalhosted/sm/master/docs/readme/head-light.png" width="840" alt="sm: every order of events tried, the one that breaks found.">
  </picture>
</p>

# sm

**sm finds every implicit state machine in your code.**

A state machine is a value that moves between a few known states: a form that goes from idle to sending to sent, a
wizard's steps, a socket that opens and closes. Most apps are full of them, but nobody writes them down. They hide in a
`useState`, a class field or a couple of booleans.

That is where a lot of bugs live. The save button stays disabled after a request fails. You press Cancel and the
answer comes back anyway. A second click creates two records. A search shows results for what you typed before.

sm reads your code, finds these machines, writes each one down as a small table, and tells you which of these bugs your
code has. It doesn't run your app, doesn't use an LLM, and never edits your code: everything it writes goes in a
`.state/` folder.

## How it works

```text
your code ──read──▶ machines it finds ──write──▶ .state/machines/*.json ──▶ sm prove: every order of events tried
    │                                                                 │
    └──────────────────────── sm check: the bugs, with a fix ◀──────────┘
```

1. **Find.** sm parses your files and looks for values whose next state depends on their current one. A wizard's step
   counts. A tab bar doesn't, because any tab can follow any tab.
2. **Write down.** Each machine gets a small JSON table beside your code: its states, and the events that move it from
   one to the next.
3. **Check.** sm compares the code with its table, and looks for the five bugs below. This part needs no table at all.
4. **Prove.** If you add a promise to a table ("the notice only shows while sending"), `sm prove` tries every order of
   clicks, answers and cancels, and shows the steps that break it.

## Set up

```sh
npm install --save-dev @unlocalhosted/sm   # Node 22 or newer
npx sm init --claude --git --ci
```

Then commit the `.state/` folder.

`init` finds your source folders, writes a table for each machine it finds, and records today's findings as known, so
only new ones fail from here on. The flags connect it to the three places it runs:

- `--claude`: after every edit an agent makes, sm checks that file and tells the agent what its edit broke.
- `--git`: before every commit, sm updates the tables for the staged files and adds them to the commit.
- `--ci`: on every pull request, sm fails if the tables are out of date or if there are new findings, and puts
  each new finding on its line in the pull request.

None of these overwrite a file that's already there. If your repo uses husky or lefthook, `init` prints the line to
add instead.

## What it finds

| Rule | What a person sees |
| --- | --- |
| `sm/stuck-wait` | A request fails and the button stays disabled, or the spinner keeps spinning |
| `sm/late-answer` | You press Cancel, and the answer lands anyway and undoes it |
| `sm/effect-race` | You type a new search, and the results for the old one arrive last and win |
| `sm/timer-overlap` | You click Copy twice, and "Copied" disappears early |
| `sm/double-submit` | You press Create twice before it answers, and get two records |
| `sm/implicit-machine` | A value that acts like a machine has no table yet (`init` and `sync` write one) |

Once a machine has a table, `sm prove` tries every order of events against it, using
[everystate](https://www.npmjs.com/package/everystate), and shows the exact steps that break it.

## For agents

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
this, only for what that edit introduced:

```text
Your edit to src/Checkout.tsx brought 1 finding:

src/Checkout.tsx:42  stuck-wait
  `Checkout().paying` is set to `true` before the await on line 44 and put back only when it succeeds: if `pay(…)` fails, `paying` stays `true` until the component remounts.
  Fix: Put it back in a `finally`: `try { await … } finally { setPaying(false) }`, or in the `catch` as well.
```

The tables keep up with the code by themselves. When an agent renames a component or adds a step, sm updates its table.
If a person has edited a table, sm leaves its contents alone.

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

They fit together. XState is for writing a machine on purpose, and everystate and Spock check a model you wrote by hand.
sm starts from the code you already have and finds the machines in it. It uses everystate to do the proving.

## How well it works

Tested on twelve codebases, including VS Code, Twenty, cal.com, Next.js, Node and Bun. Of the machines it reports, 91%
are real, and of the bugs it reports, 25 of the 32 that could be checked by hand are real. On VS Code (8,485 files) the edit hook takes
1.3 seconds; on most codebases it takes under half a second.

It works best on React and TypeScript classes. To decide whether a call can fail, it reads the called function, up to
three files away, and knows common clients such as fetch, axios and Supabase. For a client it can't read, list it under
`calls` in `.state/config.json`.

It still misses many state bugs. Of 26 real stuck-spinner and double-submit fixes mined from six open-source apps, it
flags 13 before the fix and none after. Bugs of other kinds, such as order races and missing resets, mostly depend on
code in other files or on what the author meant, and sm rarely catches them.

The full numbers and every rule are in
[`docs/details.md`](docs/details.md) and [`docs/spec.md`](docs/spec.md).
