// Local preview: README.md shown in light and dark side by side at GitHub's README width.
// Run `node profile/preview.mjs`, then open http://localhost:4173
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.env.PORT) || 4173;
const WIDTH = 838; // GitHub's README content width on a desktop profile page

function column(readme, mode) {
  // Force one colour scheme the way GitHub's <picture> would pick it.
  let html = readme.replace(/<source[^>]*>/g, '');
  if (mode === 'dark') html = html.replace(/(profile\/cards\/[\w-]+)-light\.svg/g, '$1-dark.svg');
  return `<section class="${mode}"><h2>${mode}</h2><article>${html}</article></section>`;
}

async function page() {
  const readme = (await readFile(join(root, 'README.md'), 'utf8')).replace(/<!--[\s\S]*?-->/g, '');
  return `<!doctype html><html><head><meta charset="utf-8"><title>Profile preview</title>
<style>
  body{margin:0;font:14px -apple-system,Segoe UI,Helvetica,Arial,sans-serif;background:#888}
  main{display:flex;flex-wrap:wrap;gap:0}
  section{flex:1 1 ${WIDTH + 64}px;padding:24px 16px 48px;box-sizing:border-box}
  section.light{background:#fff;color:#1f2328}
  section.dark{background:#0d1117;color:#e6edf3}
  h2{max-width:${WIDTH + 48}px;margin:0 auto 12px;font-size:13px;text-transform:uppercase;letter-spacing:.08em;opacity:.6}
  article{max-width:${WIDTH}px;margin:0 auto;padding:24px;border:1px solid;border-radius:6px}
  .light article{border-color:#d1d9e0}
  .dark article{border-color:#3d444d}
  article p{margin:0 0 16px}
  article img{vertical-align:middle;max-width:100%}
</style></head><body><main>${column(readme, 'light')}${column(readme, 'dark')}</main></body></html>`;
}

createServer(async (req, res) => {
  const url = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  try {
    if (url === '/' || url === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(await page());
    }
    const rel = normalize(url).replace(/^[\\/]+/, '');
    if (!/^profile[\\/]cards[\\/][\w-]+\.svg$/.test(rel)) throw new Error('not found');
    res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' });
    res.end(await readFile(join(root, rel)));
  } catch {
    res.writeHead(404);
    res.end('Not found');
  }
}).listen(port, () => console.log(`preview: http://localhost:${port}`));
