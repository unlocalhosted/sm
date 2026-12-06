// Builds one mined fix's component, before or after its fix, into a folder `sm fault` can serve (SM_FIX, SM_SIDE).
// The component and the files listed in its fix.json are the app's own, byte for byte, taken from git. Every other
// import of theirs goes to the fix's hand-written stubs. An import with neither a real file nor a stub fails the build.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';

const here = dirname(fileURLToPath(import.meta.url));
const fix = process.env.SM_FIX ?? '', side = process.env.SM_SIDE ?? 'before';
const spec = JSON.parse(readFileSync(join(here, 'fixes', fix, 'fix.json'), 'utf8'));
const src = join(here, 'work', fix, side, 'src');
const root = join(src, spec.root);
const EXT = ['', '.ts', '.tsx', '.js', '.jsx', '/index.ts', '/index.tsx', '/index.js'];

/** @returns {import('vite').Plugin} */
function mount() {
  return {
    name: 'sm-fault-mount',
    enforce: 'pre',
    resolveId(source, importer) {
      if (source === '@target') return join(src, spec.target);
      if (source.startsWith('@repo/')) return this.resolve(join(src, source.slice(6)), importer, { skipSelf: true });
      // The name the app knows the module by: a relative import inside the app is named from the app's root.
      const logical = source.startsWith('.') && importer?.startsWith(root) ? relative(root, resolve(dirname(importer), source)) : source;
      if (spec.stubs[logical]) return join(here, 'fixes', fix, spec.stubs[logical]);
      if (!source.startsWith('.') && !source.startsWith('/')) for (const e of EXT) if (existsSync(join(root, source + e)) && e !== '' ) return join(root, source + e);
      return null;
    },
  };
}

export default {
  root: join(here, 'fixes', fix),
  plugins: [mount(), react()],
  logLevel: 'warn',
  build: { outDir: join(here, 'work', fix, side, 'dist'), emptyOutDir: true, minify: false },
};
