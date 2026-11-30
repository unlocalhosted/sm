# Changelog

## 0.7.0 (2026-11-30)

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
- **Adopting it.** `check --hook` runs as Claude Code's post-edit hook. `baseline write` records today's findings so
  only new ones fail. `diff <ref>` lists the machines that changed since a commit.

It reads state kept in a class's fields and in a function's own `let`s. React state (`useState`, refs holding flags)
is not read yet: on a React app it finds no machines and reports nothing.

Needs Node 22 or later. Other known limits are listed under **Open gaps** in the repository's `docs/journey.md`. The
main ones are that a write is not followed through two method calls, and that a link no recorded run reaches is
still only a claim.
