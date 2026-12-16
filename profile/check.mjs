// Checks every card: valid XML, an <svg> root with a title, no scripts or outside files,
// an embedded font, CSS-only animation with a reduced-motion fallback, and that it rasterises.
// `node profile/check.mjs --png` also writes PNGs (the finished, resting state) to profile/data/png/.
import { readFile, readdir, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { XMLValidator } from 'fast-xml-parser';
import sharp from 'sharp';

const here = dirname(fileURLToPath(import.meta.url));
const cardsDir = join(here, 'cards');
const pngDir = join(here, 'data', 'png');
const writePng = process.argv.includes('--png');
if (writePng) await mkdir(pngDir, { recursive: true });

const files = (await readdir(cardsDir)).filter((f) => f.endsWith('.svg')).sort();
let failed = 0;

for (const f of files) {
  const svg = await readFile(join(cardsDir, f), 'utf8');
  const problems = [];
  const valid = XMLValidator.validate(svg);
  if (valid !== true) problems.push(`invalid XML: ${valid.err.msg} (line ${valid.err.line})`);
  if (!/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/.test(svg)) problems.push('root is not <svg xmlns=...>');
  if (!/<title id="title">[^<]+<\/title>/.test(svg)) problems.push('missing <title>');
  if (/<script/i.test(svg)) problems.push('contains <script>');
  if (/\son[a-z]+=/i.test(svg)) problems.push('contains an event handler attribute');
  if (/:hover/.test(svg)) problems.push('uses :hover');
  if (/(?:href|src)="(?!#|data:)/.test(svg) || /url\((?!#|data:)/.test(svg)) problems.push('references an outside file');
  if (/<(foreignObject|image|animate|set)\b/.test(svg)) problems.push('uses a disallowed element');
  if (!/@font-face\{font-family:J;[^}]*base64/.test(svg)) problems.push('no embedded font');
  if (!/prefers-reduced-motion:reduce/.test(svg)) problems.push('no reduced-motion rule');
  try {
    const img = sharp(Buffer.from(svg));
    const meta = await img.metadata();
    if (!meta.width || !meta.height) problems.push('does not rasterise');
    if (writePng) await img.png().toFile(join(pngDir, f.replace(/\.svg$/, '.png')));
  } catch (e) {
    problems.push('rasterise failed: ' + e.message);
  }
  const kb = (svg.length / 1024).toFixed(1);
  if (problems.length) {
    failed++;
    console.log(`FAIL ${f} (${kb} KB)\n  - ${problems.join('\n  - ')}`);
  } else console.log(`ok   ${f} (${kb} KB)`);
}

// README: every card it references exists, and every image has alt text
const readme = await readFile(join(here, '..', 'README.md'), 'utf8');
const refs = [...readme.matchAll(/profile\/cards\/([\w-]+\.svg)/g)].map((m) => m[1]);
const missing = refs.filter((r) => !files.includes(r));
const noAlt = [...readme.matchAll(/<img\b[^>]*>/g)].filter((m) => !/alt="[^"]+"/.test(m[0]));
if (missing.length) { failed++; console.log('FAIL README references missing cards: ' + missing.join(', ')); }
if (noAlt.length) { failed++; console.log(`FAIL README has ${noAlt.length} <img> without alt text`); }
if (!missing.length && !noAlt.length) console.log(`ok   README.md (${new Set(refs).size} card files, all images have alt text)`);

console.log(failed ? `\n${failed} problem(s)` : `\nAll ${files.length} cards valid.`);
process.exit(failed ? 1 : 0);
