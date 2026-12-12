// @ts-check
// Spec 19.1, `sm coverage <runs.jsonl…>`: which edges of the tables the recorded runs took, which none took, and which
// test took what. It reads the runs the test suite already records (spec 17.1); nothing else runs.
import { cmp } from './findings.mjs';

/** @typedef {import('./conform.mjs').Step & { test?: string }} Step */
/** @typedef {{ from: string, event: string, to: string }} Edge */

/** @param {Edge} e */
const keyOf = (e) => `${e.from}\0${e.event}\0${e.to}`;

/**
 * @param {{ id: string, file: string, form: string, canonical: any }[]} machines every valid table
 * @param {{ id: string, file: string, links: { when: string, then: string[], only: string[], unless: string[], line: number }[] }[]} systems
 * @param {Map<string, Step[]>} runs
 */
export function coverage(machines, systems, runs) {
  const steps = [...runs.values()].flat();
  /** @type {Map<string, Map<string, { count: number, tests: Set<string> }>>} machine → edge key → takes */
  const taken = new Map();
  /** @type {Map<string, { count: number, tests: Set<string>, edge: Edge }[]>} steps a table does not have */
  const off = new Map();
  /** @type {Map<string, { runs: Set<string>, steps: number, edges: Set<string> }>} */
  const tests = new Map();
  const byId = new Map(machines.map(m => [m.id, m]));
  const edgesOf = (/** @type {any} */ c) => c.states.flatMap((/** @type {any} */ s) => s.on.map((/** @type {any} */ o) => ({ from: s.name, event: o.event, to: o.to })));
  const known = new Map(machines.map(m => [m.id, new Set(edgesOf(m.canonical).map(keyOf))]));
  for (const s of steps) {
    const test = s.test ?? '(no test)';
    const t = tests.get(test) ?? { runs: new Set(), steps: 0, edges: new Set() };
    t.runs.add(s.run); t.steps++;
    tests.set(test, t);
    const edge = { from: s.from, event: s.ev, to: s.to };
    const k = keyOf(edge);
    if (!known.get(s.m)?.has(k)) {
      const list = off.get(s.m) ?? [];
      const hit = list.find(x => keyOf(x.edge) === k) ?? (list.push({ count: 0, tests: new Set(), edge }), list[list.length - 1]);
      hit.count++; hit.tests.add(test);
      off.set(s.m, list);
      continue;
    }
    const byEdge = taken.get(s.m) ?? new Map();
    const e = byEdge.get(k) ?? { count: 0, tests: new Set() };
    e.count++; e.tests.add(test);
    byEdge.set(k, e); taken.set(s.m, byEdge);
    t.edges.add(`${s.m}\0${k}`);
  }
  const sortEdges = (/** @type {any[]} */ list) => list.sort((a, b) => cmp(a.from, b.from) || cmp(a.event, b.event) || cmp(a.to, b.to));
  const out = [];
  for (const m of [...machines].sort((a, b) => cmp(a.id, b.id))) {
    const all = edgesOf(m.canonical);
    const t = taken.get(m.id) ?? new Map();
    // a saved table is recorded by its writes (spec 27), a table in the code by its send
    const flags = !!m.canonical.flags?.length;
    const recorded = (m.form === 'file' && !!m.canonical.send) || (m.form === 'config' && !flags);
    const tookEdges = sortEdges(all.filter(e => t.has(keyOf(e))).map(e => ({ ...e, count: t.get(keyOf(e)).count, tests: [...t.get(keyOf(e)).tests].sort(cmp) })));
    out.push({
      id: m.id, file: m.file, recorded,
      edges: all.length, taken: tookEdges.length,
      untaken: sortEdges(all.filter(e => !t.has(keyOf(e)))),
      took: tookEdges,
      offTable: sortEdges((off.get(m.id) ?? []).map(x => ({ ...x.edge, count: x.count, tests: [...x.tests].sort(cmp) }))),
      ...(recorded ? {} : { why: flags ? 'a table of flags: its writes are not read as moves yet' : 'no send to record' }),
    });
  }
  // a link is exercised when the step it hangs on is taken
  const links = [];
  for (const sys of [...systems].sort((a, b) => cmp(a.id, b.id))) {
    for (const l of sys.links) {
      const [m, event] = l.when.split('.');
      const tookIt = steps.filter(s => s.m === m && s.ev === event);
      const kind = l.then.length ? 'then' : l.only.length ? 'only' : 'unless';
      links.push({ system: sys.id, file: sys.file, line: l.line, when: l.when, kind, to: [...l.then, ...l.only, ...l.unless], count: tookIt.length, tests: [...new Set(tookIt.map(s => s.test ?? '(no test)'))].sort(cmp) });
    }
  }
  // what each test adds: the edges no other test takes
  const owners = new Map();
  for (const [test, t] of tests) for (const e of t.edges) owners.set(e, [...(owners.get(e) ?? []), test]);
  const perTest = [...tests].sort((a, b) => cmp(a[0], b[0])).map(([test, t]) => {
    const machinesOf = [...new Set([...t.edges].map(e => e.split('\0')[0]))].sort(cmp);
    const only = [...t.edges].filter(e => owners.get(e).length === 1).map(e => { const [m, from, event, to] = e.split('\0'); return { machine: m, from, event, to }; });
    return { test, runs: t.runs.size, steps: t.steps, machines: machinesOf, edges: t.edges.size, onlyHere: only.sort((a, b) => cmp(a.machine, b.machine) || cmp(a.from, b.from) || cmp(a.event, b.event)) };
  });
  const recordedMachines = out.filter(m => m.recorded);
  const summary = {
    machines: out.length, recorded: recordedMachines.length,
    edges: recordedMachines.reduce((n, m) => n + m.edges, 0), taken: recordedMachines.reduce((n, m) => n + m.taken, 0),
    untaken: recordedMachines.reduce((n, m) => n + m.untaken.length, 0),
    offTable: out.reduce((n, m) => n + m.offTable.length, 0),
    links: links.length, linksTaken: links.filter(l => l.count).length,
    tests: perTest.length, testsAddingNoEdge: perTest.filter(t => t.edges && !t.onlyHere.length).length,
    runs: runs.size, steps: steps.length,
  };
  return { machines: out, links, tests: perTest, summary };
}

