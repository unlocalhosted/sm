# sm

A deterministic state oracle for coding agents. Each piece of state declares its machine as plain data: a
`/** @machine */` object literal in its own file, or a sidecar in `.state/machines/<id>.json` bound to code that never
changed for the oracle. `sm` reads those declarations by parsing alone, checks the code against them, and answers
questions about them as JSON: the same input always gives the same output, with no LLM inside.

```sh
sm list | show <machine> | on <machine> <state> <event> | paths <machine> <state> | gaps | check [files…] | prove [machines…] | diff <ref> | baseline write|show
```

A project opts in with `.state/config.json` (which files to read, and `mode`: `in-file`, `config` or `both`). See
`docs/spec.md` for the in-file format and its binding pattern (`#send` as the only writer, flight tokens around `await`),
the sidecar format and write-site checking (section 13), every rule and the CLI's JSON shapes.

`check` also blocks state that behaves like a machine and has no table (spec 3.10). `prove` writes each table with a
flight as a TLA+ model and checks it with [everystate](https://github.com/mattzcarey/everystate) for late answers that
move a state they don't belong to (spec 15); `check` runs it for the files it reads.

- `docs/brief.md`: the problem and the decision. `docs/research.md`: the prior art it was chosen against.
- `docs/journey.md`: how the project came about, layer by layer, with proofs. `docs/references.md`: every reference
  behind it.
- The spec was written while the tool lived in React Plumber (`tools/sm/`, `e2e/sm-*`); here those are `src/` and
  `test/`. History before the move: branch `state-oracle` of unlocalhosted/plumb, commits 4786a33, 26e3b62, 276bfc8.

```sh
npm test         # integration tests: the real CLI on fixtures cut from real bugs
npm run bench    # timings (median of 20 runs)
```
