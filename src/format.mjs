// @ts-check
// Findings in the forms other tools read (LLD 3): text for a person or an agent, GitHub workflow commands for the
// annotations on a pull request, and SARIF 2.1.0 for code scanning. Pure functions over the sorted findings of a
// `check` answer; nothing here touches the disk or git.

/**
 * @typedef {{ rule: string, level: 'error' | 'advice', file: string, line: number, column: number, endLine: number, endColumn: number,
 *   machine: string | null, key: string, message: string, fix: string, evidence?: { file: string, line: number, text: string }[] }} Finding
 */

/**
 * Findings as text for an agent or a person: where, what goes wrong, and the fix, one finding to a few lines. About a
 * quarter of the JSON's size, with nothing an agent needs left out (spec 22.3).
 * @param {Finding[]} findings @param {string} head
 */
export function textOf(findings, head) {
  const lines = [head];
  for (const f of findings) lines.push('', `${f.file}:${f.line}  ${f.rule.replace('sm/', '')}`, `  ${f.message}`, `  Fix: ${f.fix}`);
  return lines.join('\n') + '\n';
}

// GitHub Actions workflow commands.
//
// Escaping. GitHub's page "Workflow commands for GitHub Actions"
// (https://docs.github.com/en/actions/reference/workflow-commands-for-github-actions) lists the parameters of
// `::error` (title, file, col, endColumn, line, endLine) but does not give the escape table. The table is in the source
// of the runner's own toolkit, `escapeData` and `escapeProperty` in
// https://github.com/actions/toolkit/blob/main/packages/core/src/command.ts :
//   message (the data after `::`):  `%` -> %25, CR -> %0D, LF -> %0A
//   property values (file, title):  the same three, plus `:` -> %3A and `,` -> %2C
// `%` goes first, so a `%` we write is never read as the start of a code. A comma or colon in the message needs no
// escape, because the message is not delimited by them; the LLD guessed it did.
//
// Limit. "GitHub Actions are limited to 10 warning annotations and 10 error annotations per step"
// (https://docs.github.com/en/rest/checks/runs, "annotations"). So `github` writes 10 `::error` lines, then one
// `::notice` that says how many were left out and how to list them. (The Checks API's separate 50-per-request limit is
// not ours: we write commands, not API calls.) Column numbers are sent only when the finding sits on one line, since a
// column range across lines is not something the annotation can show.

/** The most error annotations GitHub shows for one step. */
export const ANNOTATION_LIMIT = 10;

/** @param {string} s */
const data = s => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
/** @param {string} s */
const prop = s => data(s).replace(/:/g, '%3A').replace(/,/g, '%2C');

/** The path as the repository sees it: sm's root may sit inside a larger repository. @param {string} prefix @param {string} file */
const inRepo = (prefix, file) => (prefix ? prefix.replace(/\/?$/, '/') : '') + file;

/**
 * One `::error` per error finding, the first ANNOTATION_LIMIT of them, then a `::notice` for the rest.
 * @param {Finding[]} findings
 * @param {{ prefix?: string, limit?: number, list?: string, suppressed?: number }} [options] `prefix`: where sm's root is inside the repository; `list`: the command that lists every finding
 */
