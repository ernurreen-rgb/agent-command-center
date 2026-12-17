import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import MarkdownIt from 'markdown-it';
import { isPathInside } from './safeOpen';

const MARKDOWN_EXTENSIONS = new Set(['.md', '.markdown']);
const MAX_RENDERED_MARKDOWN_BYTES = 5 * 1024 * 1024;

/**
 * Rendered Markdown pages contain no scripts at all. `html: false` already escapes raw HTML
 * in the source and markdown-it drops javascript:/vbscript:/file: links; the CSP is a second
 * layer in case a future option change lets HTML through.
 */
const MARKDOWN_PAGE_CSP = [
  "default-src 'none'",
  "img-src 'self' data: https: http:",
  "media-src 'self' https: http:",
  "style-src 'unsafe-inline'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** GitHub-style heading slug: keeps letters/digits of any script, spaces → hyphens. */
function slugifyHeading(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s+/g, '-');
}

let markdownRenderer: MarkdownIt.MarkdownIt | null = null;

function getMarkdownRenderer(): MarkdownIt.MarkdownIt {
  if (markdownRenderer) return markdownRenderer;
  const md = new MarkdownIt({ html: false, linkify: true, typographer: false });
  // Allowlist link/image schemes. The default only blocks javascript:/vbscript:/file:/data:,
  // which would still let OS protocol handlers (ms-msdt:, search-ms:, vscode:, ...) through.
  md.validateLink = (url: string): boolean => {
    const trimmed = url.trim();
    const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(trimmed)?.[1]?.toLowerCase();
    if (!scheme) return true; // relative path, #anchor, ?query
    if (scheme === 'http' || scheme === 'https' || scheme === 'mailto') return true;
    return scheme === 'data' && /^data:image\/(gif|png|jpeg|webp);/i.test(trimmed);
  };
  // Add id="" to headings so in-document links like [Roadmap](#3-дорожная-карта) work.
  md.core.ruler.push('heading_ids', (state) => {
    const used = new Map<string, number>();
    const tokens = state.tokens;
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i].type !== 'heading_open') continue;
      const base = slugifyHeading(tokens[i + 1]?.content ?? '') || 'section';
      const seen = used.get(base) ?? 0;
      used.set(base, seen + 1);
      tokens[i].attrSet('id', seen ? `${base}-${seen}` : base);
    }
  });
  markdownRenderer = md;
  return md;
}

/** Show YAML front matter (--- ... ---) as a code block instead of a stray <hr> + paragraph. */
function wrapFrontMatter(source: string): string {
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(source);
  if (!match) return source;
  // Fence must be longer than any run of "~" inside the YAML so it can't be closed early
  const longestTildeRun = Math.max(0, ...(match[1].match(/~+/g) ?? []).map((run) => run.length));
  const fence = '~'.repeat(Math.max(4, longestTildeRun + 1));
  return `${fence}yaml\n${match[1]}\n${fence}\n\n${source.slice(match[0].length)}`;
}

