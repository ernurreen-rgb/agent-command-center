import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  Notification,
  shell,
  Tray,
  webContents,
} from 'electron';
import { OrchestratorEngine } from './orchestrator/engine';
import { LocalPreviewServer } from './orchestrator/previewServer';
import type { AgentId, AppSettings, AttachmentItem, WorkspaceMode } from './orchestrator/types';

let mainWindow: BrowserWindow | null = null;
let agyHubWindow: BrowserWindow | null = null;
let agyHubProcess: ChildProcess | null = null;
let agyHubPort = 0;
let tray: Tray | null = null;
let engine: OrchestratorEngine | null = null;
let previewServer: LocalPreviewServer | null = null;
let isQuitting = false;

function findFreeLocalPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function checkHttpReady(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: 1000 }, (res) => {
      res.resume();
      resolve((res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 500);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function ensureAgyHubRunning(agyExe: string, cwd: string): Promise<string> {
  if (
    agyHubProcess &&
    !agyHubProcess.killed &&
    agyHubProcess.exitCode === null &&
    agyHubPort > 0
  ) {
    const existingUrl = `http://127.0.0.1:${agyHubPort}`;
    if (await checkHttpReady(existingUrl)) {
      return existingUrl;
    }
  }

  if (agyHubProcess && agyHubProcess.exitCode === null) {
    try {
      agyHubProcess.kill();
    } catch {
      // ignore
    }
  }

  const port = await findFreeLocalPort();
  const child = spawn(agyExe, ['--hub', '--hub-port', String(port)], {
    cwd,
    windowsHide: true,
    stdio: 'ignore',
  });
  agyHubProcess = child;
  agyHubPort = port;
  child.on('exit', () => {
    if (agyHubProcess === child) {
      agyHubProcess = null;
      agyHubPort = 0;
    }
  });

  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error('agy --hub завершился раньше запуска.');
    }
    if (await checkHttpReady(url)) {
      return url;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('Таймаут запуска Antigravity Web UI (--hub).');
}

function openAgyHubWindow(url: string, sessionId?: string): void {
  const title = sessionId ? `Antigravity · ${sessionId.slice(0, 8)}` : 'Antigravity';
  if (agyHubWindow && !agyHubWindow.isDestroyed()) {
    agyHubWindow.setTitle(title);
    if (agyHubWindow.isMinimized()) agyHubWindow.restore();
    agyHubWindow.show();
    agyHubWindow.focus();
    agyHubWindow.webContents.reload();
    return;
  }

  const initialTheme = engine?.getSnapshot().settings.theme ?? 'light';
  agyHubWindow = new BrowserWindow({
    width: 1220,
    height: 820,
    minWidth: 860,
    minHeight: 580,
    backgroundColor: initialTheme === 'light' ? '#ffffff' : '#1f1e1d',
    title,
    icon: createAppIcon(),
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  agyHubWindow.webContents.setWindowOpenHandler(({ url: nextUrl }) => {
    if (/^https?:\/\//i.test(nextUrl)) {
      void shell.openExternal(nextUrl);
    }
    return { action: 'deny' };
  });

  void agyHubWindow.loadURL(url);
  agyHubWindow.on('closed', () => {
    agyHubWindow = null;
  });
}

const MIN_UI_ZOOM = 70;
const MAX_UI_ZOOM = 150;
const ZOOM_STEP = 10;

function clampUiZoom(zoom: number | undefined): number {
  const n = typeof zoom === 'number' && Number.isFinite(zoom) ? Math.round(zoom) : 100;
  return Math.max(MIN_UI_ZOOM, Math.min(MAX_UI_ZOOM, n));
}

function applyWindowZoom(zoom: number): void {
  const clamped = clampUiZoom(zoom);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.setZoomFactor(clamped / 100);
  }
}

function createAppIcon(): Electron.NativeImage {
  const candidates = app.isPackaged
    ? [
        path.join(process.resourcesPath, 'icon.png'),
        path.join(process.resourcesPath, 'icon.ico'),
        path.join(app.getAppPath(), 'electron', 'icon.png'),
      ]
    : [
        path.join(app.getAppPath(), 'electron', 'icon.png'),
        path.join(app.getAppPath(), 'electron', 'icon.ico'),
      ];
  for (const iconPath of candidates) {
    if (fs.existsSync(iconPath)) {
      return nativeImage.createFromPath(iconPath);
    }
  }
  return nativeImage.createEmpty();
}

function showAndFocusWindow(missionId?: string): void {
  if (!mainWindow) {
    createWindow();
  }
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  if (missionId) {
    mainWindow.webContents.send('cc:focus-mission', missionId);
  }
}

function setupTray(): void {
  if (tray) return;
  const icon = createAppIcon().resize({ width: 16, height: 16 });
  tray = new Tray(icon);
  tray.setToolTip('Agent Command Center — Claude · Codex · Antigravity');

  const menu = Menu.buildFromTemplate([
    {
      label: 'Открыть Command Center',
      click: () => showAndFocusWindow(),
    },
    { type: 'separator' },
    {
      label: 'Выйти полностью',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);

  tray.setContextMenu(menu);
  tray.on('double-click', () => showAndFocusWindow());
  tray.on('click', () => showAndFocusWindow());
}

function createWindow(): void {
  const icon = createAppIcon();
  const initialTheme = engine?.getSnapshot().settings.theme ?? 'light';
  nativeTheme.themeSource = initialTheme;
  mainWindow = new BrowserWindow({
    width: 1380,
    height: 880,
    minWidth: 1020,
    minHeight: 660,
    backgroundColor: initialTheme === 'light' ? '#ffffff' : '#1f1e1d',
    title: 'Agent Command Center',
    icon,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webviewTag: true,
    },
  });

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (devUrl) {
    void mainWindow.loadURL(devUrl);
  } else {
    const indexPath = path.join(app.getAppPath(), 'dist', 'index.html');
    void mainWindow.loadFile(indexPath);
  }

  const initialZoom = clampUiZoom(engine?.getSnapshot().settings.uiZoom);
  mainWindow.webContents.on('dom-ready', () => {
    applyWindowZoom(engine?.getSnapshot().settings.uiZoom ?? initialZoom);
  });
  mainWindow.webContents.on('did-finish-load', () => {
    applyWindowZoom(engine?.getSnapshot().settings.uiZoom ?? initialZoom);
  });

  // Support Ctrl + / Ctrl - / Ctrl 0 regardless of active keyboard layout (RU/KZ/EN)
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || !(input.control || input.meta) || input.alt) return;
    let nextZoom: number | null = null;
    const currentZoom = clampUiZoom(engine?.getSnapshot().settings.uiZoom);

    if (input.code === 'Equal' || input.code === 'NumpadAdd' || input.key === '+' || input.key === '=') {
      nextZoom = clampUiZoom(currentZoom + ZOOM_STEP);
    } else if (
      input.code === 'Minus' ||
      input.code === 'NumpadSubtract' ||
      input.key === '-' ||
      input.key === '_'
    ) {
      nextZoom = clampUiZoom(currentZoom - ZOOM_STEP);
    } else if (input.code === 'Digit0' || input.code === 'Numpad0' || input.key === '0') {
      nextZoom = 100;
    }

    if (nextZoom !== null) {
      event.preventDefault();
      engine?.updateSettings({ uiZoom: nextZoom });
      applyWindowZoom(nextZoom);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('cc:zoom-changed', nextZoom);
      }
    }
  });

  mainWindow.on('close', (event) => {
    const minimizeToTray = engine?.getSnapshot().settings.minimizeToTray ?? true;
    if (!isQuitting && minimizeToTray) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function registerIpcHandlers(): void {
  ipcMain.handle('cc:get-snapshot', () => {
    return engine?.getSnapshot();
  });

  ipcMain.handle('cc:refresh-clis', async () => {
    return engine?.refreshCliStatuses();
  });

  ipcMain.handle('cc:refresh-quotas', async () => {
    return engine?.refreshQuotas();
  });

  ipcMain.handle('cc:update-settings', (_ev, patch: Partial<AppSettings>) => {
    const normalizedPatch: Partial<AppSettings> =
      typeof patch.uiZoom === 'number'
        ? { ...patch, uiZoom: clampUiZoom(patch.uiZoom) }
        : patch;
    const updated = engine?.updateSettings(normalizedPatch);
    if (typeof normalizedPatch.uiZoom === 'number') {
      applyWindowZoom(normalizedPatch.uiZoom);
    }
    if (normalizedPatch.theme) {
      nativeTheme.themeSource = normalizedPatch.theme;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.setBackgroundColor(normalizedPatch.theme === 'light' ? '#ffffff' : '#1f1e1d');
      }
    }
    if (typeof patch.launchAtLogin === 'boolean') {
      try {
        app.setLoginItemSettings({
          openAtLogin: patch.launchAtLogin,
          path: process.execPath,
          args: app.isPackaged ? [] : [app.getAppPath()],
        });
      } catch {
        // ignore OS policy restrictions
      }
    }
    return updated;
  });

  ipcMain.handle('cc:pick-folder', async () => {
    const win = mainWindow ?? undefined;
    const res = await dialog.showOpenDialog(win!, {
      properties: ['openDirectory'],
      title: 'Выберите папку проекта',
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    const picked = res.filePaths[0];
    if (fs.existsSync(picked)) {
      engine?.updateSettings({ projectPath: picked });
      return picked;
    }
    return null;
  });

  ipcMain.handle(
    'cc:create-mission',
    (
      _ev,
      params?: {
        title?: string;
        projectPath?: string;
        chiefAgent?: AgentId;
        workspaceMode?: WorkspaceMode;
      }
    ) => {
      return engine?.createMission(params);
    }
  );

  ipcMain.handle(
    'cc:update-mission',
    (
      _ev,
      missionId: string,
      patch: { title?: string; pinned?: boolean; archived?: boolean }
    ) => {
      return engine?.updateMission(missionId, patch);
    }
  );

  ipcMain.handle('cc:delete-mission', (_ev, missionId: string, cleanupWorktree?: boolean) => {
    return engine?.deleteMission(missionId, cleanupWorktree);
  });

  ipcMain.handle(
    'cc:send-directive',
    (
      _ev,
      params: {
        missionId?: string;
        text: string;
        chiefAgent?: AgentId;
        workspaceMode?: WorkspaceMode;
        projectPath?: string;
        attachments?: AttachmentItem[];
      }
    ) => {
      return engine?.sendDirective(params);
    }
  );

  ipcMain.handle(
    'cc:send-direct-message',
    (
      _ev,
      params: {
        missionId?: string;
        targetAgent: AgentId;
        text: string;
        workspaceMode?: WorkspaceMode;
        projectPath?: string;
        attachments?: AttachmentItem[];
      }
    ) => {
      return engine?.sendDirectMessage(params);
    }
  );

  ipcMain.handle(
    'cc:enqueue-message',
    (
      _ev,
      params: {
        missionId: string;
        text: string;
        target: 'chief' | AgentId;
        chiefAgent?: AgentId;
        attachments?: AttachmentItem[];
      }
    ) => {
      return engine?.enqueueMessage(params);
    }
  );

  ipcMain.handle('cc:remove-queued-message', (_ev, missionId: string, queueId: string) => {
    return engine?.removeQueuedMessage(missionId, queueId);
  });

  ipcMain.handle('cc:send-queued-now', (_ev, missionId: string, queueId: string) => {
    return engine?.sendQueuedNow(missionId, queueId);
  });

  ipcMain.handle(
    'cc:update-project-context',
    (_ev, projectPath: string, patch: { instructions?: string; memory?: string }) => {
      return engine?.updateProjectContext(projectPath, patch);
    }
  );

  ipcMain.handle('cc:import-project-instructions', (_ev, projectPath: string) => {
    return engine?.importProjectInstructions(projectPath);
  });

  ipcMain.handle('cc:open-project-file', (_ev, missionId: string | undefined, filePath: string) => {
    return engine?.openProjectFile(missionId, filePath);
  });

  ipcMain.handle(
    'cc:prepare-preview',
    async (_ev, missionId?: string, filePath?: string) => {
      try {
        if (!previewServer) {
          return { ok: false, error: 'Preview server unavailable.' };
        }
        const cleanFile = (filePath || '').trim();
        if (/^https?:\/\//i.test(cleanFile)) {
          return { ok: true, url: cleanFile, baseUrl: '', rootDir: '', htmlFiles: [] as string[] };
        }

        const snap = engine?.getSnapshot();
        const mission = missionId
          ? snap?.missions.find((m) => m.id === missionId)
          : undefined;
        let rootDir =
          mission?.workspaceMode === 'worktree' && mission.worktreePath
            ? mission.worktreePath
            : mission?.projectPath || snap?.settings.projectPath || '';

        let preferredRel: string | undefined;
        if (cleanFile) {
          const stripped = cleanFile.replace(/:\d+(?::\d+)?$/, '');
          if (path.isAbsolute(stripped) && fs.existsSync(stripped)) {
            const normRoot = rootDir ? path.resolve(rootDir).toLowerCase() : '';
            const normTarget = path.resolve(stripped).toLowerCase();
            if (normRoot && normTarget.startsWith(normRoot + path.sep)) {
              preferredRel = path.relative(rootDir, stripped);
            } else {
              rootDir = path.dirname(stripped);
              preferredRel = path.basename(stripped);
            }
          } else {
            preferredRel = stripped;
            if (
              mission?.projectPath &&
              rootDir !== mission.projectPath &&
              !fs.existsSync(path.resolve(rootDir, stripped)) &&
              fs.existsSync(path.resolve(mission.projectPath, stripped))
            ) {
              rootDir = mission.projectPath;
            }
          }
        }

        if (!rootDir || !fs.existsSync(rootDir)) {
          return { ok: false, error: 'Папка проекта не найдена.' };
        }

        const info = await previewServer.setRootDir(rootDir, preferredRel);
        return {
          ok: true,
          url: info.entryUrl,
          baseUrl: info.baseUrl,
          rootDir: info.rootDir,
          htmlFiles: info.htmlFiles,
        };
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    }
  );

  ipcMain.handle(
    'cc:capture-webview',
    async (_ev, webContentsId: number, label?: string) => {
      try {
        const wc = webContents.fromId(webContentsId);
        if (!wc || wc.isDestroyed()) {
          return { ok: false, error: 'Превью ещё не загружено.' };
        }
        const image = await wc.capturePage();
        if (image.isEmpty()) {
          return { ok: false, error: 'Не удалось снять скриншот превью.' };
        }
        const pngBuf = image.toPNG();
        const attachDir = path.join(app.getPath('userData'), 'attachments');
        fs.mkdirSync(attachDir, { recursive: true });
        const id = `img_${crypto.randomBytes(5).toString('hex')}`;
        const safeLabel = (label || 'preview')
          .replace(/[^a-zA-Z0-9а-яА-ЯёЁ_-]/g, '_')
          .slice(0, 32);
        const fileName = `${id}_${safeLabel}.png`;
        const fullPath = path.join(attachDir, fileName);
        fs.writeFileSync(fullPath, pngBuf);

        const attachment: AttachmentItem = {
          id,
          name: `${safeLabel || 'preview'}.png`,
          path: fullPath,
          mimeType: 'image/png',
          sizeBytes: pngBuf.length,
        };
        const dataUrl = `data:image/png;base64,${pngBuf.toString('base64')}`;
        return { ok: true, attachment, dataUrl };
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    }
  );

  ipcMain.handle('cc:open-external-url', async (_ev, target: string) => {
    try {
      if (!target) return { ok: false };
      if (/^https?:\/\//i.test(target)) {
        await shell.openExternal(target);
        return { ok: true };
      }
      if (fs.existsSync(target)) {
        await shell.openPath(target);
        return { ok: true };
      }
      return { ok: false };
    } catch {
      return { ok: false };
    }
  });

  ipcMain.handle(
    'cc:save-attachment',
    (
      _ev,
      payload: {
        name: string;
        mimeType: string;
        base64Data: string;
      }
    ): AttachmentItem => {
      const attachDir = path.join(app.getPath('userData'), 'attachments');
      fs.mkdirSync(attachDir, { recursive: true });
      const extFromMime =
        payload.mimeType === 'image/jpeg'
          ? '.jpg'
          : payload.mimeType === 'image/webp'
            ? '.webp'
            : payload.mimeType === 'image/gif'
              ? '.gif'
              : '.png';
      const ext = path.extname(payload.name || '') || extFromMime;
      const id = `img_${crypto.randomBytes(5).toString('hex')}`;
      const safeBase = (path.basename(payload.name || `screenshot${ext}`, ext) || 'screenshot')
        .replace(/[^a-zA-Z0-9а-яА-ЯёЁ_-]/g, '_')
        .slice(0, 40);
      const fileName = `${id}_${safeBase}${ext}`;
      const fullPath = path.join(attachDir, fileName);
      const rawB64 = payload.base64Data.replace(/^data:[^;]+;base64,/, '');
      const buf = Buffer.from(rawB64, 'base64');
      fs.writeFileSync(fullPath, buf);
      return {
        id,
        name: payload.name || `screenshot${ext}`,
        path: fullPath,
        mimeType: payload.mimeType || 'image/png',
        sizeBytes: buf.length,
      };
    }
  );

  ipcMain.handle('cc:pick-images', async (): Promise<AttachmentItem[]> => {
    const win = mainWindow ?? undefined;
    const res = await dialog.showOpenDialog(win!, {
      properties: ['openFile', 'multiSelections'],
      title: 'Прикрепить скриншоты или изображения',
      filters: [{ name: 'Изображения', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }],
    });
    if (res.canceled || res.filePaths.length === 0) return [];
    const attachDir = path.join(app.getPath('userData'), 'attachments');
    fs.mkdirSync(attachDir, { recursive: true });
    const items: AttachmentItem[] = [];
    for (const srcPath of res.filePaths) {
      if (!fs.existsSync(srcPath)) continue;
      const ext = path.extname(srcPath).toLowerCase() || '.png';
      const origName = path.basename(srcPath);
      const id = `img_${crypto.randomBytes(5).toString('hex')}`;
      const destPath = path.join(attachDir, `${id}_${origName.replace(/[^a-zA-Z0-9а-яА-ЯёЁ._-]/g, '_')}`);
      fs.copyFileSync(srcPath, destPath);
      const stat = fs.statSync(destPath);
      const mimeType =
        ext === '.jpg' || ext === '.jpeg'
          ? 'image/jpeg'
          : ext === '.webp'
            ? 'image/webp'
            : ext === '.gif'
              ? 'image/gif'
              : 'image/png';
      items.push({
        id,
        name: origName,
        path: destPath,
        mimeType,
        sizeBytes: stat.size,
      });
    }
    return items;
  });

  ipcMain.handle('cc:read-attachment-data-url', (_ev, filePath: string): string | null => {
    if (!filePath || !fs.existsSync(filePath)) return null;
    try {
      const ext = path.extname(filePath).toLowerCase();
      const mime =
        ext === '.jpg' || ext === '.jpeg'
          ? 'image/jpeg'
          : ext === '.webp'
            ? 'image/webp'
            : ext === '.gif'
              ? 'image/gif'
              : 'image/png';
      const b64 = fs.readFileSync(filePath).toString('base64');
      return `data:${mime};base64,${b64}`;
    } catch {
      return null;
    }
  });

  ipcMain.handle('cc:abort-mission', (_ev, missionId: string) => {
    engine?.abortMission(missionId);
    return { ok: true };
  });

  ipcMain.handle('cc:abort-run', (_ev, runId: string) => {
    engine?.abortRun(runId);
    return { ok: true };
  });

  ipcMain.handle(
    'cc:resolve-approval',
    (_ev, approvalId: string, selectedOption: string, comment?: string) => {
      return engine?.resolveApproval(approvalId, selectedOption, comment);
    }
  );

  ipcMain.handle('cc:get-diff', (_ev, missionId: string) => {
    return engine?.getMissionDiff(missionId);
  });

  ipcMain.handle('cc:merge-worktree', (_ev, missionId: string, commitMessage?: string) => {
    return engine?.mergeWorktree(missionId, commitMessage);
  });

  ipcMain.handle('cc:discard-worktree', (_ev, missionId: string) => {
    return engine?.discardWorktree(missionId);
  });

  ipcMain.handle('cc:toggle-agy-mcp', (_ev, enable: boolean) => {
    return engine?.toggleAgyMcp(enable);
  });

  ipcMain.handle('cc:open-path', (_ev, targetPath: string) => {
    if (targetPath && fs.existsSync(targetPath)) {
      void shell.openPath(targetPath);
    }
    return { ok: true };
  });

  ipcMain.handle('cc:open-cli-login', (_ev, agent: AgentId) => {
    const snap = engine?.getSnapshot();
    const cli = snap?.cliStatuses[agent];
    if (!cli?.installed || !cli.executablePath) {
      return { ok: false, message: 'CLI не установлен' };
    }

    if (process.platform === 'win32') {
      const cmdPart = cli.nodeScriptPath
        ? `& "${cli.executablePath}" "${cli.nodeScriptPath}"`
        : `& "${cli.executablePath}"`;
      const loginCmd =
        agent === 'claude'
          ? `${cmdPart} auth login`
          : agent === 'codex'
            ? `${cmdPart} login`
            : `${cmdPart} login`;
      spawn('cmd.exe', ['/c', 'start', 'powershell.exe', '-NoExit', '-Command', loginCmd], {
        detached: true,
        stdio: 'ignore',
      }).unref();
    }
    return { ok: true };
  });

  ipcMain.handle(
    'cc:open-run-in-cli',
    async (_ev, missionId: string, runId: string): Promise<{ ok: boolean; message?: string }> => {
      const snap = engine?.getSnapshot();
      const mission = snap?.missions.find((m) => m.id === missionId);
      const run = mission?.runs.find((r) => r.id === runId);
      if (!mission || !run) {
        return { ok: false, message: 'Запуск не найден.' };
      }

      const cli = snap?.cliStatuses[run.agent];
      if (!cli?.installed || !cli.executablePath) {
        return { ok: false, message: `${run.agent} CLI не установлен.` };
      }

      const sessionId = run.sessionId || mission.sessions[run.agent];
      const cwd =
        (run.cwd && fs.existsSync(run.cwd) ? run.cwd : undefined) ||
        (mission.worktreePath && fs.existsSync(mission.worktreePath)
          ? mission.worktreePath
          : undefined) ||
        (mission.projectPath && fs.existsSync(mission.projectPath)
          ? mission.projectPath
          : process.cwd());

      // For Antigravity: open its native graphical Web UI (agy --hub) inside a clean desktop window!
      if (run.agent === 'antigravity') {
        try {
          const hubUrl = await ensureAgyHubRunning(cli.executablePath, cwd);
          openAgyHubWindow(hubUrl, sessionId);
          return { ok: true };
        } catch (err) {
          return {
            ok: false,
            message: err instanceof Error ? err.message : String(err),
          };
        }
      }

      const psEscape = (s: string) => `'${s.replace(/'/g, "''")}'`;
      const cliArgs: string[] = [];
      if (cli.nodeScriptPath) cliArgs.push(cli.nodeScriptPath);

      if (run.agent === 'claude') {
        if (sessionId) cliArgs.push('--resume', sessionId);
      } else if (run.agent === 'codex') {
        if (sessionId) cliArgs.push('resume', sessionId);
      } else if (run.agent === 'antigravity') {
        if (sessionId) cliArgs.push('--resume', sessionId);
      }

      if (process.platform === 'win32') {
        const invokeLine = `& ${psEscape(cli.executablePath)}${
          cliArgs.length > 0 ? ' ' + cliArgs.map(psEscape).join(' ') : ''
        }`;
        const psScript = [
          '[Console]::InputEncoding = [System.Text.Encoding]::UTF8',
          '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
          `Set-Location -LiteralPath ${psEscape(cwd)}`,
          `$Host.UI.RawUI.WindowTitle = ${psEscape(`${cli.name}${sessionId ? ` · ${sessionId.slice(0, 8)}` : ''}`)}`,
          invokeLine,
        ].join('; ');

        const encoded = Buffer.from(psScript, 'utf16le').toString('base64');

        // Prefer Windows Terminal (wt.exe) when installed, otherwise classic PowerShell window
        const wtPath = path.join(
          process.env.LOCALAPPDATA || '',
          'Microsoft',
          'WindowsApps',
          'wt.exe'
        );
        if (fs.existsSync(wtPath)) {
          spawn(
            wtPath,
            ['-d', cwd, 'powershell.exe', '-NoExit', '-EncodedCommand', encoded],
            { detached: true, stdio: 'ignore' }
          ).unref();
        } else {
          spawn(
            'cmd.exe',
            [
              '/c',
              'start',
              `${cli.name} CLI`,
              'powershell.exe',
              '-NoExit',
              '-EncodedCommand',
              encoded,
            ],
            { detached: true, stdio: 'ignore' }
          ).unref();
        }
        return { ok: true };
      }

      return { ok: false, message: 'Открытие терминала пока поддерживается только на Windows.' };
    }
  );
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showAndFocusWindow();
  });

  app.whenReady().then(async () => {
    if (process.platform === 'win32') {
      app.setAppUserModelId('AgentCommandCenter');
    }

    previewServer = new LocalPreviewServer((changedFile) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('cc:preview-files-changed', changedFile);
      }
    });

    const appRootDir = app.getAppPath();
    const bridgeResourcesDir = app.isPackaged
      ? path.join(process.resourcesPath, 'bridge')
      : path.join(appRootDir, 'dist-electron', 'bridge');
    engine = new OrchestratorEngine(app.getPath('userData'), appRootDir, {
      onSnapshotChanged: (snapshot) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('cc:snapshot', snapshot);
        }
      },
      onStreamEvent: (event) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('cc:stream', event);
        }
      },
      onNotify: (title, body, missionId) => {
        if (Notification.isSupported()) {
          const n = new Notification({
            title,
            body,
            icon: createAppIcon(),
          });
          n.on('click', () => showAndFocusWindow(missionId));
          n.show();
        }
      },
      onFocusMission: (missionId) => {
        showAndFocusWindow(missionId);
      },
      onOpenTarget: async (target) => {
        try {
          const isLocalUrl = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(target);
          const isLocalHtml = !/^https?:\/\//i.test(target) && /\.html?$/i.test(target);

          if ((isLocalUrl || isLocalHtml) && previewServer && mainWindow && !mainWindow.isDestroyed()) {
            let url = target;
            let baseUrl = '';
            let rootDir = '';
            let htmlFiles: string[] = [];
            if (isLocalHtml && fs.existsSync(target)) {
              const info = await previewServer.setRootDir(
                path.dirname(target),
                path.basename(target)
              );
              url = info.entryUrl;
              baseUrl = info.baseUrl;
              rootDir = info.rootDir;
              htmlFiles = info.htmlFiles;
            }
            mainWindow.webContents.send('cc:open-preview', {
              url,
              baseUrl,
              rootDir,
              htmlFiles,
            });
            showAndFocusWindow();
            return { ok: true, message: `Opened in Agent Command Center Live Preview: ${url}` };
          }

          if (/^https?:\/\//i.test(target)) {
            await shell.openExternal(target);
            return { ok: true, message: `Opened URL in browser: ${target}` };
          }
          const err = await shell.openPath(target);
          if (err) return { ok: false, message: err };
          return { ok: true, message: `Opened in default app/browser: ${target}` };
        } catch (e) {
          return { ok: false, message: e instanceof Error ? e.message : String(e) };
        }
      },
    }, bridgeResourcesDir);

    await engine.init();
    registerIpcHandlers();
    setupTray();
    createWindow();
  });

  app.on('before-quit', () => {
    isQuitting = true;
    if (agyHubProcess && agyHubProcess.exitCode === null) {
      try {
        agyHubProcess.kill();
      } catch {
        // ignore
      }
      agyHubProcess = null;
    }
    previewServer?.stop();
    engine?.shutdown();
  });

  app.on('window-all-closed', () => {
    // Keep alive in system tray when minimizeToTray is active
    if (isQuitting) {
      app.quit();
    }
  });
}
