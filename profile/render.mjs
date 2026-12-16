// Draws every profile card twice (light and dark) into profile/cards/ and writes README.md.
// Cards are self-contained SVGs: CSS keyframes only, embedded subset font, no scripts or outside files.
import { readFile, writeFile, mkdir, readdir, unlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import * as simpleIcons from 'simple-icons';
import subsetFont from 'subset-font';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const cardsDir = join(here, 'cards');
const config = JSON.parse(await readFile(join(here, 'config.json'), 'utf8'));

// ---------------------------------------------------------------- data

const dataPath = join(here, 'data', 'github.json');
let data = null;
if (existsSync(dataPath)) {
  data = JSON.parse(await readFile(dataPath, 'utf8'));
}
const sample = !data;
if (sample) {
  console.log('render: no profile/data/github.json, using sample data (cards will say "Sample data").');
  data = makeSampleData();
}

// ---------------------------------------------------------------- helpers

const esc = (s) =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const r1 = (n) => Math.round(n * 10) / 10;
const CH = 0.6; // JetBrains Mono advance width, in em

function hashSeed(str) {
  let h = 2166136261;
  for (const c of str) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return h >>> 0;
}
function rng(seed) {
  let a = typeof seed === 'number' ? seed : hashSeed(seed);
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function wrap(text, maxChars) {
  const words = String(text).split(/\s+/).filter(Boolean);
  const lines = [];
  let line = '';
  for (const w of words) {
    if (!line) line = w;
    else if (line.length + 1 + w.length <= maxChars) line += ' ' + w;
    else {
      lines.push(line);
      line = w;
    }
  }
  if (line) lines.push(line);
  return lines;
}
function clampLines(lines, max) {
  if (lines.length <= max) return lines;
  const out = lines.slice(0, max);
  out[max - 1] = out[max - 1].replace(/\s*\S*$/, '') + '...';
  return out;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const fmtDate = (iso) => {
  const [y, m, d] = iso.split('-').map(Number);
  return `${MONTHS[m - 1]} ${d}, ${y}`;
};
const fmtNum = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

function hexToRgb(h) {
  const n = parseInt(h.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function rgbToHex([r, g, b]) {
  return '#' + [r, g, b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('').toUpperCase();
}
// n colours spread evenly along the given stops
function ramp(stops, n) {
  const rgb = stops.map(hexToRgb);
  return Array.from({ length: n }, (_, i) => {
    const t = n === 1 ? 1 : i / (n - 1);
    const pos = t * (rgb.length - 1);
    const k = Math.min(Math.floor(pos), rgb.length - 2);
    const f = pos - k;
    return rgbToHex(rgb[k].map((v, j) => v + (rgb[k + 1][j] - v) * f));
  });
}

// ---------------------------------------------------------------- themes

const THEMES = ['light', 'dark'].map((mode) => {
  const c = config.colors[mode];
  return {
    mode,
    ...c,
    accent: mode === 'light' ? c.levels[3] : c.levels[4], // readable accent text
    lit: mode === 'light' ? c.levels[3] : c.levels[4], // highlighted squares
    shades7: ramp(c.levels.slice(1), 7), // weakest -> strongest
  };
});

// ---------------------------------------------------------------- fonts

const fontDir = join(root, 'node_modules', '@fontsource', 'jetbrains-mono', 'files');
const FONTS = {
  400: await readFile(join(fontDir, 'jetbrains-mono-latin-400-normal.woff2')),
  700: await readFile(join(fontDir, 'jetbrains-mono-latin-700-normal.woff2')),
};

// ---------------------------------------------------------------- animation

// Every animated element loops: build (staggered), hold, clear, build again.
// The element's own (un-animated) style is always the finished card, so with
// prefers-reduced-motion the animation is simply removed.
const KINDS = {
  pop: { from: 'transform:scale(0);opacity:0', over: 'transform:scale(1.2);opacity:1', to: 'transform:scale(1);opacity:1' },
  fade: { from: 'opacity:0', to: 'opacity:1' },
  rise: { from: 'transform:translateY(10px);opacity:0', to: 'transform:translateY(0);opacity:1' },
  flip: { from: 'transform:scaleX(0);opacity:0', over: 'transform:scaleX(1.08);opacity:1', to: 'transform:scaleX(1);opacity:1' },
  drop: { from: 'transform:translateY(-90px);opacity:0', over: 'transform:translateY(3px);opacity:1', to: 'transform:translateY(0);opacity:1' },
  lit: { from: 'opacity:0;transform:scale(.6)', over: 'opacity:1;transform:scale(1.25)', to: 'opacity:1;transform:scale(1)' },
};

class Anim {
  constructor(T) {
    this.T = T;
    this.map = new Map();
  }
  pct(t) {
    return +((t / this.T) * 100).toFixed(2) + '%';
  }
  // returns the class string for an element of `kind` that starts building at `start` seconds
  cls(kind, start, dur = 0.45) {
    const maxStart = this.T * 0.62;
    start = Math.min(Math.round(start / 0.02) * 0.02, maxStart);
    const key = `${kind}|${start.toFixed(2)}|${dur}`;
    if (!this.map.has(key)) this.map.set(key, { name: 'k' + this.map.size.toString(36), kind, start, dur });
    return `a ${this.map.get(key).name}`;
  }
  // a band of light that moves `dx` to the right once per loop; invisible at rest
  sweep(start, dur, dx) {
    const key = `sweep|${start}|${dur}|${dx}`;
    if (!this.map.has(key)) this.map.set(key, { name: 'k' + this.map.size.toString(36), kind: 'sweep', start, dur, dx });
    return `a sw ${this.map.get(key).name}`;
  }
  css() {
    const T = this.T;
    let out =
      `.a{animation-duration:${T}s;animation-iteration-count:infinite;animation-fill-mode:both;` +
      `animation-timing-function:cubic-bezier(.2,.7,.3,1);transform-box:fill-box;transform-origin:50% 50%}` +
      `.sw{opacity:0;animation-timing-function:ease-in-out}`;
    for (const k of this.map.values()) {
      out += `.${k.name}{animation-name:${k.name}}`;
      if (k.kind === 'sweep') {
        const a = k.start, c = k.start + k.dur;
        out +=
          `@keyframes ${k.name}{0%,${this.pct(a)}{transform:translateX(0);opacity:0}` +
          `${this.pct(a + 0.15)}{opacity:1}${this.pct(c - 0.15)}{opacity:1}` +
          `${this.pct(c)},100%{transform:translateX(${k.dx}px);opacity:0}}`;
        continue;
      }
      const K = KINDS[k.kind];
      const a = k.start, c = k.start + k.dur, b = k.start + k.dur * 0.65;
      const e1 = T - 1.3 + Math.min(k.start * 0.1, 0.45);
      const e2 = e1 + 0.35;
      out +=
        `@keyframes ${k.name}{0%,${this.pct(a)}{${K.from}}` +
        (K.over ? `${this.pct(b)}{${K.over}}` : '') +
        `${this.pct(c)},${this.pct(e1)}{${K.to}}${this.pct(e2)},100%{${K.from}}}`;
    }
    out += `@media (prefers-reduced-motion:reduce){.a{animation:none!important}}`;
    return out;
  }
}

// ---------------------------------------------------------------- card

class Card {
  constructor(id, w, h, theme, T, alt) {
    Object.assign(this, { id, w, h, theme, alt });
    this.anim = new Anim(T);
    this.chars = { 400: new Set(), 700: new Set() };
    this.defs = '';
    this.body = '';
  }
  use(str, weight = 400) {
    for (const ch of str) this.chars[weight].add(ch);
  }
  // text: plain string, or an array of [string, {weight, fill}] runs
  text(x, y, content, { size = 16, weight = 400, fill, anchor, cls, extra = '' } = {}) {
    fill ??= this.theme.text;
    let inner;
    if (Array.isArray(content)) {
      inner = content
        .map(([s, o = {}]) => {
          const w = o.weight ?? weight;
          this.use(s, w);
          const attrs = (o.weight && o.weight !== weight ? ` font-weight="${o.weight}"` : '') + (o.fill ? ` fill="${o.fill}"` : '');
          return attrs ? `<tspan${attrs}>${esc(s)}</tspan>` : esc(s);
        })
        .join('');
    } else {
      this.use(content, weight);
      inner = esc(content);
    }
    return (
      `<text x="${r1(x)}" y="${r1(y)}" font-size="${size}"` +
      (weight !== 400 ? ` font-weight="${weight}"` : '') +
      ` fill="${fill}"` +
      (anchor ? ` text-anchor="${anchor}"` : '') +
      (cls ? ` class="${cls}"` : '') +
      extra +
      `>${inner}</text>`
    );
  }
  rect(x, y, w, h, fill, { rx = 2, cls, extra = '' } = {}) {
    return `<rect x="${r1(x)}" y="${r1(y)}" width="${r1(w)}" height="${r1(h)}"${rx ? ` rx="${rx}"` : ''} fill="${fill}"${cls ? ` class="${cls}"` : ''}${extra}/>`;
  }
  heading(label, x = 40, y = 44) {
    const t = this.theme;
    let s = '';
    [2, 3, 4].forEach((lv, i) => {
      s += this.rect(x + i * 13, y - 11, 10, 10, t.levels[lv], { rx: 2, cls: this.anim.cls('pop', 0.05 + i * 0.07) });
    });
    s += this.text(x + 50, y - 1, label, { size: 15, fill: t.muted, cls: this.anim.cls('fade', 0.25) });
    return s;
  }
  sampleLabel() {
    if (!sample || !this.usesData) return '';
    const t = this.theme;
    const label = 'Sample data';
    const w = label.length * 12 * CH + 18;
    const x = this.w - 24 - w;
    return (
      `<rect x="${r1(x)}" y="22" width="${r1(w)}" height="22" rx="4" fill="none" stroke="${t.muted}" stroke-dasharray="3 3"/>` +
      this.text(x + w / 2, 37, label, { size: 12, fill: t.muted, anchor: 'middle' })
    );
  }
  async svg() {
    const t = this.theme;
    let fontCss = '';
    for (const weight of [400, 700]) {
      const chars = [...this.chars[weight]].join('');
      if (!chars.trim()) continue;
      const sub = await subsetFont(FONTS[weight], chars, { targetFormat: 'woff2' });
      fontCss += `@font-face{font-family:J;font-weight:${weight};src:url(data:font/woff2;base64,${sub.toString('base64')}) format("woff2")}`;
    }
    const css =
      fontCss +
      `text{font-family:J,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-variant-ligatures:none;white-space:pre}` +
      this.anim.css();
    return (
      `<svg xmlns="http://www.w3.org/2000/svg" xml:space="preserve" width="${this.w}" height="${this.h}" viewBox="0 0 ${this.w} ${this.h}" role="img" aria-labelledby="title">` +
      `<title id="title">${esc(this.alt)}</title>` +
      `<style>${css}</style>` +
      (this.defs ? `<defs>${this.defs}</defs>` : '') +
      `<rect x=".5" y=".5" width="${this.w - 1}" height="${this.h - 1}" rx="12" fill="${t.bg}" stroke="${t.border}"/>` +
      this.body +
      this.sampleLabel() +
      `</svg>\n`
    );
  }
}

// ---------------------------------------------------------------- icons

const LINE_ICONS = {
  java:
    'M5 10h11v4a5 5 0 0 1-5 5h-1a5 5 0 0 1-5-5z M16 11.5h1.5a2.3 2.3 0 0 1 0 4.6H15.5 M8 2.8c-1.2 1.4 1.2 2.4 0 4.2 M11.5 2.8c-1.2 1.4 1.2 2.4 0 4.2 M3.5 21.5h15',
  linkedin:
    'M4.5 3h15A1.5 1.5 0 0 1 21 4.5v15a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 19.5v-15A1.5 1.5 0 0 1 4.5 3z M8 10.5V17 M8 7.2v.1 M12 17v-6.5 M12 13.5a2.5 2.5 0 0 1 5 0V17',
  email: 'M3.5 5.5h17v13h-17z M3.5 6.5l8.5 6.5 8.5-6.5',
  code: 'M8 7l-5 5 5 5 M16 7l5 5-5 5 M14 4l-4 16',
};
const siList = Object.values(simpleIcons).filter((v) => v && typeof v === 'object' && v.path);
function findIcon(name) {
  const key = name.toLowerCase();
  if (LINE_ICONS[key]) return { line: LINE_ICONS[key] };
  const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  const tries = [key, key.replace(/\.js$/, ''), norm(name), norm(name).replace(/dotjs$|js$/, '')];
  for (const t of tries) {
    const hit = siList.find((i) => i.title.toLowerCase() === t || i.slug === t || i.slug === norm(t));
    if (hit) return { path: hit.path };
  }
  return { line: LINE_ICONS.code };
}
// draws an icon in a size x size box at (x, y); simple-icons use a 24x24 grid
function icon(name, x, y, size, color) {
  const ic = findIcon(name);
  const s = size / 24;
  const inner = ic.path
    ? `<path d="${ic.path}" fill="${color}"/>`
    : `<path d="${ic.line}" fill="none" stroke="${color}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>`;
  return `<g transform="translate(${r1(x)} ${r1(y)}) scale(${+s.toFixed(4)})">${inner}</g>`;
}

// ---------------------------------------------------------------- 5x7 pixel font

const GLYPHS = {
  A: ['.###.', '#...#', '#...#', '#####', '#...#', '#...#', '#...#'],
  B: ['####.', '#...#', '#...#', '####.', '#...#', '#...#', '####.'],
  C: ['.###.', '#...#', '#....', '#....', '#....', '#...#', '.###.'],
  D: ['####.', '#...#', '#...#', '#...#', '#...#', '#...#', '####.'],
  E: ['#####', '#....', '#....', '####.', '#....', '#....', '#####'],
  F: ['#####', '#....', '#....', '####.', '#....', '#....', '#....'],
  G: ['.###.', '#...#', '#....', '#.###', '#...#', '#...#', '.####'],
  H: ['#...#', '#...#', '#...#', '#####', '#...#', '#...#', '#...#'],
  I: ['.###.', '..#..', '..#..', '..#..', '..#..', '..#..', '.###.'],
  J: ['..###', '...#.', '...#.', '...#.', '...#.', '#..#.', '.##..'],
  K: ['#...#', '#..#.', '#.#..', '##...', '#.#..', '#..#.', '#...#'],
  L: ['#....', '#....', '#....', '#....', '#....', '#....', '#####'],
  M: ['#...#', '##.##', '#.#.#', '#.#.#', '#...#', '#...#', '#...#'],
  N: ['#...#', '#...#', '##..#', '#.#.#', '#..##', '#...#', '#...#'],
  O: ['.###.', '#...#', '#...#', '#...#', '#...#', '#...#', '.###.'],
  P: ['####.', '#...#', '#...#', '####.', '#....', '#....', '#....'],
  Q: ['.###.', '#...#', '#...#', '#...#', '#.#.#', '#..#.', '.##.#'],
  R: ['####.', '#...#', '#...#', '####.', '#.#..', '#..#.', '#...#'],
  S: ['.####', '#....', '#....', '.###.', '....#', '....#', '####.'],
  T: ['#####', '..#..', '..#..', '..#..', '..#..', '..#..', '..#..'],
  U: ['#...#', '#...#', '#...#', '#...#', '#...#', '#...#', '.###.'],
  V: ['#...#', '#...#', '#...#', '#...#', '#...#', '.#.#.', '..#..'],
  W: ['#...#', '#...#', '#...#', '#.#.#', '#.#.#', '#.#.#', '.#.#.'],
  X: ['#...#', '#...#', '.#.#.', '..#..', '.#.#.', '#...#', '#...#'],
  Y: ['#...#', '#...#', '.#.#.', '..#..', '..#..', '..#..', '..#..'],
  Z: ['#####', '....#', '...#.', '..#..', '.#...', '#....', '#####'],
  0: ['.###.', '#...#', '#..##', '#.#.#', '##..#', '#...#', '.###.'],
  1: ['..#..', '.##..', '..#..', '..#..', '..#..', '..#..', '.###.'],
  2: ['.###.', '#...#', '....#', '...#.', '..#..', '.#...', '#####'],
  3: ['#####', '...#.', '..#..', '...#.', '....#', '#...#', '.###.'],
  4: ['...#.', '..##.', '.#.#.', '#..#.', '#####', '...#.', '...#.'],
  5: ['#####', '#....', '####.', '....#', '....#', '#...#', '.###.'],
  6: ['..##.', '.#...', '#....', '####.', '#...#', '#...#', '.###.'],
  7: ['#####', '....#', '...#.', '..#..', '.#...', '.#...', '.#...'],
  8: ['.###.', '#...#', '#...#', '.###.', '#...#', '#...#', '.###.'],
  9: ['.###.', '#...#', '#...#', '.####', '....#', '...#.', '.##..'],
  ' ': ['.....', '.....', '.....', '.....', '.....', '.....', '.....'],
  '-': ['.....', '.....', '.....', '#####', '.....', '.....', '.....'],
  '.': ['.....', '.....', '.....', '.....', '.....', '.....', '..#..'],
  "'": ['..#..', '..#..', '.#...', '.....', '.....', '.....', '.....'],
  '!': ['..#..', '..#..', '..#..', '..#..', '..#..', '.....', '..#..'],
  '&': ['.##..', '#..#.', '#.#..', '.#...', '#.#.#', '#..#.', '.##.#'],
};
// returns {cols, cells:[{col,row}]} for a word in the pixel font, 1 column gap between letters
function pixelText(str) {
  const chars = [...str.normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase()].map((c) => GLYPHS[c] ?? GLYPHS[' ']);
  const cells = [];
  chars.forEach((g, i) => {
    g.forEach((row, y) => [...row].forEach((v, x) => v === '#' && cells.push({ col: i * 6 + x, row: y })));
  });
  return { cols: Math.max(chars.length * 6 - 1, 0), cells };
}

// ---------------------------------------------------------------- shared derived data

const calendar = buildCalendar(data.calendar.days);
const langs = buildLanguages(data.languages);

function buildCalendar(days) {
  const max = Math.max(0, ...days.map((d) => d.count));
  const level = (n) => (n <= 0 ? 0 : max <= 4 ? Math.min(4, n) : Math.min(4, Math.ceil((n / max) * 4)));
  const offset = days.length ? days[0].weekday : 0;
  const cells = days.map((d, i) => ({ ...d, level: level(d.count), col: Math.floor((i + offset) / 7), row: d.weekday }));
  // longest streak in the shown year
  let best = { len: 0, from: -1, to: -1 };
  let run = 0;
  days.forEach((d, i) => {
    run = d.count > 0 ? run + 1 : 0;
    if (run > best.len) best = { len: run, from: i - run + 1, to: i };
  });
  // current streak: today may not have contributions yet, so it can end yesterday
  let end = days.length - 1;
  if (end >= 0 && days[end].count === 0) end--;
  let cur = 0;
  for (let i = end; i >= 0 && days[i].count > 0; i--) cur++;
  return {
    cells,
    weeks: cells.length ? cells.at(-1).col + 1 : 0,
    total: data.calendar.total,
    first: days[0]?.date,
    last: days.at(-1)?.date,
    longest: best,
    current: { len: cur, from: cur ? days[end - cur + 1].date : null, to: cur ? days[end].date : null },
  };
}

function buildLanguages(list) {
  const exclude = new Set((config.languages?.exclude ?? []).map((s) => s.toLowerCase()));
  const max = config.languages?.max ?? 6;
  const items = list.filter((l) => !exclude.has(l.name.toLowerCase()) && l.size > 0);
  const total = items.reduce((s, l) => s + l.size, 0);
  if (!total) return [];
  let shown = items.filter((l) => l.size / total >= 0.005);
  let rest = items.filter((l) => !shown.includes(l));
  if (shown.length > max) {
    rest = shown.slice(max - 1).concat(rest);
    shown = shown.slice(0, max - 1);
  }
  const entries = shown.map((l) => ({ name: l.name, share: l.size / total }));
  const otherShare = rest.reduce((s, l) => s + l.size, 0) / total;
  if (otherShare >= 0.005) entries.push({ name: 'Other', share: otherShare });
  // largest remainder: 100 squares
  const sum = entries.reduce((s, e) => s + e.share, 0);
  entries.forEach((e) => {
    e.exact = (e.share / sum) * 100;
    e.squares = Math.floor(e.exact);
  });
  let left = 100 - entries.reduce((s, e) => s + e.squares, 0);
  [...entries].sort((a, b) => (b.exact % 1) - (a.exact % 1)).forEach((e) => left-- > 0 && e.squares++);
  return entries;
}

// ---------------------------------------------------------------- photo

const photoPath = join(here, config.photo.file);
const photo = existsSync(photoPath) ? await loadPhoto(photoPath) : null;

async function loadPhoto(file) {
  const N = 40;
  const meta = await sharp(file).metadata();
  const side = Math.min(meta.width, meta.height);
  const c = config.photo.crop;
  const size = Math.min(Math.round(c.size * side), meta.width, meta.height);
  const left = Math.max(0, Math.min(meta.width - size, Math.round(c.x * meta.width)));
  const top = Math.max(0, Math.min(meta.height - size, Math.round(c.y * meta.height)));
  const { data: px } = await sharp(file)
    .rotate()
    .extract({ left, top, width: size, height: size })
    .resize(N, N, { fit: 'fill', kernel: 'lanczos3' })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  // local contrast brings out eyes, glasses and mouth at this tiny size
  const local = await sharp(file)
    .rotate()
    .extract({ left, top, width: size, height: size })
    .greyscale()
    .clahe({ width: Math.round(size / 5), height: Math.round(size / 5), maxSlope: 3 })
    .png()
    .toBuffer();
  const { data: lpx } = await sharp(local)
    .resize(N, N, { fit: 'fill', kernel: 'lanczos3' })
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const lum = [], sat = [];
  for (let i = 0; i < N * N; i++) {
    const [r, g, b] = [px[i * 3], px[i * 3 + 1], px[i * 3 + 2]];
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    lum.push(0.299 * r + 0.587 * g + 0.114 * b);
    sat.push(mx ? (mx - mn) / mx : 0);
  }
  const detail = [...lpx];
  // Background: greyish, fairly bright pixels connected to the edge of the crop.
  const bgCfg = config.photo.background ?? { maxSaturation: 0.16, minLuminance: 95 };
  const looksBg = (i) => sat[i] < bgCfg.maxSaturation && lum[i] > bgCfg.minLuminance;
  const bg = new Uint8Array(N * N);
  const stack = [];
  for (let k = 0; k < N; k++) for (const [x, y] of [[k, 0], [k, N - 1], [0, k], [N - 1, k]]) stack.push(y * N + x);
  while (stack.length) {
    const i = stack.pop();
    if (bg[i] || !looksBg(i)) continue;
    bg[i] = 1;
    const x = i % N, y = (i / N) | 0;
    if (x > 0) stack.push(i - 1);
    if (x < N - 1) stack.push(i + 1);
    if (y > 0) stack.push(i - N);
    if (y < N - 1) stack.push(i + N);
  }
  // keep only the largest connected shape (the head and shoulders), drop stray specks
  const comp = new Int32Array(N * N).fill(-1);
  let best = -1, bestSize = 0;
  for (let s0 = 0, id = 0; s0 < N * N; s0++) {
    if (bg[s0] || comp[s0] >= 0) continue;
    let n = 0;
    const st = [s0];
    comp[s0] = id;
    while (st.length) {
      const i = st.pop();
      n++;
      const x = i % N, y = (i / N) | 0;
      for (const j of [x > 0 && i - 1, x < N - 1 && i + 1, y > 0 && i - N, y < N - 1 && i + N])
        if (j !== false && !bg[j] && comp[j] < 0) { comp[j] = id; st.push(j); }
    }
    if (n > bestSize) { bestSize = n; best = id; }
    id++;
  }
  for (let i = 0; i < N * N; i++) if (!bg[i] && comp[i] !== best) bg[i] = 1;
  // stretch the contrast of the face itself
  const vals = detail.filter((_, i) => !bg[i]).sort((a, b) => a - b);
  const lo = vals[Math.floor(vals.length * 0.03)] ?? 0;
  const hi = vals[Math.floor(vals.length * 0.97)] ?? 255;
  const grid = [];
  for (let y = 0; y < N; y++)
    for (let x = 0; x < N; x++) {
      const i = y * N + x;
      const v = Math.max(0, Math.min(1, (detail[i] - lo) / Math.max(1, hi - lo)));
      grid.push({ x, y, lum: bg[i] ? null : v });
    }
  return { N, grid };
}

// ---------------------------------------------------------------- cards

function headerCard(t) {
  const c = new Card('header', 1280, 420, t, 14, `${config.name}: ${config.role}, ${config.location}`);
  let s = '';
  // photo
  if (photo) {
    const area = 340, x0 = 40, y0 = 40, cell = area / photo.N, sq = cell - 1.4;
    const mid = (photo.N - 1) / 2;
    for (const p of photo.grid) {
      let fill = t.levels[0];
      if (p.lum !== null) {
        const v = t.mode === 'light' ? 1 - p.lum : p.lum; // strongest shade where the face needs contrast
        fill = t.shades7[Math.min(6, Math.floor(v * 7))];
      }
      const dist = Math.hypot(p.x - mid, p.y - mid * 0.85) / (mid * 1.45);
      s += c.rect(x0 + p.x * cell, y0 + p.y * cell, sq, sq, fill, { rx: 1.5, cls: c.anim.cls('pop', 0.1 + dist * 1.3, 0.4) });
    }
  }
  // name on a contribution grid
  const word = pixelText(config.name);
  const gx = photo ? 430 : 40, gw = 1240 - gx;
  const cols = Math.max(word.cols + 6, 41), rows = 9;
  const cell = Math.min(20, gw / cols), sq = cell * 0.8;
  const gy = 44;
  const offX = Math.floor((cols - word.cols) / 2);
  const rand = rng(config.username + ':grid');
  const nameSet = new Set(word.cells.map((p) => `${p.col + offX},${p.row + 1}`));
  let clip = '';
  for (let col = 0; col < cols; col++)
    for (let row = 0; row < rows; row++) {
      const r = rand();
      const lv = r < 0.58 ? 0 : r < 0.92 ? 1 : 2;
      const x = gx + col * cell, y = gy + row * cell;
      s += c.rect(x, y, sq, sq, t.levels[lv], { rx: 3, cls: c.anim.cls('pop', 0.2 + col * 0.025 + row * 0.01, 0.35) });
      if (nameSet.has(`${col},${row}`)) clip += `<rect x="${r1(x)}" y="${r1(y)}" width="${r1(sq)}" height="${r1(sq)}" rx="3"/>`;
    }
  for (const p of word.cells) {
    const x = gx + (p.col + offX) * cell, y = gy + (p.row + 1) * cell;
    s += c.rect(x, y, sq, sq, t.lit, { rx: 3, cls: c.anim.cls('lit', 1.2 + p.col * 0.04 + p.row * 0.01, 0.4) });
  }
  // soft light sweeping across the name squares
  c.defs +=
    `<clipPath id="nm">${clip}</clipPath>` +
    `<linearGradient id="gl" x1="0" x2="1"><stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset=".5" stop-color="#fff" stop-opacity=".55"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient>`;
  const nameX = gx + offX * cell, nameW = word.cols * cell;
  s += `<g clip-path="url(#nm)"><rect x="${r1(nameX - 180)}" y="${gy}" width="160" height="${r1(rows * cell)}" fill="url(#gl)" class="${c.anim.sweep(2.8, 1.6, Math.round(nameW + 200))}"/></g>`;
  // role and location
  const roleSize = Math.min(28, Math.floor(gw / (config.role.length * CH)));
  const ty = gy + rows * cell + 62;
  s += c.text(gx, ty, config.role, { size: roleSize, weight: 700, cls: c.anim.cls('rise', 2.3, 0.6) });
  s += c.rect(gx, ty + 30, 12, 12, t.lit, { rx: 2, cls: c.anim.cls('pop', 2.5) });
  s += c.text(gx + 22, ty + 41, config.location, { size: 18, fill: t.muted, cls: c.anim.cls('rise', 2.55, 0.6) });
  // "Less ... More" legend, like the contribution graph
  const ly = 372;
  s += c.text(gx, ly + 11, 'Less', { size: 13, fill: t.muted, cls: c.anim.cls('fade', 2.7) });
  t.levels.forEach((col, i) => (s += c.rect(gx + 44 + i * 17, ly, 13, 13, col, { rx: 2, cls: c.anim.cls('pop', 2.7 + i * 0.05) })));
  s += c.text(gx + 44 + 5 * 17 + 6, ly + 11, 'More', { size: 13, fill: t.muted, cls: c.anim.cls('fade', 2.95) });
  s += c.text(1240, ly + 11, `@${config.username}`, { size: 13, fill: t.muted, anchor: 'end', cls: c.anim.cls('fade', 2.95) });
  c.body = s;
  return c;
}

function aboutCard(t) {
  const entries = config.about;
  const msgChars = Math.floor((1280 - 96 - 48) / (16 * CH));
  const lay = [];
  let y = 104;
  for (const e of entries) {
    const full = `${e.type}: ${e.message}`;
    const lines = wrap(full, msgChars);
    lay.push({ e, y, lines });
    y += 32 + lines.length * 25 + 22;
  }
  const H = y + 6;
  const c = new Card('about', 1280, H, t, 13, 'About: ' + entries.map((e) => `${e.type}: ${e.message} (${e.date})`).join(' '));
  let s = c.heading('~/about $ git log --graph');
  const nodeX = 54, step = 0.75;
  lay.forEach(({ e, y, lines }, i) => {
    const t0 = 0.4 + i * step;
    const hash = createHash('sha1').update(`${e.type}: ${e.message}\n${e.date}`).digest('hex').slice(0, 7);
    // branch line down to the next commit, square by square
    if (i < lay.length - 1) {
      const y1 = y + 8, y2 = lay[i + 1].y - 20;
      const n = Math.max(1, Math.floor((y2 - y1) / 11));
      for (let k = 0; k < n; k++)
        s += c.rect(nodeX + 4, y1 + k * 11, 7, 7, t.levels[2], { rx: 1.5, cls: c.anim.cls('pop', t0 + 0.2 + (k / n) * (step - 0.2), 0.3) });
    }
    s += c.rect(nodeX, y - 14, 15, 15, i === 0 ? t.lit : t.levels[3], { rx: 3, cls: c.anim.cls('pop', t0) });
    if (i === 0) s += `<rect x="${nodeX - 3.5}" y="${y - 17.5}" width="22" height="22" rx="5" fill="none" stroke="${t.lit}" stroke-width="1.5" class="${c.anim.cls('pop', t0 + 0.1)}"/>`;
    const head = [[hash + ' ', { fill: t.accent, weight: 700 }]];
    if (i === 0) head.push(['(HEAD -> main) ', { fill: t.text, weight: 700 }]);
    head.push([e.date, { fill: t.muted }]);
    s += c.text(96, y, head, { size: 16, cls: c.anim.cls('rise', t0 + 0.08) });
    lines.forEach((ln, j) => {
      const runs = [];
      if (j === 0 && ln.startsWith(e.type + ':')) {
        runs.push([e.type + ':', { weight: 700, fill: t.accent }]);
        runs.push([ln.slice(e.type.length + 1)]);
      } else runs.push([ln]);
      s += c.text(96, y + 30 + j * 25, runs, { size: 16, cls: c.anim.cls('rise', t0 + 0.16 + j * 0.06) });
    });
  });
  c.body = s;
  return c;
}

function stackCard(t) {
  const items = config.stack;
  const per = 8, gap = 16, tile = (1200 - gap * (per - 1)) / per;
  const rows = Math.ceil(items.length / per);
  const H = 72 + rows * tile + (rows - 1) * gap + 36;
  const c = new Card('stack', 1280, H, t, 12, 'Stack: ' + items.join(', '));
  let s = c.heading('~/stack');
  items.forEach((name, i) => {
    const x = 40 + (i % per) * (tile + gap), y = 72 + Math.floor(i / per) * (tile + gap);
    const size = Math.min(14, Math.floor((tile - 16) / (name.length * CH)));
    let g = c.rect(x, y, tile, tile, t.levels[0], { rx: 8 });
    g += icon(name, x + tile / 2 - 22, y + 26, 44, t.accent);
    g += c.text(x + tile / 2, y + tile - 24, name, { size, anchor: 'middle' });
    s += `<g class="${c.anim.cls('flip', 0.3 + i * 0.13, 0.5)}">${g}</g>`;
  });
  c.body = s;
  return c;
}

function statsCard(t) {
  const T = data.totals;
  const items = [
    ['Commits', T.commits],
    ['PRs', T.pullRequests],
    ['Issues', T.issues],
    ['Stars', T.stars],
    ['Repos', T.repos],
  ];
  const c = new Card('stats', 630, 400, t, 11, 'GitHub stats: ' + items.map(([l, v]) => `${l} ${v}`).join(', ') + (sample ? ' (sample data)' : ''));
  c.usesData = true;
  let s = c.heading('~/stats');
  const max = Math.max(...items.map(([, v]) => v));
  const maxBlocks = 10, bh = 22, base = 326, colW = 550 / items.length;
  const blockColors = ramp(t.levels.slice(1), maxBlocks);
  items.forEach(([label, v], i) => {
    const cx = 40 + colW * i + colW / 2;
    const n = v > 0 && max > 0 ? Math.max(1, Math.round((maxBlocks * Math.log10(v + 1)) / Math.log10(max + 1))) : 0;
    const t0 = 0.4 + i * 0.3;
    for (let k = 0; k < n; k++)
      for (let j = 0; j < 2; j++)
        s += c.rect(cx - 21 + j * 22, base - (k + 1) * bh, 20, 20, blockColors[k], { rx: 3, cls: c.anim.cls('drop', t0 + k * 0.07 + j * 0.03, 0.4) });
    if (n === 0) s += `<rect x="${r1(cx - 21)}" y="${base - bh}" width="42" height="20" rx="3" fill="none" stroke="${t.levels[1]}" stroke-dasharray="3 3"/>`;
    s += c.text(cx, base - Math.max(n, 1) * bh - 12, fmtNum(v), { size: 22, weight: 700, anchor: 'middle', cls: c.anim.cls('rise', t0 + n * 0.07 + 0.15) });
    s += c.text(cx, base + 30, label, { size: 15, fill: t.muted, anchor: 'middle', cls: c.anim.cls('fade', t0) });
  });
  s += c.text(40, 386, 'log scale', { size: 11, fill: t.muted, cls: c.anim.cls('fade', 0.3) });
  c.body = s;
  return c;
}

function languagesCard(t) {
  const c = new Card('languages', 630, 400, t, 12, 'Top languages by code size: ' + langs.map((l) => `${l.name} ${(l.share * 100).toFixed(1)}%`).join(', ') + (sample ? ' (sample data)' : ''));
  c.usesData = true;
  let s = c.heading('~/languages');
  const colors = ramp([...t.levels.slice(1)].reverse(), Math.max(langs.length, 2));
  const x0 = 40, y0 = 80, cell = 25, sq = 21;
  let idx = 0;
  const owner = [];
  langs.forEach((l, li) => { for (let k = 0; k < l.squares; k++) owner.push(li); });
  for (let i = 0; i < 100; i++) {
    const x = x0 + (i % 10) * cell, y = y0 + Math.floor(i / 10) * cell;
    s += c.rect(x, y, sq, sq, t.levels[0], { rx: 3 });
    if (owner[i] !== undefined) s += c.rect(x, y, sq, sq, colors[owner[i]], { rx: 3, cls: c.anim.cls('pop', 0.4 + idx++ * 0.02, 0.3) });
  }
  const lx = 330;
  langs.forEach((l, i) => {
    const y = y0 + 8 + i * 34;
    const t0 = 0.4 + owner.indexOf(i) * 0.02;
    s += c.rect(lx, y, 16, 16, colors[i], { rx: 3, cls: c.anim.cls('pop', t0) });
    const pct = (l.share * 100).toFixed(1) + '%';
    s += c.text(lx + 28, y + 13, l.name, { size: 16, cls: c.anim.cls('fade', t0 + 0.05) });
    s += c.text(590, y + 13, pct, { size: 16, fill: t.muted, anchor: 'end', cls: c.anim.cls('fade', t0 + 0.1) });
  });
  if (!langs.length) s += c.text(lx, y0 + 20, 'No language data', { size: 16, fill: t.muted });
  s += c.text(40, 386, '1 square = 1% of code in public repos', { size: 11, fill: t.muted, cls: c.anim.cls('fade', 0.3) });
  c.body = s;
  return c;
}

function streakCard(t) {
  const cal = calendar;
  const L = cal.longest, C = cal.current;
  const alt =
    `Contribution graph: ${cal.total} contributions in the last year. ` +
    `Current streak ${C.len} days${C.len ? ` (${fmtDate(C.from)} to ${fmtDate(C.to)})` : ''}. ` +
    `Longest streak ${L.len} days${L.len ? ` (${fmtDate(cal.cells[L.from].date)} to ${fmtDate(cal.cells[L.to].date)})` : ''}.` +
    (sample ? ' (sample data)' : '');
  const c = new Card('streak', 1280, 290, t, 14, alt);
  c.usesData = true;
  let s = c.heading('~/contributions');
  const cell = 16, sq = 12.5, gx = 76, gy = 100;
  // month labels
  let lastCol = -9;
  for (const d of cal.cells) {
    if (d.date.endsWith('-01') || d === cal.cells[0]) {
      const col = d.row === 0 || d.date.endsWith('-01') ? d.col + (d.row > 0 ? 1 : 0) : d.col;
      if (col - lastCol >= 3 && col < cal.weeks) {
        s += c.text(gx + col * cell, gy - 10, MONTHS[+d.date.slice(5, 7) - 1], { size: 12, fill: t.muted, cls: c.anim.cls('fade', 0.2 + col * 0.02) });
        lastCol = col;
      }
    }
  }
  ['Mon', 'Wed', 'Fri'].forEach((w, i) => (s += c.text(40, gy + (1 + i * 2) * cell + 10, w, { size: 11, fill: t.muted, cls: c.anim.cls('fade', 0.2) })));
  for (const d of cal.cells)
    s += c.rect(gx + d.col * cell, gy + d.row * cell, sq, sq, t.levels[d.level], { rx: 2, cls: c.anim.cls('pop', 0.2 + d.col * 0.022 + d.row * 0.01, 0.3) });
  // longest streak lights up one day at a time
  const lightStart = 1.7;
  if (L.len) {
    const stepT = Math.min(0.18, 3.2 / L.len);
    for (let i = L.from; i <= L.to; i++) {
      const d = cal.cells[i];
      s += `<rect x="${r1(gx + d.col * cell - 1.5)}" y="${r1(gy + d.row * cell - 1.5)}" width="${sq + 3}" height="${sq + 3}" rx="3" fill="${t.lit}" stroke="${t.text}" stroke-width="1.2" class="${c.anim.cls('lit', lightStart + (i - L.from) * stepT, 0.3)}"/>`;
    }
  }
  // legend
  const ly = gy + 7 * cell + 16;
  s += c.text(gx, ly + 10, 'Less', { size: 12, fill: t.muted, cls: c.anim.cls('fade', 1.2) });
  t.levels.forEach((col, i) => (s += c.rect(gx + 40 + i * 16, ly, 12, 12, col, { rx: 2, cls: c.anim.cls('pop', 1.2 + i * 0.05) })));
  s += c.text(gx + 40 + 5 * 16 + 6, ly + 10, 'More', { size: 12, fill: t.muted, cls: c.anim.cls('fade', 1.45) });
  s += `<rect x="${gx + 170}" y="${ly - 1}" width="14" height="14" rx="3" fill="${t.lit}" stroke="${t.text}" stroke-width="1.2" class="${c.anim.cls('pop', 1.5)}"/>`;
  s += c.text(gx + 192, ly + 10, 'longest streak', { size: 12, fill: t.muted, cls: c.anim.cls('fade', 1.5) });
  // numbers
  const px = gx + cal.weeks * cell + 32;
  const rows = [
    [fmtNum(cal.total), 'contributions in the last year', cal.first ? `${fmtDate(cal.first)} – ${fmtDate(cal.last)}` : ''],
    [`${C.len} ${C.len === 1 ? 'day' : 'days'}`, 'current streak', C.len ? `${fmtDate(C.from)} – ${fmtDate(C.to)}` : 'no contributions yesterday or today'],
    [`${L.len} ${L.len === 1 ? 'day' : 'days'}`, 'longest streak', L.len ? `${fmtDate(cal.cells[L.from].date)} – ${fmtDate(cal.cells[L.to].date)}` : '-'],
  ];
  rows.forEach(([big, label, dates], i) => {
    const y = 78 + i * 70;
    const t0 = 0.8 + i * 0.35;
    s += c.rect(px, y - 18, 6, 58, i === 2 ? t.lit : t.levels[2 + (i % 2)], { rx: 2, cls: c.anim.cls('pop', t0) });
    s += c.text(px + 18, y, big, { size: 22, weight: 700, fill: i === 2 ? t.accent : t.text, cls: c.anim.cls('rise', t0 + 0.05) });
    s += c.text(px + 18, y + 20, label, { size: 14, cls: c.anim.cls('fade', t0 + 0.1) });
    s += c.text(px + 18, y + 38, dates, { size: 12, fill: t.muted, cls: c.anim.cls('fade', t0 + 0.15) });
  });
  c.body = s;
  return c;
}

function projectsHeadingCard(t) {
  const c = new Card('projects', 1280, 120, t, 10, 'Projects');
  const word = pixelText('Projects');
  const cell = 7, x0 = 40, y0 = 36;
  let s = '';
  for (const p of word.cells)
    s += c.rect(x0 + p.col * cell, y0 + p.row * cell, cell - 1, cell - 1, p.row < 2 ? t.levels[3] : t.lit, { rx: 1, cls: c.anim.cls('pop', 0.2 + p.col * 0.035 + p.row * 0.02, 0.3) });
  s += c.text(1240, 62, `public repositories by @${config.username}`, { size: 16, fill: t.muted, anchor: 'end', cls: c.anim.cls('fade', 1.6) });
  s += c.text(1240, 86, 'click a card to open it', { size: 13, fill: t.muted, anchor: 'end', cls: c.anim.cls('fade', 1.8) });
  c.body = s;
  return c;
}

const LANG_COLORS = { JavaScript: '#F1E05A', TypeScript: '#3178C6', Java: '#B07219', HTML: '#E34C26', CSS: '#663399', Python: '#3572A5' };
function projectCard(t, p, i) {
  const repo = data.repos?.find((r) => r.name.toLowerCase() === p.repo.toLowerCase());
  const language = p.language ?? repo?.language ?? null;
  const langColor = (repo && repo.language === language && repo.languageColor) || data.languages?.find((l) => l.name === language)?.color || LANG_COLORS[language] || t.lit;
  const description = p.description ?? repo?.description ?? '';
  const tags = p.tags ?? repo?.topics ?? [];
  const name = p.name ?? p.repo;
  const c = new Card(`project-${i + 1}`, 630, 230, t, 10, `${name}: ${description}${language ? ` Language: ${language}.` : ''}${tags.length ? ` Tags: ${tags.join(', ')}.` : ''}`);
  let s = '';
  // repo icon: 2x2 squares
  [0, 1, 2, 3].forEach((k) => (s += c.rect(34 + (k % 2) * 11, 30 + Math.floor(k / 2) * 11, 9, 9, t.levels[[4, 3, 2, 3][k]], { rx: 2, cls: c.anim.cls('pop', 0.1 + k * 0.06) })));
  s += c.text(68, 49, name, { size: 22, weight: 700, cls: c.anim.cls('rise', 0.3) });
  s += c.text(592, 49, p.repo !== name ? p.repo : 'repo', { size: 13, fill: t.muted, anchor: 'end', cls: c.anim.cls('fade', 0.4) });
  const lines = clampLines(wrap(description, Math.floor(556 / (15 * CH))), 4);
  lines.forEach((ln, j) => (s += c.text(36, 86 + j * 22, ln, { size: 15, fill: t.muted, cls: c.anim.cls('rise', 0.5 + j * 0.1) })));
  let x = 36;
  const by = 196;
  if (language) {
    s += c.rect(x, by - 12, 13, 13, langColor, { rx: 2, cls: c.anim.cls('pop', 1.0) });
    s += c.text(x + 21, by, language, { size: 14, cls: c.anim.cls('fade', 1.05) });
    x += 21 + language.length * 14 * CH + 22;
  }
  tags.forEach((tag, k) => {
    const w = tag.length * 13 * CH + 18;
    if (x + w > 594) return;
    s += `<g class="${c.anim.cls('pop', 1.15 + k * 0.1)}">` + c.rect(x, by - 17, w, 24, t.levels[0], { rx: 4 }) + c.text(x + 9, by, tag, { size: 13, fill: t.accent }) + `</g>`;
    x += w + 8;
  });
  c.body = s;
  return c;
}

function linkCard(t, l, i) {
  const c = new Card(`link-${i + 1}`, 300, 84, t, 10, l.label);
  let s = `<g class="${c.anim.cls('pop', 0.2, 0.5)}">${icon(l.icon ?? l.label, 26, 26, 32, t.accent)}</g>`;
  const size = Math.min(22, Math.floor(170 / (l.label.length * CH)));
  s += c.text(74, 50, l.label, { size, weight: 700, cls: c.anim.cls('rise', 0.35) });
  [1, 2, 3, 4].forEach((lv, k) => (s += c.rect(232 + (k % 2) * 13, 30 + Math.floor(k / 2) * 13, 10, 10, t.levels[lv], { rx: 2, cls: c.anim.cls('pop', 0.5 + k * 0.08) })));
  c.body = s;
  return c;
}

function footerCard(t) {
  const c = new Card('footer', 1280, 200, t, 13, 'git push origin main: Everything up-to-date');
  let s = '';
  const cmd = 'git push origin main';
  const size = 20, cw = size * CH;
  s += c.text(40, 60, '$', { size, weight: 700, fill: t.accent, cls: c.anim.cls('fade', 0.2) });
  [...cmd].forEach((ch, i) => {
    if (ch !== ' ') s += c.text(40 + (i + 2) * cw, 60, ch, { size, cls: c.anim.cls('fade', 0.35 + i * 0.04, 0.08) });
  });
  const n = 48, cell = 25, y = 88;
  const t1 = 0.4 + cmd.length * 0.04 + 0.2;
  for (let i = 0; i < n; i++) {
    s += c.rect(40 + i * cell, y, 20, 20, t.levels[0], { rx: 3 });
    s += c.rect(40 + i * cell, y, 20, 20, t.levels[1 + Math.min(3, Math.floor((i / n) * 4))], { rx: 3, cls: c.anim.cls('pop', t1 + i * 0.025, 0.25) });
  }
  const t2 = t1 + n * 0.025 + 0.2;
  s += c.rect(40, 140, 14, 14, t.lit, { rx: 3, cls: c.anim.cls('pop', t2) });
  s += c.text(66, 153, 'Everything up-to-date', { size: 18, weight: 700, cls: c.anim.cls('rise', t2 + 0.05) });
  s += c.text(1240, 153, 'thanks for stopping by', { size: 14, fill: t.muted, anchor: 'end', cls: c.anim.cls('fade', t2 + 0.3) });
  c.body = s;
  return c;
}

// ---------------------------------------------------------------- render all

await mkdir(cardsDir, { recursive: true });
for (const f of await readdir(cardsDir)) if (f.endsWith('.svg')) await unlink(join(cardsDir, f));

const builders = [
  headerCard,
  aboutCard,
  stackCard,
  statsCard,
  languagesCard,
  streakCard,
  projectsHeadingCard,
  ...config.projects.map((p, i) => (t) => projectCard(t, p, i)),
  ...config.links.map((l, i) => (t) => linkCard(t, l, i)),
  footerCard,
];

const cards = {}; // id -> {alt, w}
let bytes = 0;
for (const theme of THEMES) {
  for (const build of builders) {
    const card = build(theme);
    const svg = await card.svg();
    bytes += svg.length;
    await writeFile(join(cardsDir, `${card.id}-${theme.mode}.svg`), svg);
    cards[card.id] = { alt: card.alt };
  }
}

// ---------------------------------------------------------------- README

const pic = (id, width, alt) =>
  `<picture><source media="(prefers-color-scheme: dark)" srcset="profile/cards/${id}-dark.svg"><source media="(prefers-color-scheme: light)" srcset="profile/cards/${id}-light.svg"><img src="profile/cards/${id}-light.svg" width="${width}" alt="${esc(alt ?? cards[id].alt)}"></picture>`;
const link = (url, inner) => `<a href="${esc(url)}">${inner}</a>`;
const repoUrl = (p) => data.repos?.find((r) => r.name.toLowerCase() === p.repo.toLowerCase())?.url ?? `https://github.com/${config.username}/${p.repo}`;

const projectPics = config.projects.map((p, i) => link(repoUrl(p), pic(`project-${i + 1}`, '49%')));
const projectRows = [];
for (let i = 0; i < projectPics.length; i += 2) projectRows.push(`<p align="center">\n${projectPics.slice(i, i + 2).join('\n')}\n</p>`);

const readme = `<!-- Generated by profile/render.mjs from profile/config.json. Edit the config, not this file. -->
<p align="center">
${pic('header', '100%')}
</p>
<p align="center">
${pic('about', '100%')}
</p>
<p align="center">
${pic('stack', '100%')}
</p>
<p align="center">
${pic('stats', '49%')}
${pic('languages', '49%')}
</p>
<p align="center">
${pic('streak', '100%')}
</p>
<p align="center">
${pic('projects', '100%')}
</p>
${projectRows.join('\n')}
<p align="center">
${config.links.map((l, i) => link(l.url, pic(`link-${i + 1}`, '23%', l.label))).join('\n')}
</p>
<p align="center">
${pic('footer', '100%')}
</p>
`;
await writeFile(join(root, 'README.md'), readme);

console.log(`render: ${builders.length * THEMES.length} cards (${Math.round(bytes / 1024)} KB) in ${cardsDir}${sample ? ' [sample data]' : ''}; README.md written`);

// ---------------------------------------------------------------- sample data

function makeSampleData() {
  const rand = rng('sample-data');
  const days = [];
  const today = new Date();
  const end = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  const start = end - (52 * 7 + new Date(end).getUTCDay()) * 86400000;
  for (let t = start; t <= end; t += 86400000) {
    const d = new Date(t);
    const busy = rand();
    const count = busy < 0.45 ? 0 : Math.floor(rand() * (busy > 0.9 ? 12 : 5)) + 1;
    days.push({ date: d.toISOString().slice(0, 10), count, weekday: d.getUTCDay() });
  }
  return {
    sample: true,
    totals: { commits: 640, pullRequests: 32, issues: 11, stars: 18, repos: 14 },
    calendar: { total: days.reduce((s, d) => s + d.count, 0), days },
    languages: [
      { name: 'Java', size: 400000 },
      { name: 'JavaScript', size: 300000 },
      { name: 'TypeScript', size: 180000 },
      { name: 'CSS', size: 90000 },
      { name: 'HTML', size: 50000 },
    ],
    repos: [],
  };
}
