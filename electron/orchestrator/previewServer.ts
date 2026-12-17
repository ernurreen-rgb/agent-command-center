import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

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

    const ext = path.extname(targetPath).toLowerCase();
    const mime = MIME_TYPES[ext] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': mime,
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
    const folderName = path.basename(this.rootDir);
    const links = htmlFiles
      .map(
        (f) =>
          `<li><a href="/${f.split('/').map(encodeURIComponent).join('/')}">${f}</a></li>`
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
