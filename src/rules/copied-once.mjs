// @ts-check
// sm/copied-once (spec 21.3.1): a component copies a prop or a hook's answer into its own state once, when it mounts
// (`useState(props.x)`, `useState(data?.x)`, `useForm({ defaultValues: user })`), the state can be edited, and nothing
// puts the source into it again. When the source changes or finishes loading, the page keeps showing the first value.
// Reported (as advice) for a request's data that the code expects to be missing at mount; props and store values are
// followed but not reported (see `report`).
// Built from the mined fixes in bench/recall (cal.com ProfileView, Supabase's forms).
import { finding } from '../findings.mjs';
import { walk, unwrap, isFunction, isReference, keyName } from '../parse.mjs';
import { topLevelFunctions } from '../machine.mjs';
import { evidenceOf } from '../usages.mjs';

/** @typedef {import('../parse.mjs').Node} Node */
/** @typedef {{ roots: Set<string>, from: string, answer?: boolean | 'whole', prop?: string }} Source what a name's value comes from: the props and hook
 *   answers behind it; `answer` when it is a request's data (`const { data } = useQuery()`), `'whole'` for the hook's whole answer */

const EFFECTS = new Set(['useEffect', 'useLayoutEffect', 'useInsertionEffect']);
/** Hooks whose answer is the same value for the component's whole life, or is state of its own (not a copy to keep fresh). */
const STABLE = /^use(State|Reducer|Ref|Id|Callback|Transition|DeferredValue|ImperativeHandle|Form|FormContext|FieldArray|Controller|Dispatch|AppDispatch|Store|Translation|Translations|T|I18n|Intl|Locale|Lingui|Theme|Styles|ClassNames|Navigate|Navigation|History|Router|QueryClient|ApolloClient|Mutation|Toast|Toasts|Snackbar|Analytics|Tracking|Telemetry|Event|EventCallback|Latest|Stable\w*|Constant|Disclosure|Boolean|Toggle|Debounce\w*|Throttle\w*|Previous|MediaQuery|Breakpoint\w*|IsMobile|IsMounted|Mounted|FirstRender|WindowSize|Hotkeys?|KeyPress|Click\w*|Outside\w*|Hover|Focus\w*|Measure|Size|Resize\w*|Scroll\w*|Intersection\w*|InView|Animat\w*|Spring\w*|Motion\w*|Atom|SetAtom|RecoilState|SetRecoilState|LocalStorage|SessionStorage|Persisted\w*|Cookie\w*|Memo|Sync\w*|Subscription|Interval|Timeout|Timer)$/;
/** A hook that makes a request, by its name: its whole answer read as `.data` is the request's data. */
const REQUEST = /(Query|Queries|SWR|Fetch|Request)$|^use(SWR|Fetch|Get|Load)/;
/** A prop the parent hands over as a starting value on purpose, or one that is not data. */
const ONE_TIME = /^(initial|default|start|seed|children$|className$|style$|key$|ref$|id$|on[A-Z])|Snapshot$/;
/** Calls on a form that put values into it. */
const FORM_WRITES = new Set(['reset', 'setValue', 'resetField', 'setValues', 'resetForm', 'setFieldValue', 'setFieldsValue', 'resetFields', 'replace']);

/**
 * @param {string} file @param {any} parsed @param {any[]} machines @param {any} facts
 * @param {ReturnType<Awaited<ReturnType<typeof import('../usages.mjs').openUsages>>['open']> | null} [usages]
 * @returns {any[]} findings
 */
export function copiedOnce(file, parsed, machines, facts, usages = null) {
  void machines; void facts;
  /** @type {any[]} */
  const out = [];
  if (!/\.[jt]sx$/.test(file)) return out;
  for (const [name, fn] of topLevelFunctions(parsed.program)) {
    if (!/^[A-Z]/.test(name) || fn.body?.type !== 'BlockStatement') continue;
    component(file, parsed, name, fn, out, usages);
  }
  return out;
}

