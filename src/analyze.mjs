// @ts-check
// One file through the pipeline: parse → machines (in-file, then the sidecars bound to this file) → format findings → graph
// findings → lint (when asked).
import { moreBugs } from './rules/index.mjs';
import { parse } from './parse.mjs';
import { extractMachines } from './machine.mjs';
import { graphFindings } from './graph.mjs';
import { finding } from './findings.mjs';

/** @typedef {import('./machine.mjs').Machine} Machine */
/** @typedef {import('./parse.mjs').Node} Node */

/**
 * @param {string} file repo-relative path
 * @param {string} text
 * @param {{ lint?: boolean, sidecars?: Machine[], mode?: string, facts?: Awaited<ReturnType<typeof import('./facts.mjs').openFacts>>, usages?: Awaited<ReturnType<typeof import('./usages.mjs').openUsages>> }} [options]
 *   lint rules run only for `check`; queries need the tables alone. `sidecars` are the config-bound machines whose
 *   `binding.file` is this file (spec 13). `facts` answers what a call into another file does (spec 21.2);
 *   `usages` answers how the files that render a component use it (spec 21.4).
 * @returns {Promise<{ machines: Machine[], findings: any[], parsed: Awaited<ReturnType<typeof parse>> | null, deps?: string[] }>}
 *   `deps`: the other files the findings stood on
 */
export async function analyzeFile(file, text, options = {}) {
  const parsed = await parse(file, text);
  const sidecars = options.sidecars ?? [];
  if (parsed.errors.length) {
    const first = parsed.errors[0];
    const label = first.labels?.[0];
    const node = label ? { start: label.start, end: Math.max(label.end, label.start) } : { start: 0, end: 0 };
    // The tables of the sidecars bound here still answer (they do not depend on the code); their binding is not checked.
    return {
      machines: sidecars.map(s => ({ ...s, findings: [...s.findings], owner: null, bound: false, tokenOk: false })), parsed: null,
      findings: [
        finding({ rule: 'sm/parse', file, lines: parsed.lines, node, machine: null, scope: 'module', detail: '', message: first.message,
          fix: 'Fix the syntax error; nothing in this file was checked.' }),
        ...sidecars.flatMap(s => s.findings),
      ],
    };
  }
  const { machines, findings } = extractMachines(file, parsed, text, { sidecars, mode: options.mode });
  for (const m of machines) if (m.canonical) findings.push(...graphFindings(m.file, m.lines, m));
  if (options.lint) {
    const { lintFindings } = await import('./lint.mjs');
    const { ownerFindings } = await import('./owners.mjs');
    // Spec 14.1: an owner's bound machines are linted together (flight-check and timer-handle once per owner).
    /** @type {Map<Node, Machine[]>} */
    const groups = new Map();
    for (const m of machines) if (m.canonical && m.bound && m.owner) groups.set(m.owner.node, [...(groups.get(m.owner.node) ?? []), m]);
    for (const group of groups.values()) findings.push(...await lintFindings(file, parsed, group));
    findings.push(...ownerFindings(file, parsed, machines, options.mode ?? 'both'));
    const { implicitFindings } = await import('./implicit.mjs');
    findings.push(...implicitFindings(file, parsed, machines, options.mode ?? 'both'));
    const { reactFindings } = await import('./react.mjs');
    findings.push(...reactFindings(file, parsed));
    const { bugFindings } = await import('./bugs.mjs');
    const session = options.facts?.open(file, parsed) ?? null;
    const usage = options.usages?.open(file) ?? null;
    findings.push(...bugFindings(file, parsed, machines, session?.at), ...moreBugs(file, parsed, machines, session?.at, usage));
    return { machines, findings, parsed, deps: [...new Set([...(session?.deps() ?? []), ...(usage?.deps() ?? [])])].sort() };
  }
  return { machines, findings, parsed };
}