export function github(findings, { prefix = '', limit = ANNOTATION_LIMIT, list = 'sm check --text', suppressed = 0 } = {}) {
  const errors = findings.filter(f => f.level === 'error');
  const lines = errors.slice(0, limit).map(f => {
    const where = [`file=${prop(inRepo(prefix, f.file))}`, `line=${f.line}`, `endLine=${f.endLine}`];
    if (f.line === f.endLine) where.push(`col=${f.column}`, `endColumn=${f.endColumn}`);
    return `::error ${where.join(',')},title=${prop(f.rule)}::${data(`${f.message} Fix: ${f.fix}`)}`;
  });
  if (errors.length > limit) {
    const left = errors.length - limit;
    lines.push(`::notice::${data(`sm: ${left} more finding${left > 1 ? 's' : ''} not shown here (GitHub shows ${limit} error annotations per step). Run \`${list}\` to list them all.`)}`);
  }
  if (!errors.length) lines.push(`sm: no findings${suppressed ? ` (${suppressed} known, in the baseline)` : ''}.`);
  return lines.join('\n') + '\n';
}

// SARIF 2.1.0 (https://docs.oasis-open.org/sarif/sarif/v2.1.0/sarif-v2.1.0.html; schema
// https://raw.githubusercontent.com/oasis-tcs/sarif-spec/main/sarif-2.1/schema/sarif-schema-2.1.0.json, copied to
// test/fixtures/sarif-schema-2.1.0.json, which the tests validate our output against).
//
// What GitHub's page "SARIF support for code scanning"
// (https://docs.github.com/en/code-security/code-scanning/integrating-with-code-scanning/sarif-support-for-code-scanning)
// asks for, and what this does about it:
//   - top level `$schema`, `version: "2.1.0"`, `runs[]`; each run `tool.driver.name` and `results[]`: all written.
//   - each rule `id`, `shortDescription.text`, `fullDescription.text`, `help.text`: written from the rule's name and the
//     first fix seen for it (sm has no per-rule prose table yet).
//   - each result `message.text`, `locations[]`, `partialFingerprints`; each location `artifactLocation.uri` and a
//     region with start and end line and column: all written.
//   - `level` is `note`, `warning` or `error`: advice is `note`, errors are `error`.
//   - limits: 10 MB gzipped per file, 20 runs, 25,000 results per run (only the top 5,000 are shown). We write one run.
//   - `relatedLocations` is optional; code scanning links to one only when the message embeds it.
// GitHub reads only the `primaryLocationLineHash` fingerprint; the `upload-sarif` action fills it in from the source when
// it is missing. `sm/key` is ours: the finding's stable key without its ordinal, so tools that keep their own history can
// follow a finding when lines move.

const SARIF_SCHEMA = 'https://json.schemastore.org/sarif-2.1.0.json';

/** `sm/stuck-wait` -> "stuck wait". @param {string} rule */
const words = rule => rule.replace(/^sm\//, '').replace(/-/g, ' ');

/**
 * @param {Finding[]} findings
 * @param {string} version sm's version
 * @param {{ prefix?: string, uri?: string }} [options] `uri`: where the rules are documented
 */
export function sarif(findings, version, { prefix = '', uri = 'https://github.com/unlocalhosted/sm/blob/master/docs/spec.md' } = {}) {
  /** @type {Map<string, Finding>} first finding of each rule, for its help text */
  const seen = new Map();
  for (const f of findings) if (!seen.has(f.rule)) seen.set(f.rule, f);
  const rules = [...seen.keys()].sort().map(id => {
    const f = /** @type {Finding} */ (seen.get(id));
    return {
      id,
      shortDescription: { text: `sm: ${words(id)}` },
      fullDescription: { text: `sm found a ${words(id)} problem. ${f.level === 'advice' ? 'This one is advice, not an error.' : 'Its message says what goes wrong and the fix.'}` },
      help: { text: f.fix },
      helpUri: uri,
      defaultConfiguration: { level: f.level === 'advice' ? 'note' : 'error' },
    };
  });
  const results = findings.map(f => {
    /** @type {Record<string, any>} */
    const result = {
      ruleId: f.rule,
      ruleIndex: [...seen.keys()].sort().indexOf(f.rule),
      level: f.level === 'advice' ? 'note' : 'error',
      message: { text: `${f.message} Fix: ${f.fix}` },
      locations: [{ physicalLocation: {
        artifactLocation: { uri: inRepo(prefix, f.file) },
        region: { startLine: f.line, startColumn: f.column, endLine: f.endLine, endColumn: f.endColumn },
      } }],
      partialFingerprints: { 'sm/key': f.key.replace(/\|\d+$/, '') },
    };
    if (f.evidence?.length) {
      result.relatedLocations = f.evidence.map((e, id) => ({
        id,
        physicalLocation: { artifactLocation: { uri: inRepo(prefix, e.file) }, region: { startLine: e.line } },
        message: { text: e.text },
      }));
    }
    return result;
  });
  return {
    $schema: SARIF_SCHEMA,
    version: '2.1.0',
    runs: [{ tool: { driver: { name: 'sm', version, informationUri: 'https://github.com/unlocalhosted/sm', rules } }, results }],
  };
}
