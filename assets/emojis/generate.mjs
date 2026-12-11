// Rebuild the bundled assets with: node assets/emojis/generate.mjs
// Lucide source SVGs are pinned and redistributed under assets/LUCIDE-LICENSE.txt.
import { readFile, writeFile } from 'node:fs/promises';
import { Resvg } from '@resvg/resvg-js';
import { EMOJI_KEYS } from '../../src/emojis.js';

const preview = [];

for (const key of EMOJI_KEYS) {
  const source = await readFile(new URL(`${key}.svg`, import.meta.url), 'utf8');
  // A graphite edge preserves visibility on Discord light surfaces; the pale
  // inner stroke stays crisp on dark surfaces. All paths retain Lucide geometry.
  const paths = source.slice(source.indexOf('>', source.indexOf('<svg')) + 1, source.lastIndexOf('</svg>'));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 32 32" fill="none" stroke-linecap="round" stroke-linejoin="round"><g transform="translate(4 4)"><g stroke="#667085" stroke-width="2.7">${paths}</g><g stroke="#F2F4F7" stroke-width="1.85">${paths}</g></g></svg>`;
  const png = new Resvg(svg, { fitTo: { mode: 'width', value: 128 } }).render().asPng();
  await writeFile(new URL(`${key}.png`, import.meta.url), png);
  const index = EMOJI_KEYS.indexOf(key);
  const x = 28 + (index % 7) * 132;
  const y = 70 + Math.floor(index / 7) * 154;
  preview.push(`<g transform="translate(${x} ${y})"><rect width="116" height="116" rx="18" fill="#2C303C"/><g transform="translate(20 14) scale(3.2)" fill="none" stroke-linecap="round" stroke-linejoin="round"><g stroke="#667085" stroke-width="2.7">${paths}</g><g stroke="#F2F4F7" stroke-width="1.85">${paths}</g></g><text x="58" y="140" text-anchor="middle" font-family="Arial,sans-serif" font-size="14" fill="#D0D5DD">${key}</text></g>`);
  console.log(`${key}.png · ${png.length} bytes`);
}

const sheet = `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="400" viewBox="0 0 960 400"><rect width="960" height="400" rx="24" fill="#20232D"/><text x="28" y="38" font-family="Arial,sans-serif" font-size="22" fill="#F2F4F7">Minimal Custom Emoji · Lucide</text>${preview.join('')}</svg>`;
await writeFile(new URL('preview.png', import.meta.url), new Resvg(sheet).render().asPng());
