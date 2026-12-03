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
- `--ci`: on every pull request, sm fails if the tables are out of date or if there are new findings.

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

## How well it works

Tested on twelve codebases, including VS Code, Twenty, cal.com, Next.js, Node and Bun. Of the machines it reports, 91%
are real, and of the bugs it reports, 25 of the 32 that could be checked by hand are real. On VS Code (8,485 files) the edit hook takes
1.3 seconds; on most codebases it takes under half a second.

It works best on React and TypeScript classes. It can't follow a request or an error handler into another file, and it
judges whether a call can fail by its name.

The full numbers, the comparison with everystate and XState, and every rule are in
[`docs/details.md`](docs/details.md) and [`docs/spec.md`](docs/spec.md).
