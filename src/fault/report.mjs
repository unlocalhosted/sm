// @ts-check
// Turns what a fault run showed into sm's findings (spec 23.6), so `--format text|github|sarif` and a baseline read
// them as they read `sm check`'s.

/**
 * @param {Awaited<ReturnType<typeof import('./driver.mjs').runPlan>>['confirmed']} confirmed
 * @param {import('./driver.mjs').Plan} plan
 * @param {(index: number) => { replay: string, trace: string | null }} artefacts where finding `index`'s replay file and trace are, as the answer names them
 */
export function findingsOf(confirmed, plan, artefacts) {
  /** @type {Map<string, number>} */
  const counts = new Map();
  return confirmed.map(({ probe, detection: d, trace }, i) => {
    const file = probe.file ?? plan.file ?? '.state/fault/plan.json';
    // a probe's `file` with no `line` is line 1 of that file: the plan's line belongs to the plan's file
    const line = probe.file ? probe.line ?? 1 : probe.line ?? plan.line ?? 1;
    const stem = `${d.rule}|${file}|${probe.name ?? probe.kind}|${d.endpoint}|`;
    const n = (counts.get(stem) ?? 0) + 1;
    counts.set(stem, n);
    const where = artefacts(i);
    return {
      rule: d.rule, level: d.level, file, line, column: 1, endLine: line, endColumn: 1, machine: null, key: stem + n, message: probe.label ? `${JSON.stringify(probe.label)}: ${d.message}` : d.message, fix: d.fix,
      runtime: { confirmed: true, perturbation: probe.kind, endpoint: d.endpoint, reproCount: '2/2', trace: trace ? where.trace : null, replay: `sm fault replay ${where.replay}` },
    };
  }).sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line || (a.key < b.key ? -1 : 1)));
}
