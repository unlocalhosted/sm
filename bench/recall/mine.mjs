// node bench/recall/mine.mjs <repo> [--since <date>] [--paths a,b] [--words <n>] [--seed <n>] [--shape-cap <n>]
// Finds bug-fix commits to label (LLD 5, docs/lld/next-five.md 6.2). Two samples, kept apart:
// - by shape: commits whose diff adds a construct one of sm's rules is about (a `finally` that resets state, an effect
//   cleanup, a clearTimeout, a busy guard, a run-number check). Found with `git log -G`, then confirmed by parsing the
//   file before and after: the construct is new, and its function sets state and waits on something.
// - by words: commits whose message names a state bug, sampled at random.
// Prints JSON: { repo, head, since, shape: [...], words: [...] }. Nothing here judges whether a commit fixed a bug;
// a person (or a model, marked as such) labels the candidates afterwards.
import { execFileSync } from 'node:child_process';
import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse, walk, unwrap, isFunction, keyName } from '../../src/parse.mjs';

const args = process.argv.slice(2);
const repo = resolve(args[0] ?? '.');
const opt = (name, fallback) => { const i = args.indexOf(`--${name}`); return i === -1 ? fallback : args[i + 1]; };
const since = opt('since', '2022-01-01');
const paths = opt('paths', '').split(',').filter(Boolean);
const wordsN = Number(opt('words', 100));
const seed = Number(opt('seed', 1));
const shapeCap = Number(opt('shape-cap', 0));   // 0: keep every confirmed candidate

export const WORDS = 'race|stale|stuck|spinner|twice|double.?(click|submit)|loading forever|cancel|rollback|optimistic';
const SOURCE = /\.(ts|tsx|js|jsx|mjs)$/;
const SKIP = /(^|\/)(node_modules|dist|build|vendor|__tests__|__mocks__|e2e|test|tests|fixtures|generated)\/|\.(test|spec|stories|story|d)\.[jt]sx?$|\.min\.js$/;
const PICKAXE = 'finally|catch|AbortController|cancel|ignore|[mM]ounted|isActive|return \\(\\) =>|return function|clearTimeout|clearInterval|disabled|[lL]oading|[sS]ubmitting|[pP]ending|[sS]aving|aborted|[rR]equestId|latest|[vV]ersion|[sS]eq\\b';