/** @param {string} file @param {any} parsed @param {string} name @param {Node} fn @param {any[]} out @param {any} usages */
function component(file, parsed, name, fn, out, usages) {
  /** @type {Map<string, Source>} */
  const sources = new Map();
  /** the whole-props object's name, when the component takes `props` @type {string | null} */
  let propsName = null;
  const p = fn.params?.[0]?.type === 'AssignmentPattern' ? fn.params[0].left : fn.params?.[0];
  if (p?.type === 'Identifier') propsName = p.name;
  if (p?.type === 'ObjectPattern') {
    for (const prop of p.properties) {
      if (prop.type !== 'Property') continue;
      const key = keyName(prop.key, prop.computed);
      const local = prop.value?.type === 'AssignmentPattern' ? prop.value.left : prop.value;
      if (!key || local?.type !== 'Identifier' || ONE_TIME.test(key) || ONE_TIME.test(local.name)) continue;
      sources.set(local.name, { roots: new Set([local.name]), from: `the prop \`${key}\``, prop: key });
    }
  }

  /** The sources an expression reads. A function's body counts: a lazy initialiser and a memo read what they close over. @param {Node | null | undefined} expr */
  const reads = expr => {
    /** @type {Map<string, Source>} */
    const found = new Map();
    if (!expr) return found;
    walk(expr, (n, parents) => {
      if (n.type === 'Identifier' && sources.has(n.name) && isReference(n, parents[parents.length - 1] ?? { type: 'ExpressionStatement' })) {
        const s = /** @type {Source} */ (sources.get(n.name));
        const up = parents[parents.length - 1];
        // a prop that is called is a function of the parent, not a value to copy (`getAppData('currency')`)
        if (s.prop && up?.type === 'CallExpression' && unwrap(up.callee) === n) return;
        const data = s.answer === 'whole' && up?.type === 'MemberExpression' && up.object === n && !up.computed && up.property?.name === 'data';
        found.set(n.name, s.answer === 'whole' ? { ...s, answer: data } : s);
      }
      if (propsName && n.type === 'MemberExpression' && !n.computed && n.object?.type === 'Identifier' && n.object.name === propsName && n.property?.type === 'Identifier' && !ONE_TIME.test(n.property.name)) {
        const key = `${propsName}.${n.property.name}`;
        found.set(key, { roots: new Set([key, n.property.name]), from: `the prop \`${n.property.name}\``, prop: n.property.name });
      }
    });
    return found;
  };

  /** @type {{ state: string, setter: string, init: Node, decl: Node }[]} */
  const states = [];
  /** @type {{ form: string | null, names: Set<string>, writers: Set<string>, init: Node, decl: Node, call: Node }[]} */
  const forms = [];
  for (const stmt of fn.body.body) {
    if (stmt.type !== 'VariableDeclaration') continue;
    for (const d of stmt.declarations) {
      const init = unwrap(d.init);
      if (!init) continue;
      const hook = init.type === 'CallExpression' ? hookName(init) : null;
      if (hook === 'useState') {
        const [x, set] = d.id?.type === 'ArrayPattern' ? d.id.elements : [];
        if (x?.type === 'Identifier' && set?.type === 'Identifier' && init.arguments[0]) states.push({ state: x.name, setter: set.name, init: init.arguments[0], decl: d });
        continue;
      }
      if (hook === 'useForm') {
        const opts = unwrap(init.arguments[0]);
        const props = opts?.type === 'ObjectExpression' ? opts.properties : [];
        const get = (/** @type {string} */ k) => props.find((/** @type {Node} */ q) => q.type === 'Property' && keyName(q.key, q.computed) === k);
        // `values` keeps the form on its source by itself
        if (get('defaultValues') && !get('values')) forms.push({ form: d.id?.type === 'Identifier' ? d.id.name : null, names: new Set(bound(d.id)), writers: new Set(), init: get('defaultValues').value, decl: d, call: init });
        continue;
      }
      if (hook === 'useMemo') {
        const r = reads(init);
        if (r.size) for (const b of bound(d.id)) sources.set(b, { roots: union(r), from: [...r.values()][0].from, answer: isAnswer(r), prop: [...r.values()].find(x => x.prop)?.prop });
        continue;
      }
      if (hook) {
        if (STABLE.test(hook)) continue;
        const text = `\`${hook}()\``;
        // a pair whose second name is a setter is state of its own (`const [x, setX] = useAtom(a)`)
        if (d.id?.type === 'ArrayPattern' && d.id.elements[1]?.type === 'Identifier' && /^set[A-Z]/.test(d.id.elements[1].name)) continue;
        // a request's data: `const { data: user } = useQuery()`, or the whole answer read as `query.data` later.
        // A suspense query has its data at mount
        const request = !/Suspense/.test(hook);
        const dataNames = new Set(d.id?.type === 'ObjectPattern' ? d.id.properties.filter((/** @type {Node} */ q) => q.type === 'Property' && keyName(q.key, q.computed) === 'data').flatMap((/** @type {Node} */ q) => bound(q.value)) : []);
        for (const b of bound(d.id, true)) sources.set(b, { roots: new Set([b]), from: text, answer: request && (d.id?.type === 'Identifier' ? (REQUEST.test(hook) ? 'whole' : false) : dataNames.has(b)) });
        continue;
      }
      // a plain value worked out from a source carries it on: `const user = data?.user`
      if (isFunction(init)) continue;
      // `const { reset } = form`: the form's own calls under their short names
      const ofForm = init.type === 'Identifier' && forms.find(f => f.form === init.name);
      if (ofForm) {
        for (const b of bound(d.id)) ofForm.names.add(b);
        if (d.id?.type === 'ObjectPattern') for (const q of d.id.properties) if (q.type === 'Property' && FORM_WRITES.has(keyName(q.key, q.computed) ?? '')) for (const b of bound(q.value)) ofForm.writers.add(b);
        continue;
      }
      const r = reads(init);
      if (r.size) for (const b of bound(d.id)) sources.set(b, { roots: union(r), from: [...r.values()][0].from, answer: isAnswer(r), prop: [...r.values()].find(x => x.prop)?.prop });
    }
  }
  if (!states.length && !forms.length) return;

  /** @param {Node} expr @param {Set<string>} roots */
  const readsRoot = (expr, roots) => [...reads(expr).values()].some(s => [...s.roots].some(r => roots.has(r)));

  // every effect, and every call anywhere in the component
  /** @type {{ cb: Node, deps: Node | null }[]} */
  const effects = [];
  /** @type {{ node: Node, parents: Node[] }[]} */
  const calls = [];
  /** @type {Map<string, number>} */
  const mentions = new Map();
  walk(fn.body, (n, parents) => {
    if (n.type === 'Identifier') mentions.set(n.name, (mentions.get(n.name) ?? 0) + 1);
    if (n.type !== 'CallExpression') return;
    calls.push({ node: n, parents: [...parents] });
    if (EFFECTS.has(hookName(n) ?? '') && n.arguments[0] && isFunction(unwrap(n.arguments[0]))) effects.push({ cb: unwrap(n.arguments[0]), deps: n.arguments[1] ? unwrap(n.arguments[1]) : null });
  });

  /**
   * Whether something puts the source into the copy again: a write that reads the source, a write under a test that
   * reads it (`if (prev !== value) { … }`), or a write in an effect that re-runs on it.
   * @param {(call: Node) => boolean} isWrite @param {Set<string>} roots
   */
  const resets = (isWrite, roots) => calls.some(({ node, parents }) => {
    if (!isWrite(node)) return false;
    if (node.arguments.some((/** @type {Node} */ a) => readsRoot(a, roots))) return true;
    if (parents.some(q => (q.type === 'IfStatement' || q.type === 'ConditionalExpression') && readsRoot(q.test, roots))) return true;
    const eff = effects.find(e => parents.includes(e.cb));
    // an effect with no dependency list runs after every render; one that lists or reads the source re-runs on it
    return !!eff && (!eff.deps || eff.deps.type !== 'ArrayExpression' || readsRoot(eff.deps, roots) || readsRoot(eff.cb, roots));
  });

  const report = (/** @type {Node} */ node, /** @type {Node} */ init, /** @type {string} */ detail, /** @type {Map<string, Source>} */ r, /** @type {string} */ what, /** @type {string} */ fixReset, /** @type {(call: Node) => boolean} */ isWrite) => {
    // reported only where the code itself says the value can be missing at mount: a request's data, read with `?.` or
    // a fallback. A prop, a store's value or a URL's is most often there from the start (a dialog mounted when opened,
    // a parent that waits, a `key`): on seven apps those were right 2 times in 20 read, so they are not reported.
    // Advice, not an error: the seven apps gave only two findings of this kind, too few to hold the 0.75 bar
    const loading = [...r.entries()].find(([, s]) => s.answer === true);
    if (!loading || !allowsMissing(init)) return fromParent(node, detail, r, what, fixReset, isWrite);
    const [src, info] = loading;
    const level = 'advice';
    const isProp = info.from.startsWith('the prop') && (src.includes('.') || info.from.includes(`\`${src}\``));
    const shown = isProp ? info.from : `\`${src}\` (from ${info.from})`;
    out.push(finding({
      rule: 'sm/copied-once', level, file, lines: parsed.lines, node, machine: null, scope: name, detail,
      message: `\`${name}()\` copies ${shown} into ${what} once, when it mounts, and nothing puts it in again: when ${isProp ? info.from : `\`${src}\``} changes or finishes loading, ${what} still ${what.endsWith("values") ? "hold" : "holds"} the first value and the page shows the old one, unless its parent remounts it with a \`key\`.`,
      fix: `${fixReset}, or give \`<${name}>\` a \`key\` that changes with it, or work the value out while rendering instead of copying it.`,
    }));
  };

  /**
   * A prop (spec 21.4): reported only where a file that renders this component shows the prop can change while the
   * component stays mounted. The parent passes its own state or a hook's data, gives the element no `key`, and does
   * not mount it under an open, visible or loading test. No such site, or no site at all (a page, a library's export):
   * nothing is said.
   */
  const fromParent = (/** @type {Node} */ node, /** @type {string} */ detail, /** @type {Map<string, Source>} */ r, /** @type {string} */ what, /** @type {string} */ fixReset, /** @type {(call: Node) => boolean} */ isWrite) => {
    if (!usages) return;
    // any write to the copy from an effect is taken as a reset: dialogs that stay mounted put the value in again when
    // they are shown, often through a ref (Supabase's PolicyEditorModal)
    if (calls.some(({ node: c, parents }) => isWrite(c) && effects.some(e => parents.includes(e.cb)))) return;
    for (const prop of new Set([...r.values()].map(s => s.prop).filter(Boolean))) {
      const hits = usages.live(name, prop, 'mounted');
      if (!hits.length) continue;
      const { chain, given } = hits[0];
      const [site, ...above] = chain;
      const top = chain[chain.length - 1];
      const where = (/** @type {any} */ s) => `${s.parent ? `\`${s.parent}\` ` : ''}(${s.file}:${s.line})`;
      const gives = `${given.kind === 'state' ? 'its own state' : 'data from a hook'} for it`;
      const how = above.length ? `${where(site)} hands it down from ${where(top)}, which passes ${gives}` : `${where(site)} passes ${gives}`;
      const more = hits.length > 1 ? ` (and ${hits.length - 1} more ${hits.length === 2 ? 'place' : 'places'})` : '';
      out.push({ ...finding({
        rule: 'sm/copied-once', level: 'advice', file, lines: parsed.lines, node, machine: null, scope: name, detail,
        message: `\`${name}()\` copies the prop \`${prop}\` into ${what} once, when it mounts, and nothing puts it in again. ${how}${more} and keeps \`<${name}>\` mounted with no \`key\`: when that value changes, ${what} still ${what.endsWith('values') ? 'hold' : 'holds'} the first value and the page shows the old one.`,
        fix: `${fixReset}, or give \`<${name}>\` a \`key\` that changes with it in ${site.file}:${site.line}, or work the value out while rendering instead of copying it.`,
      }), evidence: chain.map(evidenceOf), _prop: true });
      return;
    }
  };

  for (const s of states) {
    const r = reads(s.init);
    if (!r.size) continue;
    // editable: the setter is used somewhere besides its own declaration
    if ((mentions.get(s.setter) ?? 0) < 2) continue;
    const roots = union(r);
    const isWrite = (/** @type {Node} */ c) => unwrap(c.callee)?.type === 'Identifier' && unwrap(c.callee).name === s.setter;
    if (resets(isWrite, roots)) continue;
    report(s.decl, s.init, s.state, r, `\`${s.state}\``, `Reset it in an effect on the source (\`useEffect(() => ${s.setter}(…), [${[...r.keys()][0]}])\`)`, isWrite);
  }
  for (const f of forms) {
    const r = reads(f.init);
    if (!r.size) continue;
    const roots = union(r);
    const isWrite = (/** @type {Node} */ c) => {
      const callee = unwrap(c.callee);
      if (callee?.type === 'Identifier') return f.writers.has(callee.name) || (FORM_WRITES.has(callee.name) && f.names.has(callee.name));
      if (callee?.type !== 'MemberExpression' || callee.property?.type !== 'Identifier' || !FORM_WRITES.has(callee.property.name)) return false;
      const obj = unwrap(callee.object);
      return obj?.type === 'Identifier' && (obj.name === f.form || f.names.has(obj.name));
    };
    if (resets(isWrite, roots)) continue;
    report(f.decl, f.init, `form:${f.form ?? 'useForm'}`, r, `the form's default values`, `Reset the form in an effect on the source (\`useEffect(() => ${f.form ? `${f.form}.` : ''}reset(…), [${[...r.keys()][0]}])\`), or pass \`values\` instead of \`defaultValues\``, isWrite);
  }
}

