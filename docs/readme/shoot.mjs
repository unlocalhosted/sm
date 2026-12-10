// Photographs art.html into this folder at twice its size, so the README's pictures stay sharp. Needs Playwright where
// Node can find it (sm does not depend on it):   NODE_PATH=../plumb/node_modules node docs/readme/shoot.mjs
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const { chromium } = createRequire(import.meta.url)('playwright');
const art = pathToFileURL(`${here}art.html`).href;

const b = await chromium.launch(process.env.SM_CHROMIUM ? { executablePath: process.env.SM_CHROMIUM } : {});
try {
  const shoot = async (query, file, width, height, transparent = false) => {
    const p = await b.newPage({ viewport: { width, height }, deviceScaleFactor: 2 });
    await p.goto(`${art}?${query}`);
    await p.evaluate(() => document.fonts.ready);
    await p.waitForTimeout(200);
    await p.screenshot({ path: `${here}${file}`, clip: { x: 0, y: 0, width, height }, omitBackground: transparent });
    await p.close();
    console.log(`docs/readme/${file}`);
  };
  for (const scheme of ['light', 'dark']) await shoot(`part=head&scheme=${scheme}`, `head-${scheme}.png`, 1280, 400);
  // each feature's drawing in both schemes: ink on a see-through ground would vanish on a dark README
  for (const scheme of ['light', 'dark']) for (const name of ['data', 'orders', 'react', 'agents']) await shoot(`part=glyph&name=${name}&scheme=${scheme}`, `glyph-${name}-${scheme}.png`, 96, 96, true);
} finally { await b.close(); }