const git = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', maxBuffer: 1 << 30 });
const show = (rev, file) => { try { return execFileSync('git', ['-C', repo, 'show', `${rev}:${file}`], { encoding: 'utf8', maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; } };
const pathspec = [...(paths.length ? paths : ['.']), ':(exclude)**/node_modules/**'];

function sourceFiles(sha) {
  return git('show', '--no-renames', '--name-only', '--format=', sha).split('\n').filter(f => SOURCE.test(f) && !SKIP.test(f)
    && (!paths.length || paths.some(p => f.startsWith(p))));
}

// ---- by words -------------------------------------------------------------------------------------------------------
function byWords() {
  const out = git('log', `--since=${since}`, '--no-merges', '-i', '-E', `--grep=${WORDS}`, '--format=%H%x1f%ad%x1f%s', '--date=short', '--', ...pathspec);
  const all = out.split('\n').filter(Boolean).map(l => { const [sha, date, subject] = l.split('\x1f'); return { sha, date, subject }; });
  const rand = mulberry32(seed);
  for (let i = all.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [all[i], all[j]] = [all[j], all[i]]; }
  const picked = [];
  for (const c of all) {
    if (picked.length >= wordsN) break;
    const files = sourceFiles(c.sha);
    if (files.length) picked.push({ ...c, files });
  }
  return { matched: all.length, picked };
}

function mulberry32(a) {
  return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

// ---- by shape -------------------------------------------------------------------------------------------------------
const BUSY = /loading|submitting|saving|busy|pending|inflight|in_flight|running|fetching|processing|deleting|creating|updating|sending/i;
const RUN = /(request|req|run|call|fetch|load|query|search)(id|count|seq|number|token|ref)|latest|version|generation|\bseq\b|counter|aborted/i;

/** Every construct of the rules in one file version: [{ rule, fn, sig }]. Exported for the test. */
export async function constructs(file, text) {
  let parsed;
  try { parsed = await parse(file, text); } catch { return null; }
  if (parsed.errors?.length && !parsed.program?.body?.length) return null;
  const src = text;
  const txt = n => src.slice(n.start, n.end).replace(/\s+/g, ' ').slice(0, 160);
  /** @type {{ rule: string, fn: string, sig: string }[]} */
  const out = [];
  out.fns = new Set();
  const facts = new Map();   // function node -> { firstAwait, setters: [offsets] }

  const factsOf = fn => {
    if (facts.has(fn)) return facts.get(fn);
    const f = { firstAwait: Infinity, setters: [], waits: false };
    walk(fn.body ?? fn, n => {
      if (n.type === 'AwaitExpression' || (n.type === 'CallExpression' && /^(then|subscribe)$/.test(memberName(n.callee) ?? ''))) {
        f.waits = true; f.firstAwait = Math.min(f.firstAwait, n.start);
      }
      if (isSetter(n)) f.setters.push(n.start);
    });
    facts.set(fn, f);
    return f;
  };
  const setsBeforeWait = fn => { const f = factsOf(fn); return f.waits && f.setters.some(s => s < f.firstAwait); };
  const setsAndWaits = fn => { const f = factsOf(fn); return f.waits && f.setters.length > 0; };

  walk(parsed.program, (n, parents) => {
    if (isFunction(n)) { const nm = nameOf([...parents, n]); if (nm) out.fns.add(nm); }
    const fnNode = [...parents].reverse().find(isFunction);
    const name = () => nameOf(parents);
    // stuck-wait: a catch or finally that puts state back
    if (n.type === 'TryStatement' && fnNode && setsBeforeWait(fnNode)) {
      for (const [part, body] of [['finally', n.finalizer], ['catch', n.handler?.body]]) {
        if (!body) continue;
        const resets = [];
        walk(body, m => { if (isFunction(m)) return false; if (isSetter(m)) resets.push(txt(m)); });
        if (resets.length) out.push({ rule: 'stuck-wait', fn: name(), sig: `${part}:${resets.sort().join(';')}` });
      }
    }
    // a `.finally(() => setX(...))` or `.catch(() => setX(...))` on a promise chain
    if (n.type === 'CallExpression' && /^(finally|catch)$/.test(memberName(n.callee) ?? '') && fnNode) {
      const cb = unwrap(n.arguments[0]);
      if (cb && isFunction(cb)) {
        const resets = [];
        walk(cb.body, m => { if (isSetter(m)) resets.push(txt(m)); });
        const f = factsOf(fnNode);
        if (resets.length && f.setters.some(s => s < n.start)) out.push({ rule: 'stuck-wait', fn: name(), sig: `.${memberName(n.callee)}:${resets.sort().join(';')}` });
      }
    }
    // effect-race: an effect that waits and sets state, with a cleanup or an abort
    if (n.type === 'CallExpression' && /^use(Layout)?Effect$/.test(calleeName(n.callee) ?? '')) {
      const cb = unwrap(n.arguments[0]);
      if (cb && isFunction(cb) && cb.body?.type === 'BlockStatement') {
        let waits = false, sets = false;
        walk(cb.body, m => { if (m.type === 'AwaitExpression' || (m.type === 'CallExpression' && memberName(m.callee) === 'then')) waits = true; if (isSetter(m)) sets = true; });
        if (waits && sets) {
          const where = nameOf([...parents, n]) || 'effect';
          for (const s of cb.body.body) {
            if (s.type === 'ReturnStatement' && s.argument) out.push({ rule: 'effect-race', fn: where, sig: `cleanup:${txt(s.argument)}` });
          }
          walk(cb.body, m => {
            if (m.type === 'NewExpression' && calleeName(m.callee) === 'AbortController') out.push({ rule: 'effect-race', fn: where, sig: 'abort' });
            if (m.type === 'VariableDeclarator' && m.id?.type === 'Identifier' && /cancel|ignore|mounted|active|stale|current|alive/i.test(m.id.name)) out.push({ rule: 'effect-race', fn: where, sig: `flag:${m.id.name}` });
          });
        }
      }
    }
    // timer-overlap: a clearTimeout next to a setTimeout
    if (n.type === 'CallExpression' && /^clear(Timeout|Interval)$/.test(calleeName(n.callee) ?? '') && fnNode) {
      const outer = parents.filter(isFunction)[0] ?? fnNode;
      let timer = false;
      walk(outer, m => { if (m.type === 'CallExpression' && /^set(Timeout|Interval)$/.test(calleeName(m.callee) ?? '')) timer = true; });
      if (timer) out.push({ rule: 'timer-overlap', fn: name(), sig: txt(n) });
    }
    // double-submit: an early return on a busy value, or a disabled/loading prop on a control that submits
    if (n.type === 'IfStatement' && fnNode && setsAndWaits(fnNode) && returns(n.consequent) && BUSY.test(txt(n.test))) {
      out.push({ rule: 'double-submit', fn: name(), sig: `guard:${txt(n.test)}` });
    }
    if (n.type === 'JSXOpeningElement') {
      const attrs = n.attributes.filter(a => a.type === 'JSXAttribute');
      const an = a => (a.name?.type === 'JSXIdentifier' ? a.name.name : '');
      const acts = attrs.some(a => /^(onClick|onSubmit|onPress|onConfirm|onAction)$/.test(an(a)) || (an(a) === 'type' && /submit/.test(txt(a))));
      if (acts) for (const a of attrs) {
        if (/^(disabled|isDisabled|loading|isLoading|isPending|aria-busy|isSubmitting)$/.test(an(a)) && a.value && BUSY.test(txt(a.value))) {
          out.push({ rule: 'double-submit', fn: name() || 'module', sig: `jsx:${an(a)}=${txt(a.value)}` });
        }
      }
    }
    // late-answer: a run-number or abort check after an await
    if (fnNode && (n.type === 'BinaryExpression' && /^[!=]==?$|^[<>]=?$/.test(n.operator) || (n.type === 'MemberExpression' && keyName(n.property) === 'aborted'))) {
      const f = factsOf(fnNode);
      if (n.start > f.firstAwait && f.setters.length && RUN.test(txt(n))) out.push({ rule: 'late-answer', fn: name(), sig: txt(n) });
    }
  });
  return out;
}

function returns(s) {
  if (!s) return false;
  if (s.type === 'ReturnStatement') return true;
  return s.type === 'BlockStatement' && s.body.length > 0 && s.body.length <= 2 && s.body[s.body.length - 1].type === 'ReturnStatement';
}

function memberName(c) { const u = unwrap(c); return u?.type === 'MemberExpression' ? keyName(u.property, u.computed) : null; }
function calleeName(c) { const u = unwrap(c); return u?.type === 'Identifier' ? u.name : memberName(u); }

/** A state write: `setX(…)`, `this.setState(…)`, `this.x = …`, `dispatch(…)`, `x.value = …` is left out. */
function isSetter(n) {
  if (n.type === 'CallExpression') {
    const name = calleeName(n.callee);
    return !!name && (/^set[A-Z]/.test(name) || name === 'setState' || name === 'dispatch');
  }
  if (n.type === 'AssignmentExpression') {
    const l = unwrap(n.left);
    return l?.type === 'MemberExpression' && unwrap(l.object)?.type === 'ThisExpression';
  }
  return false;
}

/** The dotted name of the named functions and classes around a node: `Component.onSave`. */
function nameOf(parents) {
  const names = [];
  for (let i = 0; i < parents.length; i++) {
    const n = parents[i], p = parents[i - 1];
    let name = null;
    if (n.type === 'ClassDeclaration' || n.type === 'ClassExpression') name = n.id?.name ?? null;
    else if (isFunction(n)) {
      if (n.id?.name) name = n.id.name;
      else if (p?.type === 'VariableDeclarator' && p.id?.type === 'Identifier') name = p.id.name;
      else if (p && /^(MethodDefinition|PropertyDefinition|Property)$/.test(p.type)) name = keyName(p.key, p.computed);
      else if (p?.type === 'CallExpression') {
        // a callback: `useCallback(fn)` is named by its variable; other callbacks add nothing
        const q = parents[i - 2];
        if (q?.type === 'VariableDeclarator' && q.id?.type === 'Identifier') name = q.id.name;
      }
    }
    if (name && names[names.length - 1] !== name) names.push(name);
  }
  return names.join('.');
}

async function byShape() {
  const log = git('log', `--since=${since}`, '--no-merges', '-G', PICKAXE, '--format=%H%x1f%ad%x1f%s', '--date=short', '--', ...pathspec);
  const commits = log.split('\n').filter(Boolean).map(l => { const [sha, date, subject] = l.split('\x1f'); return { sha, date, subject }; });
  const found = [];
  const seen = new Set();
  let checked = 0, unparsed = 0;
  for (const c of commits) {
    for (const file of sourceFiles(c.sha)) {
      const after = show(c.sha, file);
      if (after == null) continue;
      const before = show(`${c.sha}^`, file) ?? '';
      checked++;
      const a = await constructs(file, after), b = before ? await constructs(file, before) : [];
      if (!a || !b) { unparsed++; continue; }
      // new: the function had fewer constructs of the rule before (the text inside may have changed for other
      // reasons), and the function itself is older than the commit (a new component is a feature, not a fix)
      const count = new Map();
      for (const x of b) { const k = `${x.rule}|${x.fn}`; count.set(k, (count.get(k) ?? 0) + 1); }
      for (const x of a) {
        const k = `${x.rule}|${x.fn}`;
        if ((count.get(k) ?? 0) > 0) { count.set(k, count.get(k) - 1); continue; }
        if (!before || !b.fns.has(x.fn)) continue;
        const key = `${c.sha}|${file}|${x.rule}|${x.fn}`;
        if (seen.has(key)) continue;
        seen.add(key);
        found.push({ ...c, file, rule: x.rule, fn: x.fn, construct: x.sig });
      }
    }
  }
  return { commits: commits.length, filesChecked: checked, unparsed, found };
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const head = git('rev-parse', 'HEAD').trim();
  const words = byWords();
  const shape = await byShape();
  let picked = shape.found;
  if (shapeCap) {
    // keep at most `shapeCap` per rule, at random, so one busy rule does not drown the rest
    const rand = mulberry32(seed + 1);
    const byRule = Map.groupBy(picked, x => x.rule);
    picked = [...byRule.values()].flatMap(list => list.map(x => [rand(), x]).sort((p, q) => p[0] - q[0]).slice(0, shapeCap).map(p => p[1]));
  }
  console.log(JSON.stringify({
    repo: basename(repo), head, since, paths,
    words: { pattern: WORDS, matched: words.matched, sampled: words.picked.length, seed, commits: words.picked },
    shape: { commits: shape.commits, filesChecked: shape.filesChecked, unparsed: shape.unparsed, confirmed: shape.found.length, kept: picked.length, candidates: picked },
  }, null, 1));
}