function renderMarkdownPage(source: string, relPath: string): string {
  const body = getMarkdownRenderer().render(wrapFrontMatter(source.replace(/^﻿/, '')));
  const title = escapeHtml(path.basename(relPath));
  const rawHref = `?raw=1`;
  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${title}</title>
<style>
  :root { color-scheme: light dark; --fg:#1f1f1e; --muted:#7a7974; --bg:#ffffff; --soft:#f7f7f5; --border:#eaeae6; --link:#2c5b8f; --code-bg:#f2f1ed; }
  @media (prefers-color-scheme: dark) {
    :root { --fg:#ecebe4; --muted:#9b9a93; --bg:#1f1e1d; --soft:#262523; --border:#343330; --link:#89a8e0; --code-bg:#2c2b29; }
  }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--fg); font:15px/1.65 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; }
  .bar { position:sticky; top:0; display:flex; justify-content:space-between; gap:12px; padding:8px 20px; background:var(--soft); border-bottom:1px solid var(--border); font:12px ui-monospace,Consolas,monospace; color:var(--muted); }
  .bar a { color:var(--muted); }
  main { max-width:860px; margin:0 auto; padding:28px 24px 64px; overflow-wrap:break-word; }
  h1,h2,h3,h4,h5,h6 { line-height:1.3; margin:1.6em 0 .6em; scroll-margin-top:48px; }
  h1 { font-size:1.85em; padding-bottom:.3em; border-bottom:1px solid var(--border); }
  h2 { font-size:1.45em; padding-bottom:.25em; border-bottom:1px solid var(--border); }
  h1:first-child, h2:first-child { margin-top:0; }
  a { color:var(--link); text-decoration:none; } a:hover { text-decoration:underline; }
  code { font:0.88em ui-monospace,SFMono-Regular,Consolas,monospace; background:var(--code-bg); padding:.15em .4em; border-radius:5px; }
  pre { background:var(--soft); border:1px solid var(--border); border-radius:8px; padding:14px 16px; overflow:auto; line-height:1.5; }
  pre code { background:none; padding:0; font-size:.86em; }
  blockquote { margin:1em 0; padding:.2em 1em; color:var(--muted); border-left:4px solid var(--border); }
  table { border-collapse:collapse; display:block; overflow:auto; margin:1em 0; }
  th, td { border:1px solid var(--border); padding:6px 12px; text-align:left; vertical-align:top; }
  th { background:var(--soft); font-weight:600; }
  img { max-width:100%; }
  hr { border:0; border-top:1px solid var(--border); margin:2em 0; }
  ul, ol { padding-left:1.6em; } li + li { margin-top:.25em; }
</style>
</head>
<body>
<div class="bar"><span>${escapeHtml(relPath)}</span><a href="${rawHref}">Исходный текст</a></div>
<main>
${body}
</main>
</body>
</html>`;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.cjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.markdown': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.next',
  '.nuxt',
  'release',
  '__pycache__',
  '.venv',
  'venv',
]);

export interface PreviewTargetInfo {
  rootDir: string;
  baseUrl: string;
  entryUrl: string;
  htmlFiles: string[];
}

export class LocalPreviewServer {
  private server: http.Server | null = null;
  private rootDir = '';
  private watcher: fs.FSWatcher | null = null;
  private reloadTimer: NodeJS.Timeout | null = null;
  public port = 0;

  constructor(private readonly onFilesChanged: (changedFile: string) => void) {}

  async start(): Promise<number> {
    if (this.server && this.port > 0) return this.port;

    this.server = http.createServer((req, res) => {
      this.handleRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(0, '127.0.0.1', () => {
        const addr = this.server!.address() as AddressInfo | null;
        this.port = addr?.port ?? 0;
        resolve();
      });
    });

    return this.port;
  }

  stop(): void {
    this.stopWatcher();
    if (this.server) {
      try {
        this.server.close();
      } catch {
        // ignore
      }
      this.server = null;
      this.port = 0;
    }
  }

  get baseUrl(): string {
    return this.port > 0 ? `http://127.0.0.1:${this.port}` : '';
  }

  async setRootDir(dir: string, preferredRelFile?: string): Promise<PreviewTargetInfo> {
    await this.start();
    const resolved = path.resolve(dir);
    if (resolved !== this.rootDir) {
      this.rootDir = resolved;
      this.restartWatcher();
    }

    const htmlFiles = this.discoverHtmlFiles(this.rootDir);
    let entryRel = '';
    if (preferredRelFile) {
      const normalized = preferredRelFile.replace(/\\/g, '/').replace(/^\/+/, '');
      if (fs.existsSync(path.join(this.rootDir, normalized))) {
        entryRel = normalized;
      }
    }
    if (!entryRel && htmlFiles.length > 0) {
      entryRel = htmlFiles[0];
    }

    const encodedPath = entryRel
      ? '/' + entryRel.split('/').map((seg) => encodeURIComponent(seg)).join('/')
      : '/';

    return {
      rootDir: this.rootDir,
      baseUrl: this.baseUrl,
      entryUrl: `${this.baseUrl}${encodedPath}`,
      htmlFiles,
    };
  }

  discoverHtmlFiles(dir: string): string[] {
    if (!dir || !fs.existsSync(dir)) return [];
    const found: string[] = [];

    const walk = (cur: string, relPrefix: string, depth: number) => {
      if (depth > 3 || found.length >= 20) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(cur, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.name.startsWith('.') && entry.name !== '.well-known') continue;
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        if (entry.isFile() && /\.html?$/i.test(entry.name)) {
          found.push(rel);
        } else if (entry.isDirectory() && !IGNORED_DIRS.has(entry.name)) {
          walk(path.join(cur, entry.name), rel, depth + 1);
        }
      }
    };

    walk(dir, '', 0);

    // Prioritize root index.html, then public/dist index.html, then shallowest
    found.sort((a, b) => {
      const score = (p: string) => {
        const lower = p.toLowerCase();
        if (lower === 'index.html') return 0;
        if (lower === 'dist/index.html') return 1;
        if (lower === 'public/index.html') return 2;
        if (lower.endsWith('/index.html')) return 3 + p.split('/').length;
        return 10 + p.split('/').length;
      };
      return score(a) - score(b);
    });

    return found;
  }

  private stopWatcher(): void {
    if (this.reloadTimer) {
      clearTimeout(this.reloadTimer);
      this.reloadTimer = null;
    }
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        // ignore
      }
      this.watcher = null;
    }
  }

  private restartWatcher(): void {
    this.stopWatcher();
    if (!this.rootDir || !fs.existsSync(this.rootDir)) return;
    try {
      this.watcher = fs.watch(this.rootDir, { recursive: true }, (_eventType, filename) => {
        const name = filename ? String(filename).replace(/\\/g, '/') : '';
        if (!name) return;
        const firstSeg = name.split('/')[0];
        if (IGNORED_DIRS.has(firstSeg) || firstSeg.startsWith('.')) return;

        if (this.reloadTimer) clearTimeout(this.reloadTimer);
        this.reloadTimer = setTimeout(() => {
          this.reloadTimer = null;
          this.onFilesChanged(name);
        }, 280);
      });
      this.watcher.on('error', () => {
        // ignore watcher errors on deleted worktrees
      });
    } catch {
      // recursive watch unsupported or inaccessible
    }
  }

  private handleRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    if (!this.rootDir || !fs.existsSync(this.rootDir)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Preview workspace not selected.');
      return;
    }

    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    let pathname = '/';
    try {
      pathname = decodeURIComponent(reqUrl.pathname);
    } catch {
      pathname = reqUrl.pathname;
    }

    const relPath = pathname.replace(/^\/+/, '');
    let targetPath = path.resolve(this.rootDir, relPath);

    // Prevent path traversal outside rootDir
    const normalizedRoot = path.resolve(this.rootDir);
    const rootWithSep = normalizedRoot.endsWith(path.sep)
      ? normalizedRoot
      : normalizedRoot + path.sep;
    if (
      targetPath !== normalizedRoot &&
      !targetPath.toLowerCase().startsWith(rootWithSep.toLowerCase())
    ) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    // If directory, serve index.html inside it or clean HTML file listing
    if (fs.existsSync(targetPath) && fs.statSync(targetPath).isDirectory()) {
      const idxHtml = path.join(targetPath, 'index.html');
      if (fs.existsSync(idxHtml)) {
        targetPath = idxHtml;
      } else {
        const htmlFiles = this.discoverHtmlFiles(this.rootDir);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(this.renderDirectoryLanding(htmlFiles));
        return;
      }
    }

    if (!fs.existsSync(targetPath)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`Not found: ${pathname}`);
      return;
    }

    // The lexical check above can't see symlinks/junctions: a link inside the project that
    // points elsewhere must not expose outside files over HTTP.
    if (!isPathInside(targetPath, normalizedRoot)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    const ext = path.extname(targetPath).toLowerCase();
    if (MARKDOWN_EXTENSIONS.has(ext) && reqUrl.searchParams.get('raw') !== '1') {
      this.serveRenderedMarkdown(targetPath, relPath, res);
      return;
    }

    this.serveStaticFile(targetPath, ext, res);
  }

  /** Markdown → styled HTML page (falls back to plain text for huge files). */
  private serveRenderedMarkdown(
    targetPath: string,
    relPath: string,
    res: http.ServerResponse
  ): void {
    fs.stat(targetPath, (statErr, stat) => {
      if (statErr || !stat.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
        return;
      }
      if (stat.size > MAX_RENDERED_MARKDOWN_BYTES) {
        this.serveStaticFile(targetPath, '.md', res);
        return;
      }
      fs.readFile(targetPath, 'utf8', (readErr, source) => {
        if (readErr) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Failed to read file');
          return;
        }
        let html: string;
        try {
          html = renderMarkdownPage(source, relPath.replace(/\\/g, '/'));
        } catch {
          this.serveStaticFile(targetPath, '.md', res);
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': MARKDOWN_PAGE_CSP,
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store, no-cache, must-revalidate',
          Pragma: 'no-cache',
        });
        res.end(html);
      });
    });
  }

  private serveStaticFile(targetPath: string, ext: string, res: http.ServerResponse): void {
    const mime = MIME_TYPES[ext] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': mime,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      Pragma: 'no-cache',
    });
    const stream = fs.createReadStream(targetPath);
    stream.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(500);
      }
      res.end();
    });
    stream.pipe(res);
  }

  private renderDirectoryLanding(htmlFiles: string[]): string {
    const folderName = escapeHtml(path.basename(this.rootDir));
    const links = htmlFiles
      .map(
        (f) =>
          `<li><a href="/${f.split('/').map(encodeURIComponent).join('/')}">${escapeHtml(f)}</a></li>`
      )
      .join('');
    return `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8" />
  <title>Live Preview — ${folderName}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 0; padding: 36px 28px; color: #1f1f1e; background: #ffffff; }
    h2 { font-size: 16px; font-weight: 600; margin: 0 0 8px; }
    p { font-size: 13px; color: #7a7974; margin: 0 0 18px; line-height: 1.5; }
    ul { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 8px; }
    a { display: inline-block; padding: 8px 12px; border-radius: 8px; background: #f7f7f5; border: 1px solid #eaeae6; color: #2c5b8f; text-decoration: none; font-family: ui-monospace, Consolas, monospace; font-size: 12.5px; }
    a:hover { background: #efece6; }
  </style>
</head>
<body>
  <h2>${folderName}</h2>
  ${
    htmlFiles.length > 0
      ? `<p>Выбери HTML-файл для предпросмотра или введи адрес локального dev-сервера (например, <code>http://localhost:5173</code>) в строке выше.</p><ul>${links}</ul>`
      : `<p>В папке <code>${folderName}</code> не найден <code>index.html</code>. Введи адрес запущенного dev-сервера (например, <code>http://localhost:3000</code> или <code>http://localhost:5173</code>) в адресной строке выше.</p>`
  }
</body>
</html>`;
  }
}
