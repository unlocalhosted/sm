// @ts-check
// The same model buildModel (src/model.mjs) writes in TLA+, written in Spock's language (spock.leostera.dev), step for
// step, so a check has the same states and the same verdict whichever checker runs it. Spock has no strings: every
// name the TLA+ model spells as a string (a state, an event, a flight, a machine, a kind of step, and "") is one
// variant of one closed type, `Name`, and the codec turns them back. The answers in the air are one set of `Air`, as
// in TLA+; `last` is a struct of names. Each check is a model of its own that extends `base`. A hand-written `tla`
// promise is TLA+ and is not translated: it is reported as an error that names the checkers that can run it.
import { cmp } from '../findings.mjs';
import { field } from '../model.mjs';

/** @typedef {import('../model.mjs').Member} Member @typedef {import('../model.mjs').Link} Link @typedef {import('../promises.mjs').Promise_} Promise_ */

/**
 * @param {Member[]} members @param {Link[]} links @param {Promise_[]} promises @param {number} bound
 * @returns {{ source: string, checks: { name: string, kind: string, why: string | null, model: string | null, message?: string }[], fields: Map<string, string>, names: string[] }}
 */
export function buildSpockModel(members, links, promises, bound) {
  const F = new Map(members.map(m => [m.id, field(m.id)]));
  const fid = (/** @type {string} */ id) => /** @type {string} */ (F.get(id));
  /** @type {Map<string, string>} */
  const code = new Map();
  /** A name as its variant. @param {string} s */
  const n = (s) => { if (!code.has(s)) code.set(s, `N${code.size}`); return /** @type {string} */ (code.get(s)); };
  for (const k of ['', 'init', 'push', 'landed', 'stale', 'ignored', 'dropped', 'orphaned', 'declined', 'lost', 'timeout']) n(k);
  /** An if-chain over cases, then the fallback; with no case, the fallback alone. @param {string[][]} cases [cond, value] @param {string} last */
  const chain = (cases, last) => cases.length ? `${cases.map(([c, v]) => `if ${c} { ${v} } else `).join('')}{ ${last} }` : last;
  const any = (/** @type {string[]} */ xs, /** @type {string} */ none = 'false') => xs.length ? xs.map(x => `(${x})`).join(' || ') : none;
  const L = [];
  const fns = [], actions = [], fair = [];
  for (const m of members) {
    const f = fid(m.id), c = m.c;
    n(f);
    for (const s of c.states) { n(s.name); for (const o of s.on) n(o.event); }
    for (const fl of c.flights) n(fl.name);
    const flying = c.states.filter(s => s.flight);
    const edges = c.states.flatMap(s => s.on.map(o => [s.name, o.event, o.to]));
    fns.push(`fn handles_${f}(s: Name, e: Name) -> Bool { ${any(edges.map(([s, e]) => `s == ${n(s)} && e == ${n(e)}`))} }`);
    fns.push(`fn target_${f}(s: Name, e: Name) -> Name { ${chain(edges.map(([s, e, t]) => [`s == ${n(s)} && e == ${n(e)}`, n(t)]), 's')} }`);
    fns.push(`fn declines_${f}(s: Name, e: Name) -> Bool { ${any(c.states.flatMap(s => s.ignores.map(e => `s == ${n(s.name)} && e == ${n(e)}`)))} }`);
    fns.push(`fn is_flight_${f}(s: Name) -> Bool { ${any(flying.map(s => `s == ${n(s.name)}`))} }`);
    fns.push(`fn flight_at_${f}(s: Name) -> Name { ${chain(flying.map(s => [`s == ${n(s.name)}`, n(/** @type {string} */ (s.flight))]), n(''))} }`);
    const bumps = m.facts.bumps.map(e => `e == ${n(e)}`);
    fns.push(`fn next_run_${f}(t: Name, e: Name, r: Int) -> Int { if ${c.token ? `is_flight_${f}(t) || ${any(bumps)}` : 'false'} { r + 1 } else { r } }`);
    fns.push(`fn starts_${f}(t: Name, r: Int) -> Set<Air> { if is_flight_${f}(t) { {Air { m: ${n(f)}, fl: flight_at_${f}(t), run: r, home: t }} } else { {} } }`);
  }
  // Spock reads `{ x }` in an expression as a set of one: a choice inside an expression goes through these
  fns.push('fn pick_name(c: Bool, a: Name, b: Name) -> Name { if c { a } else { b } }', 'fn pick_int(c: Bool, a: Int, b: Int) -> Int { if c { a } else { b } }',
    'fn pick_air(c: Bool, a: Set<Air>) -> Set<Air> { if c { a } else { {} } }');
  // the bound as TLC's CONSTRAINT: a state past it is checked, and nothing after it is explored
  fns.push(`fn bounded_runs(${members.map(m => `r_${fid(m.id)}: Int`).join(', ')}) -> Bool { ${members.map(m => `r_${fid(m.id)} <= BOUND + 2`).join(' && ') || 'true'} }`);

  const thenOf = (/** @type {string} */ mid, /** @type {string} */ e) => {
    /** @type {[string, string][]} */
    const out = [];
    const seen = new Set([mid]);
    const walk = (/** @type {string} */ from, /** @type {string} */ ev) => {
      for (const l of links) if (l.when === `${from}.${ev}`) for (const t of l.then) {
        const [tm, te] = [t.slice(0, t.indexOf('.')), t.slice(t.indexOf('.') + 1)];
        if (seen.has(tm)) continue;
        seen.add(tm); out.push([tm, te]); walk(tm, te);
      }
    };
    walk(mid, e);
    return out;
  };
  const guardOf = (/** @type {string} */ mid, /** @type {string} */ e) => links.filter(l => l.when === `${mid}.${e}` && (l.only.length || l.unless?.length)).map(l => {
    /** @type {Map<string, string[]>} */
    const by = new Map();
    const refs = l.only.length ? l.only : /** @type {string[]} */ (l.unless);
    for (const r of refs) { const [om, os] = [r.slice(0, r.indexOf('.')), r.slice(r.indexOf('.') + 1)]; by.set(om, [...(by.get(om) ?? []), os]); }
    return [...by].map(([om, ss]) => `${l.only.length ? '' : '!'}(${any(ss.map(s => `self.st_${fid(om)} == ${n(s)}`))})`).join(' && ');
  });
  /** The statements and the step that move `mid` by `e` and everything linked (buildModel's `move`). */
  const move = (/** @type {string} */ mid, /** @type {string} */ e, /** @type {string} */ kind, /** @type {string} */ flight, /** @type {string} */ air, /** @type {string | null} */ target = null) => {
    const f = fid(mid);
    const linked = thenOf(mid, e);
    const lines = [`let t0 = ${target ?? `target_${f}(self.st_${f}, ${n(e)})`};`, `let r0 = next_run_${f}(t0, ${n(e)}, self.run_${f});`];
    linked.forEach(([lm, le], i) => {
      const g = fid(lm), k = i + 1;
      lines.push(`let h${k} = handles_${g}(self.st_${g}, ${n(le)});`, `let t${k} = pick_name(h${k}, target_${g}(self.st_${g}, ${n(le)}), self.st_${g});`,
        `let r${k} = pick_int(h${k}, next_run_${g}(t${k}, ${n(le)}, self.run_${g}), self.run_${g});`);
    });
    lines.push('require r0 <= BOUND + 1;');
    const parts = [[f, 0], ...linked.map(([lm], i) => [fid(lm), i + 1])];
    const starts = parts.map(([g, k]) => k === 0 ? `starts_${g}(t0, r0)` : `pick_air(h${k}, starts_${g}(t${k}, r${k}))`).join(' | ');
    lines.push(`Self { ..self, ${parts.map(([g, k]) => `st_${g}: t${k}, run_${g}: r${k}`).join(', ')}, air: ${air} | ${starts}, last: Last { m: ${n(f)}, kind: ${kind}, from: self.st_${f}, event: ${n(e)}, to: t0, flight: ${flight} } }`);
    return lines.join('\n        ');
  };
  const keep = (/** @type {string} */ f, /** @type {string} */ kind, /** @type {string} */ e, /** @type {string} */ flight) =>
    `Self { ..self, air: self.air - {p}, last: Last { m: ${n(f)}, kind: ${kind}, from: self.st_${f}, event: ${e}, to: self.st_${f}, flight: ${flight} } }`;

  for (const m of members) {
    const f = fid(m.id), c = m.c;
    const pushedAll = new Set(m.facts.pushes ? [...m.facts.pushes, ...c.cancel] : [...c.states.filter(s => !s.flight).flatMap(s => s.on.map(o => o.event)), ...c.cancel]);
    const loose = new Set(m.facts.pushes ? c.states.filter(s => !s.flight).flatMap(s => s.on.map(o => o.event)).filter(e => !(m.facts.pushes ?? []).includes(e) && !c.cancel.includes(e)) : []);
    const events = [...new Set(c.states.flatMap(s => s.on.map(o => o.event)))].sort(cmp);
    for (const e of events) {
      // Pushed and Loose are fixed sets: an event in neither is never sent, and its action is left out
      const may = pushedAll.has(e) ? null : loose.has(e) ? `!is_flight_${f}(self.st_${f})` : undefined;
      if (may === undefined) continue;
      const a = `push_${f}_${e}`;
      actions.push(a);
      // spec 22.6: a way out the code turns off while a request is out is not taken then
      const held = m.facts.held?.[e] ?? [];
      // (\`@loading\`: that one state; a flight name: every state that waits on it)
      const out = c.states.filter(s => s.flight && (held.includes(s.flight) || held.includes(`@${s.name}`))).map(s => s.name);
      const free = out.length ? [`require !(${any(out.map(s => `self.st_${f} == ${n(s)}`))});`] : [];
      L.push(`    action ${a}(self) -> State {\n        ${[...(may ? [`require ${may};`] : []), `require handles_${f}(self.st_${f}, ${n(e)});`, ...free, ...guardOf(m.id, e).map(g => `require ${g};`), `require self.run_${f} < BOUND;`, move(m.id, e, n('push'), n(''), 'self.air')].join('\n        ')}\n    }`);
    }
    const answers = [...new Set(c.states.filter(s => s.flight).flatMap(s => s.on.map(o => o.event)))].sort(cmp);
    const answersFrom = (/** @type {string} */ home) => {
      const s = c.states.find(x => x.name === home);
      const out = (s?.on ?? []).map(o => o.event).filter(e => !c.cancel.includes(e));
      return m.facts.answers ? out.filter(e => /** @type {string[]} */ (m.facts.answers).includes(e)) : out;
    };
    const checked = c.flights.filter(x => x.checksPhase).map(x => x.name);
    for (const e of answers) {
      const homes = c.states.filter(s => s.flight && answersFrom(s.name).includes(e)).map(s => s.name);
      if (!homes.length) continue;
      const a = `land_${f}_${e}`;
      const home = c.flags.length && !c.field ? `handles_${f}(self.st_${f}, ${n(e)})` : `self.st_${f} == p.home`;
      const makes = Object.entries(m.facts.forced?.[e] ?? {}).sort(([x], [y]) => cmp(x, y)).flatMap(([h, by]) => Object.entries(by).sort(([x], [y]) => cmp(x, y)).map(([s, to]) => [h, s, to]));
      const leftKind = `if p.run != self.run_${f} { ${n('dropped')} } else if declines_${f}(self.st_${f}, ${n(e)}) { ${n('declined')} } else { ${n('ignored')} }`;
      L.push(`    action ${a}_taken(self, p: Air) -> State {\n        ${move(m.id, e, `if ${home} { ${n('landed')} } else { ${n('stale')} }`, 'p.fl', '(self.air - {p})')}\n    }`);
      L.push(`    action ${a}_left(self, p: Air) -> State {\n        ${keep(f, leftKind, n(e), 'p.fl')}\n    }`);
      let otherwise = `self.${a}_left(p)`;
      if ((m.facts.unguarded ?? []).includes(e) && makes.length) {
        fns.push(`fn made_${f}_${e}(h: Name, s: Name) -> Name { ${chain(makes.map(([h, s, to]) => [`h == ${n(h)} && s == ${n(s)}`, n(to)]), 's')} }`);
        L.push(`    action ${a}_forced(self, p: Air) -> State {\n        ${move(m.id, e, n('stale'), 'p.fl', '(self.air - {p})', `made_${f}_${e}(p.home, self.st_${f})`)}\n    }`);
        otherwise = `if !(${home}) && made_${f}_${e}(p.home, self.st_${f}) != self.st_${f} { self.${a}_forced(p) } else { self.${a}_left(p) }`;
      }
      const handed = `if (${any(checked.map(x => `p.fl == ${n(x)}`))}) && self.st_${f} != p.home { ${keep(f, n('orphaned'), n(e), 'p.fl')} } else `;
      L.push(`    action ${a}(self) -> State {\n        let p = one_of(self.air);\n        require p.m == ${n(f)};\n        require ${any(homes.map(h => `p.home == ${n(h)}`))};\n        ${handed}if p.run == self.run_${f} && handles_${f}(self.st_${f}, ${n(e)})${m.facts.pushes ? ` && ${home}` : ''} { self.${a}_taken(p) } else { ${otherwise} }\n    }`);
      actions.push(a); fair.push(a);
    }
    for (const fl of c.flights.filter(x => x.timeout)) {
      const e = /** @type {string} */ (fl.timeout);
      const homes = c.states.filter(s => s.flight === fl.name).map(s => s.name);
      const lose = `lose_${f}_${fl.name}`, to = `timeout_${f}_${fl.name}`;
      L.push(`    action ${lose}(self) -> State {\n        let p = one_of(self.air);\n        require p.m == ${n(f)} && p.fl == ${n(fl.name)};\n        ${keep(f, n('lost'), n(''), n(fl.name))}\n    }`);
      L.push(`    action ${to}(self) -> State {\n        ${[`require ${any(homes.map(h => `self.st_${f} == ${n(h)}`))};`, `require handles_${f}(self.st_${f}, ${n(e)});`, move(m.id, e, n('timeout'), n(fl.name), 'self.air')].join('\n        ')}\n    }`);
      actions.push(lose, to); fair.push(to);
    }
  }
  const first = members.filter(m => m.facts.pushes && m.c.states.some(s => s.name === m.c.initial && s.flight)).map(m => `starts_${fid(m.id)}(${n(m.c.initial)}, 0)`);
  L.unshift(`    action init() -> State {\n        State { ${members.map(m => `st_${fid(m.id)}: ${n(m.c.initial)}, run_${fid(m.id)}: 0`).join(', ')}, air: ${first.length ? first.join(' | ') : '{}'}, last: Last { m: ${n('')}, kind: ${n('init')}, from: ${n('')}, event: ${n('')}, to: ${n('')}, flight: ${n('')} } }\n    }`);
  L.push(actions.length ? `    action next(self) -> State {\n        any { ${actions.map(a => `self.${a}()`).join(', ')} }\n    }` : `    action next(self) -> State {\n        require false;\n        Self { ..self }\n    }`);
  L.push(`    fn bounded(self) -> Bool { bounded_runs(${members.map(m => `self.run_${fid(m.id)}`).join(', ')}) }`);
  L.push(`    fn no_late_move(self) -> Bool { self.last.kind != ${n('stale')} }`);
  /** @type {{ name: string, kind: string, why: string | null, model: string | null, message?: string }[]} */
  const checks = [{ name: 'noLateMove', kind: 'builtin', why: 'an answer from a state already left never moves its machine', model: 'check_noLateMove' }];
  const models = ['model check_noLateMove { ..base; invariants = [State::no_late_move]; }'];
  const split = (/** @type {string} */ r) => [fid(r.slice(0, r.indexOf('.'))), r.slice(r.indexOf('.') + 1)];
  for (const p of promises) {
    const fn = `promise_${p.name}`, model = `check_promise_${p.name}`;
    if (p.kind === 'tla') { checks.push({ name: p.name, kind: p.kind, why: p.why, model: null, message: `\`${p.name}\` is a TLA+ expression, which Spock cannot read: check it with \`--prover everystate\` or \`--prover tla-ts\`` }); continue; }
    if (p.kind === 'answered') { const [g, fl] = split(p.refs[0]); n(fl); L.push(`    fn ${fn}(self) -> Bool { !(self.last.kind == ${n('ignored')} && self.last.m == ${n(g)} && self.last.flight == ${n(fl)}) }`); }
    else if (p.kind === 'oneAtATime') { const [g, fl] = split(p.refs[0]); n(fl); L.push(`    fn ${fn}(self) -> Bool { { q for q in self.air if q.m == ${n(g)} && q.fl == ${n(fl)} && q.run == self.run_${g} }.len() <= 1 }`); }
    else if (p.kind === 'never') L.push(`    fn ${fn}(self) -> Bool { !(${p.refs.map(r => { const [g, s] = split(r); return `self.st_${g} == ${n(s)}`; }).join(' && ')}) }`);
    else if (p.kind === 'settles') L.push(`    fn ${fn}() -> Temporal { ${p.refs.map(r => { const [g, s] = split(r); return `leads_to(|s: State| s.st_${g} == ${n(s)}, |s: State| s.st_${g} != ${n(s)})`; }).join(' && ')} }`);
    else continue;
    checks.push({ name: p.name, kind: p.kind, why: p.why, model });
    models.push(`model ${model} { ..base; ${p.kind === 'settles' ? 'properties' : 'invariants'} = [State::${fn}]; }`);
  }
  const names = [...code.keys()];
  const head = [
    '// Generated by sm (docs/lld/provers-and-schemas.md). Do not edit: run `sm prove --prover spock` again.',
    ...names.map((s, i) => `// N${i} = ${JSON.stringify(s)}`),
    `type Name = ${names.map((_, i) => `| N${i}`).join(' ')};`,
    `const BOUND: Int = ${bound};`,
    'struct Air { m: Name, fl: Name, run: Int, home: Name }',
    'struct Last { m: Name, kind: Name, from: Name, event: Name, to: Name, flight: Name }',
    `struct State { ${members.map(m => `st_${fid(m.id)}: Name, run_${fid(m.id)}: Int`).join(', ')}, air: Set<Air>, last: Last }`,
    ...fns,
    'impl State {',
  ];
  const source = [...head, ...L, '}',
    `model base { init = State::init; next = State::next; deadlock = false; constraints = [State::bounded];${fair.length ? ` fairness = [${fair.map(a => `weakly_fair(|s: State| s.${a}())`).join(', ')}];` : ''} }`,
    ...models, ''].join('\n');
  return { source, checks, fields: F, names };
}

/** A Spock JSON trace as steps, names decoded. @param {any[]} trace @param {string[]} names @param {Map<string, string>} fields */
export function decodeSpockTrace(trace, names, fields) {
  const name = (/** @type {unknown} */ v) => { const i = /^N(\d+)$/.exec(String(v)); return i ? names[Number(i[1])] : String(v ?? ''); };
  return (trace ?? []).map(s => {
    const st = Object.fromEntries([...fields.values()].map(f => [f, name(s.state?.[`st_${f}`])]));
    const last = Object.fromEntries(Object.entries(s.state?.last ?? {}).map(([k, v]) => [k, name(v)]));
    return { st, last };
  });
}
