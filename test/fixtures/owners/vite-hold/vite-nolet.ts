// Cut of plumb's src/hosts/vite.ts at b403f96 (lines 37–111 and 128–145): the `plumb()` factory whose closure variables
// hold the hot-update hold. `held` is the state: undefined between transactions, a Held while one apply-all writes.
import type { ModuleNode, Plugin, ViteDevServer } from 'vite';
import { resolve } from 'node:path';
import type { Session } from '../session/index.js';
interface Held { files: Set<string>; modules: Map<string, ModuleNode>; full: boolean; timer: NodeJS.Timeout; ending?: { expected: Set<string>; timer: NodeJS.Timeout } }
type Transaction = { phase: 'start' } | { phase: 'progress' } | ({ phase: 'end' } & Record<string, unknown>);
interface Entry { session: Promise<Session>; owners: Set<symbol>; restarting: number }
const registry = new Map<string, Entry>();
async function dispose(id: string, entry: Entry): Promise<void> { if (entry.owners.size || entry.restarting) return; registry.delete(id); }

let held: Held | undefined;   // hoisted out of plumb(): no longer the function's own state
export function plumb(options: { root?: string } = {}): Plugin {
  let restarts = 0;
  let release: (() => Promise<void>) | undefined;
  let root: string;
  // One apply-all is one transaction against Vite's hot updates: every file it writes is held (handleHotUpdate /
  // hotUpdate return nothing for it), the page is told the whole result first, then one release follows. If the
  // transaction dies, whatever is held goes out after five seconds of silence.
  let hotServer: ViteDevServer | undefined;
  const released = new Map<string, { until: number }>();
  const releaseHeld = () => {
    const current = held; held = undefined;
    if (!current) return;
    clearTimeout(current.timer); clearTimeout(current.ending?.timer);
    if (!hotServer || !current.files.size) return;
    for (const file of current.files) released.set(file, { until: Date.now() + 2000 });
    if (current.full || !current.modules.size) hotServer.ws.send({ type: 'full-reload', path: '*' });
    else for (const module of current.modules.values()) {
      const server = hotServer;
      const reload = async () => { await server.reloadModule(module); };
      void reload().catch(() => server.ws.send({ type: 'full-reload', path: '*' }));
    }
  };
  const echo = async (file: string): Promise<boolean> => {
    const entry = released.get(file);
    if (!entry) return false;
    released.delete(file);
    return Date.now() <= entry.until;
  };
  const alive = () => { if (held && !held.ending) { clearTimeout(held.timer); held.timer = setTimeout(() => releaseHeld(), 5000); } };
  const onTransaction = (event: Transaction) => {
    if (event.phase === 'start') { releaseHeld(); held = { files: new Set(), modules: new Map(), full: false, timer: setTimeout(() => releaseHeld(), 5000) }; return; }
    if (event.phase === 'progress') { alive(); return; }
    const { phase: _phase, ...data } = event;
    hotServer?.ws.send({ type: 'custom', event: 'plumb:applied', data });
    if (!held) return;
    const expected = new Set(((data.undo as { file: string }[] | undefined) ?? []).map(entry => resolve(root, entry.file)));
    held.ending = { expected, timer: setTimeout(releaseHeld, 2000) };
    if ([...expected].every(file => held!.files.has(file))) releaseHeld();
  };
  const hold = async (file: string, modules: readonly ModuleNode[], read: () => string | Promise<string>): Promise<[] | undefined> => {
    if (!file.startsWith(root + '/') || file.includes('/node_modules/')) return undefined;
    if (!held || !hotServer) return await echo(file) ? [] : undefined;
    held.files.add(file); alive();
    for (const module of modules) held.modules.set(module.id ?? module.url, module);
    if (!modules.length || file.endsWith('.css') && /@theme\b/.test(await Promise.resolve(read()).catch(() => ''))) held.full = true;
    if (held.ending && [...held.ending.expected].every(seen => held!.files.has(seen))) releaseHeld();
    return [];
  };
  return {
    name: 'plumb',
    configResolved(config) { root = config.root; },
    handleHotUpdate(context) { return hold(context.file, context.modules, context.read); },
    configureServer(server) {
      hotServer = server;
      const id = JSON.stringify(options);
      let entry = registry.get(id);
      if (!entry) { entry = { session: Promise.reject(new Error('no session in this cut')), owners: new Set(), restarting: 0 }; registry.set(id, entry); }
      const owned = entry, owner = Symbol(); owned.owners.add(owner);
      void owned.session.then(session => session.on('transaction', onTransaction)).catch(() => {});
      const relinquish = async () => { owned.owners.delete(owner); releaseHeld();
        void owned.session.then(session => session.off('transaction', onTransaction)).catch(() => {}); await dispose(id, owned); };
      void release?.();
      release = relinquish;
      const restart = server.restart;
      server.restart = async (...args) => {
        owned.restarting++; restarts++;
        try { await restart.apply(server, args); }
        finally { owned.restarting--; restarts--; await relinquish(); }
      };
      server.httpServer?.once('close', () => { if (!owned.restarting) void relinquish(); });
    },
    async closeBundle() { if (!restarts) { await release?.(); release = undefined; } },
  };
}

export default plumb;