/** `useState`, `React.useState`, `trpc.viewer.me.useQuery`: the last name of a call when it is a hook's. @param {Node} call */
function hookName(call) {
  const c = unwrap(call.callee);
  const name = c?.type === 'Identifier' ? c.name : c?.type === 'MemberExpression' && !c.computed && c.property?.type === 'Identifier' ? c.property.name : null;
  return name && /^use[A-Z]/.test(name) ? name : null;
}

/** The names a declaration's left side binds. `data` skips what a query hook returns beside its data. @param {Node | null | undefined} id @param {boolean} [data] @returns {string[]} */
function bound(id, data = false) {
  if (!id) return [];
  if (id.type === 'Identifier') return [id.name];
  if (id.type === 'AssignmentPattern') return bound(id.left, data);
  if (id.type === 'RestElement') return bound(id.argument, data);
  if (id.type === 'ArrayPattern') return id.elements.flatMap((/** @type {Node} */ e) => bound(e, data));
  if (id.type === 'ObjectPattern') {
    return id.properties.flatMap((/** @type {Node} */ q) => {
      if (q.type !== 'Property') return bound(q, data);
      const key = keyName(q.key, q.computed) ?? '';
      // a hook's flags and functions are not values to copy (`isLoading`, `refetch`, `mutate`)
      if (data && /^(is[A-Z]|has[A-Z]|set[A-Z]|on[A-Z]|handle[A-Z]|refetch|mutate|mutateAsync|fetch[A-Z]?|status$|error$|loading$|t$)/.test(key)) return [];
      return bound(q.value, data);
    });
  }
  return [];
}

/** @param {Map<string, Source>} r */
function union(r) {
  return new Set([...r.values()].flatMap(s => [...s.roots]));
}

/** @param {Map<string, Source>} r */
function isAnswer(r) {
  return [...r.values()].some(s => s.answer === true);
}

/** `data?.x`, `data || fallback`, `data ?? fallback`: the code expects the value to be missing sometimes. @param {Node} expr */
function allowsMissing(expr) {
  let yes = false;
  walk(expr, n => {
    if (n.type === 'ChainExpression' || n.optional === true || (n.type === 'LogicalExpression' && (n.operator === '||' || n.operator === '??'))) yes = true;
  });
  return yes;
}
