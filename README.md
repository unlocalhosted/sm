# oracle

A deterministic state oracle for coding agents. Each piece of state declares its machine as plain data
(`/** @machine */` object literal) in its own file. `sm` reads those declarations by parsing alone, checks the code
against them, and answers questions about them as JSON: the same input always gives the same output, with no LLM
inside.

```sh
sm list | show <machine> | on <machine> <state> <event> | paths <machine> <state> | gaps | check [files…] | parse <file>
```

A project opts in with `.state/config.json` (which files to read). See `docs/spec.md` for the format, the binding
pattern (`#send` as the only writer, flight tokens around `await`), every rule and the CLI's JSON shapes.

- `docs/brief.md`: the problem and the decision. `docs/research.md`: the prior art it was chosen against.
- The spec was written while the tool lived in React Plumber (`tools/sm/`, `e2e/sm-*`); here those are `src/` and
  `test/`. History before the move: branch `state-oracle` of unlocalhosted/plumb, commits 4786a33, 26e3b62, 276bfc8.

```sh
npm test         # integration tests: the real CLI on fixtures cut from real bugs
npm run bench    # timings (median of 20 runs)
```
