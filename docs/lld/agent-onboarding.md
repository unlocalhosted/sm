# Agent-led onboarding (2026-12-11)

## The problem

The owner, on the plan where a person reviews each saved table: "person dont understand to review it either ask the
user to let llm test it". And: "direct onboarding in a way copy install command should also contain text for llm ...
so that all the cognitive task can be delegated to llm".

Today the setup is written for a person. The README gives `npm install` and `sm init`, then leaves the person to:
read the findings and decide which are bugs, save tables and review them against what the app is meant to do, write
promises, write a fault plan (routes, fake answers, probes), and wire test recording. Each of those is reading code and
judging intent: work a coding agent does well and a person mostly skips. So the checks that need intent (dead ends,
forbidden moves, promises, runtime faults) are never switched on.

## The approach

1. **One thing to copy.** The README's setup opens with a block to paste into the coding agent. It carries the
   install command and tells the agent to follow `sm onboard`. A person who would rather run it by hand still can.
2. **`sm onboard`: the playbook, from the tool.** The instructions live in the package, not the README, so they
   never go out of date with the version installed. Each run reads the repository and answers with where onboarding
   stands: every step's status, the next step's commands, what the agent must judge and how, and the questions it
   may put to the person. The agent runs it again after each step until it reports `done`.
3. **The person is asked for permission, never for review.** Every question to the person is a yes or no in plain
   words about something they own: running their app in a browser on this machine, adding a dev dependency, or a
   product choice the code can't settle ("Should Cancel work while a file is uploading?"). Never "is this table
   right?".
4. **The record of what was done** is `.state/onboard.json`: per step, `done` with the date, or `skipped` with why,
   and the questions asked with their answers. `sm onboard --done <step> [--note …]` and `--skip <step> --why …`
   write it. The record is committed, so a second agent or a teammate picks up where the first stopped.

## The steps

Each step says what the agent does, what it judges, and when it is done. Where a step can be checked from the files,
`sm onboard` checks it rather than trusting the record.

1. **setup.** Run `sm init`, with `--claude` when the agent is Claude Code (or `.claude/` exists), `--git` when it is a
   git repository, and `--ci` when `.github/workflows/` exists. Done: `.state/config.json` exists. Checked from files.
2. **sources.** Read `init`'s list of folders it did not read; add the ones that hold app code to `include`. Done:
   marked by the agent.
3. **triage.** For each error in the baseline: read the code at its line and decide. A real bug: fix it (in its own
   commit) or leave it known with a one-line note in the record. Not a bug: `sm ignore <key> --why "<reason>"`. A
   behaviour only the product owner can decide: a question for the person. Done: no baseline key is left that is
   neither fixed, ignored nor noted.
4. **tables.** Save the tables for the machines that carry a flow a user goes through (a form, an upload, a wizard, a
   connection): `sm draft <file> --write`. For each saved table, judge it against the app's intent, from the
   component's names, its UI text and the handlers around it: states that are the real end get `final: true`; a way
   out the UI shows but the table lacks is a bug in the code, not the table. Write the promises the code clearly means
   (`oneAtATime` for a submit, `answered`, `settles`) with a `why`. Then `sm check` and `sm prove`, and settle every
   graph finding: fix the code, or fix the table where the code is right. Done: no machine-table finding and no broken
   promise, and the record lists the tables reviewed.
5. **faults.** Ask: "May I build your app and open it in a headless browser on this machine, with every request
   answered by made-up data, to try failures (a request that fails, answers late, or is sent twice)? It needs
   Playwright as a dev dependency." On yes: add Playwright, build, write `.state/fault/plan.json` (routes from the
   code's requests with made-up answers shaped like the types; probes for the controls that send requests), run
   `sm fault run`, triage what it finds as in step 3, and `sm fault scrub` the plan before it is committed. Done:
   a plan with probes, a run with no probe left not-run, and its findings triaged; or skipped with the person's no.
6. **tests.** Recording a run of the tests needs a table written in the code with one send function (spec 17.1).
   Saved tables are not recorded yet, so for most projects this step is `unavailable` and `sm onboard` says so with
   the reason; it is listed so the gap is visible. Where a machine has a table in the code, ask "May I run your tests
   once with sm recording the state changes they make?", then `sm coverage` and `sm conform`, and report the moves no
   test takes.

## Answer

```json
{ "command": "onboard", "schema": 1, "done": false,
  "steps": [{ "id": "setup", "status": "done" }, { "id": "triage", "status": "next", "left": 12 }, …],
  "next": { "id": "triage", "do": ["…commands…"], "judge": ["…how to decide…"], "ask": ["…yes/no for the person…"],
            "finish": "sm onboard --done triage" } }
```

`--text` prints the same as short prose for the agent. A finished onboarding answers `done: true` and the one line
to give the person: what was set up, what was found and fixed, what was asked, and what is unavailable.

## What it is not

- Not an LLM call: sm still calls no model. The judgement is the agent's, from the instructions sm prints.
- Not a wizard for a person: there are no prompts on stdin; a person can read `--text` and do the steps by hand.
- Not a new check: it runs the commands that exist.