/** Load records (`{ file, test }`, 19.2) among the lines of recorded files. @param {string[]} texts */
export function readLoads(texts) {
  /** @type {Map<string, Set<string>>} */
  const loads = new Map();
  for (const text of texts) for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let v;
    try { v = JSON.parse(line); } catch { continue; }
    if (v && typeof v.file === 'string' && typeof v.test === 'string' && v.m === undefined) loads.set(v.file, (loads.get(v.file) ?? new Set()).add(v.test));
  }
  return loads;
}

/**
 * Spec 19.2, `sm affected <ref> <runs.jsonl…>`: the test files to run for the change since `ref`. A machine is changed
 * when its code file, its sidecar, or a system holding it changed; the tests to run are those whose recorded runs took a
 * step of a changed machine, and every changed test file. A changed code file no machine is read from says nothing about
 * which tests it reaches: then every test runs (`all`), and the files that made it so are listed (`unknown`). Docs,
 * images and data no code loads cannot change what a test sees (`ignored`).
 * @param {string[]} changed repo-relative files changed since the ref
 * @param {{ id: string, file: string, code: string | null }[]} machines
 * @param {{ id: string, file: string, machines: string[] }[]} systems
 * @param {Map<string, Step[]>} runs
 * @param {(file: string) => boolean} isTest a test file of the suite
 * @param {Map<string, Set<string>>} [loads] file → the tests that loaded it (19.2): imported, read or sent to a page by
 *   any process of the test. A file no recorded test loaded is not taken to be reached by none: a path the recorder does
 *   not see may reach it, so it is `unknown`, and every test runs.
 */
export function affected(changed, machines, systems, runs, isTest, loads = new Map()) {
  const touched = new Set();
  const read = new Set();
  // a table or system file is explained by its machines' steps; a code file only by what the runs loaded (below): a
  // machine's file no recorded test loaded may still be reached by one the recorder did not see
  for (const m of machines) {
    if (m.form === 'config') read.add(m.file);
    if (changed.includes(m.file) || (m.code && changed.includes(m.code))) touched.add(m.id);
  }
  for (const s of systems) {
    read.add(s.file);
    if (changed.includes(s.file)) for (const id of s.machines) touched.add(id);
  }
  const steps = [...runs.values()].flat();
  const testsOf = new Map();
  for (const s of steps) if (s.test) testsOf.set(s.m, (testsOf.get(s.m) ?? new Set()).add(s.test));
  const tests = new Set(changed.filter(isTest));
  for (const id of touched) for (const t of testsOf.get(id) ?? []) tests.add(t);
  for (const f of changed) {
    if (isTest(f)) continue;
    const by = loads.get(f);
    if (by) { for (const t of by) tests.add(t); read.add(f); }
  }
  // what can change what a test sees: code, styles, pages, and what installs or builds them; docs and images cannot
  const behaves = (/** @type {string} */ f) => /\.(m?[jt]sx?|c[jt]s|css|s[ac]ss|less|html?|vue|svelte|astro|wasm)$/.test(f) || /(^|\/)(package(-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|tsconfig[^/]*\.json|vite\.config[^/]*|next\.config[^/]*)$/.test(f);
  const outside = changed.filter(f => !read.has(f) && !isTest(f) && !f.startsWith('.state/'));
  const unknown = outside.filter(behaves);
  return {
    ignored: outside.filter(f => !behaves(f)).sort(cmp),
    machines: [...touched].sort(cmp),
    tests: [...tests].sort(cmp),
    untested: [...touched].filter(id => !testsOf.has(id)).sort(cmp),
    covered: [...new Set([...steps.map(s => s.test), ...[...loads.values()].flatMap(s => [...s])].filter(Boolean))].sort(cmp),
    all: unknown.length > 0,
    unknown: unknown.sort(cmp),
  };
}
