import path from 'node:path';
import {pathToFileURL} from 'node:url';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  Notification,
  powerMonitor,
  shell,
  Tray,
  webContents,
} from 'electron';
import {createIdleUpdatePoll,prepareIdleUpdate,startHandoff,handoffActive,consumeUpdateError} from './orchestrator/selfUpdate';
import {resolveNodeExe} from './orchestrator/cliDetect';
import { approvalPage } from './orchestrator/approvalReview';
import { OrchestratorEngine } from './orchestrator/engine';
import {trustedQueueFrame} from './orchestrator/mergeQueueDesktop';
import { LocalPreviewServer } from './orchestrator/previewServer';
import { isNetworkPath, isPathInside, isSafeToOpenDirectly } from './orchestrator/safeOpen';
import type { AgentId, AppSettings, AttachmentItem, MissionMode, WorkspaceMode } from './orchestrator/types';

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let engine: OrchestratorEngine | null = null;
let previewServer: LocalPreviewServer | null = null;
let isQuitting = false;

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

/** Show a local path in the file manager without launching it. */
function revealLocalPath(target: string): { ok: boolean; message: string } {
  if (isNetworkPath(target)) return { ok: false, message: 'Network paths are not opened.' };
  if (!fs.existsSync(target)) return { ok: false, message: `Not found: ${target}` };
  shell.showItemInFolder(target);
  return {
    ok: true,
    message: `Shown in the file manager (not executed for safety): ${target}`,
  };
}

/**
 * The only place that hands local paths to `shell.openPath`. Directories and
 * allowlisted document/media/source types are opened; executables, scripts,
 * shortcuts and unknown types are only revealed (see orchestrator/safeOpen.ts).
 */
async function openLocalPathSafely(target: string): Promise<{ ok: boolean; message: string }> {
  if (isNetworkPath(target)) return { ok: false, message: 'Network paths are not opened.' };
  if (!fs.existsSync(target)) return { ok: false, message: `Not found: ${target}` };
  if (!isSafeToOpenDirectly(target)) return revealLocalPath(target);
  const err = await shell.openPath(target);
  if (err) return { ok: false, message: err };
  return { ok: true, message: `Opened in default app/browser: ${target}` };
}

/** Nearest ancestor containing `.git` (a directory in a checkout, a file in a worktree). */
function findRepositoryRoot(startDir: string): string | null {
  let dir = path.resolve(startDir);
  for (let depth = 0; depth < 40; depth++) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return null;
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

  // Electron window & webview security hardening: block popups, external main-window navigation,
  // and enforce sandboxed, preload-free webviews limited to http(s) / about:blank.
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
    const allowedDev = devUrl && targetUrl.startsWith(devUrl);
    const allowedFile = !devUrl && targetUrl.startsWith('file://');
    if (!allowedDev && !allowedFile) {
      event.preventDefault();
    }
  });

  mainWindow.webContents.on('will-attach-webview', (event, webPreferences, params) => {
    delete webPreferences.preload;
    webPreferences.nodeIntegration = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
    const src = String(params.src || '');
    const allowedSrc =
      !src ||
      src === 'about:blank' ||
      /^https?:\/\//i.test(src);
    if (!allowedSrc) {
      event.preventDefault();
    }
  });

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
  ipcMain.handle('cc:merge-queue-action',async (event,action:unknown,value?:unknown,head?:unknown)=>{
    const rendererUrl=process.env.VITE_DEV_SERVER_URL
      ? new URL(process.env.VITE_DEV_SERVER_URL).href : pathToFileURL(path.join(app.getAppPath(),'dist','index.html')).href;
    const trusted=()=>trustedQueueFrame(event.sender,event.senderFrame,mainWindow,rendererUrl);
    const q=engine?.mergeQueue;
    if(!q||!trusted()||!mainWindow)return {ok:false,error:'desktop_only'};
    if(action==='enqueue')return q.enqueue(value,'desktop');
    if(action==='remove')return q.remove(value);
    if(action==='stop')return q.stop();
    if(action==='gate'&&value===false)return q.setGate(false);
    if(action!=='start'&&!(action==='gate'&&value===true)&&
       !(action==='approve'&&typeof value==='number'&&typeof head==='string'&&/^[a-f0-9]{40}$/.test(head)))return {ok:false,error:'invalid_action'};
    const snapshot=q.consentFingerprint();
    const items=q.list().items.filter(i=>i.stage!=='merged');
    const info=action==='gate'?'Разрешить слияния в main после CI и ревью на точном SHA. Очередь не запустится сама.':
      action==='approve'?'Разрешить только PR #'+value+' на HEAD '+head+'. Проверки будут повторены.':
      'Запустить обработку: '+items.map(i=>'#'+i.prNumber).join(', ')+'. PR-ветки могут обновиться обычным push; если слияние разрешено, зелёные и одобренные PR будут слиты.';
    const answer=await dialog.showMessageBox(mainWindow,{type:'warning',buttons:['Отмена','Подтвердить'],cancelId:0,defaultId:0,
      title:'Agent Command Center',message:info});
    if(answer.response!==1||!trusted()||engine?.mergeQueue!==q||snapshot!==q.consentFingerprint())return {ok:false,error:'not_confirmed_or_queue_changed'};
    if(action==='gate')return q.setGate(true);
    return action==='approve'?q.start({prNumber:value as number,head:head as string}):q.start();
  });
  ipcMain.handle('cc:get-snapshot', () => {
    return engine?.getSnapshot();
  });

  ipcMain.handle('cc:refresh-clis', async () => {
    return engine?.refreshCliStatuses();
  });

  ipcMain.handle('cc:refresh-quotas', async () => {
    return engine?.refreshQuotas();
  });

  ipcMain.handle('cc:approve-readonly-project', (_ev, selected: string) =>
    engine?.approveReadonlyProject(selected) ?? { ok: false });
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
        acceptanceCriteria?: string;
        maxReviewRounds?: number;
        missionMode?: MissionMode;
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
      patch: { title?: string; pinned?: boolean; archived?: boolean; missionMode?: MissionMode }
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
        acceptanceCriteria?: string;
        maxReviewRounds?: number;
        missionMode?: MissionMode;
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
          // Paths here come from clickable agent output: reject UNC/device paths before any
          // fs access (existsSync on \\host\share triggers outbound SMB/NTLM authentication).
          if (isNetworkPath(stripped)) {
            return { ok: false, error: 'Сетевые пути не открываются в превью.' };
          }
          if (path.isAbsolute(stripped) && fs.existsSync(stripped)) {
            if (rootDir && isPathInside(stripped, rootDir)) {
              preferredRel = path.relative(rootDir, stripped);
            } else if (
              [mission?.projectPath, mission?.worktreePath].some(
                (root) => typeof root === 'string' && root !== '' && isPathInside(stripped, root)
              )
            ) {
              rootDir = path.dirname(stripped);
              preferredRel = path.basename(stripped);
            } else {
              // Never re-root the preview HTTP server onto an arbitrary folder outside the project
              return {
                ok: false,
                error: 'Превью открывается только для файлов внутри папки проекта.',
              };
            }
          } else {
            preferredRel = stripped;
            const relCandidates = [rootDir, mission?.projectPath]
              .filter((r): r is string => typeof r === 'string' && r !== '')
              .map((r) => path.resolve(r, stripped));
            if (relCandidates.some((c) => isNetworkPath(c))) {
              return { ok: false, error: 'Сетевые пути не открываются в превью.' };
            }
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
      const res = await openLocalPathSafely(target);
      return { ok: res.ok };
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

  ipcMain.handle(
    'cc:create-pr',
    (_ev, missionId: string, title?: string, body?: string) => {
      return engine?.createPullRequest(missionId, title, body);
    }
  );

  ipcMain.handle('cc:discard-worktree', (_ev, missionId: string) => {
    return engine?.discardWorktree(missionId);
  });

  ipcMain.handle('cc:toggle-agy-mcp', (_ev, enable: boolean) => {
    return engine?.toggleAgyMcp(enable);
  });

  ipcMain.handle('cc:open-path', async (_ev, targetPath: string) => {
    if (!targetPath) return { ok: false };
    const res = await openLocalPathSafely(targetPath);
    return { ok: res.ok };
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
    (_ev, missionId: string, runId: string): { ok: boolean; message?: string } => {
      const snap = engine?.getSnapshot();
      const mission = snap?.missions.find((m) => m.id === missionId);
      const run = mission?.runs.find((r) => r.id === runId);
      if (!mission || !run) {
        return { ok: false, message: 'Запуск не найден.' };
      }

      if (run.agent === 'dots') {
        void shell.openExternal('https://chatgpt.com');
        return { ok: true };
      }

      if (run.agent === 'duet') {
        void shell.openExternal('https://claude.ai');
        return { ok: true };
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

      const psEscape = (s: string) => `'${s.replace(/'/g, "''")}'`;
      const agentCfg = snap?.settings.agents[run.agent];
      const cliArgs: string[] = [];
      if (cli.nodeScriptPath) cliArgs.push(cli.nodeScriptPath);

      if (run.agent === 'claude') {
        if (sessionId) cliArgs.push('--resume', sessionId);
        if (agentCfg?.model?.trim()) cliArgs.push('--model', agentCfg.model.trim());
        if (agentCfg?.effort) cliArgs.push('--effort', agentCfg.effort);
      } else if (run.agent === 'codex') {
        if (sessionId) cliArgs.push('resume', sessionId);
        if (agentCfg?.model?.trim()) cliArgs.push('-m', agentCfg.model.trim());
        if (agentCfg?.effort) {
          const codexEffort = agentCfg.effort === 'max' ? 'xhigh' : agentCfg.effort;
          cliArgs.push('-c', `model_reasoning_effort="${codexEffort}"`);
        }
      } else if (run.agent === 'antigravity') {
        if (sessionId) cliArgs.push('--resume', sessionId);
        const rawModel = agentCfg?.model?.trim();
        const rawEffort = agentCfg?.effort;
        let resolvedModel = rawModel;
        let resolvedEffort: string | undefined = rawEffort || undefined;
        if (rawModel) {
          const entry = (snap?.availableModels?.antigravity ?? []).find((m) => m.id === rawModel);
          if (entry?.effortSlugs) {
            const order = rawEffort
              ? [rawEffort, 'xhigh', 'high', 'medium', 'low']
              : ['high', 'medium', 'xhigh', 'low'];
            for (const key of order) {
              if (entry.effortSlugs[key]) {
                resolvedModel = entry.effortSlugs[key];
                resolvedEffort = undefined;
                break;
              }
            }
          }
        }
        if (resolvedModel) cliArgs.push('--model', resolvedModel);
        if (resolvedEffort) cliArgs.push('--effort', resolvedEffort);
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

  ipcMain.handle('cc:get-mission-context', (_ev, missionId: string) => {
    return engine?.getMissionContext(missionId);
  });

  ipcMain.handle('cc:reset-agent-context', (_ev, missionId: string, agent: AgentId) => {
    return engine?.resetAgentContext(missionId, agent);
  });

  ipcMain.handle('cc:start-dots-tunnel', (_ev, provider?: 'ngrok' | 'cloudflared' | 'ssh') => {
    return engine?.startDotsTunnel(provider);
  });

  ipcMain.handle('cc:stop-dots-tunnel', () => {
    return engine?.stopDotsTunnel();
  });

  ipcMain.handle('cc:configure-ngrok-token', (_ev, token: string) => {
    return engine?.configureNgrokToken(token);
  });

  ipcMain.handle('cc:revoke-dots-connections', (_ev, scope?: 'all' | 'dots' | 'duet') => {
    return engine?.revokeDotsConnections(scope);
  });

  ipcMain.handle('cc:test-duet-webhook', (event) => {
    const rendererUrl = process.env.VITE_DEV_SERVER_URL
      ? new URL(process.env.VITE_DEV_SERVER_URL).href : pathToFileURL(path.join(app.getAppPath(), 'dist', 'index.html')).href;
    if (!engine || !trustedQueueFrame(event.sender, event.senderFrame, mainWindow, rendererUrl))
      return { ok: false, message: 'Проверка доступна только из настроек ACC.' };
    return engine.testDuetWebhook();
  });

  ipcMain.handle('cc:generate-duet-api-key', () => {
    return engine?.generateDuetApiKey();
  });

  ipcMain.handle('cc:revoke-duet-api-key', () => {
    return engine?.revokeDuetApiKey();
  });
}

const gotLock = !(!app.isPackaged && process.platform==='win32' && handoffActive(app.getAppPath())) && app.requestSingleInstanceLock();
let selfUpdateTimer:NodeJS.Timeout|undefined;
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
      onConfirmDotsConnection: async (info) => {
        // The OAuth consent page is public (tunnel URL); only the person at this desktop may approve.
        showAndFocusWindow();
        if (!mainWindow || mainWindow.isDestroyed()) return false;
        let redirectHost = info.redirectUri;
        try {
          redirectHost = new URL(info.redirectUri).host;
        } catch {
          return false;
        }
        const isOpenAiHost = /(^|\.)(chatgpt\.com|openai\.com)$/i.test(redirectHost);
        const isAnthropicHost = /(^|\.)(claude\.ai|claude\.com|anthropic\.com)$/i.test(redirectHost);
        const isTrustedHost = isOpenAiHost || isAnthropicHost;
        const isDuet = info.targetAgent === 'duet';
        const serviceTitle = isDuet ? 'Подключение Claude Duet' : 'Подключение OpenAI Dots';
        const expectedProvider = isDuet ? 'Claude / Claude Duet' : 'ChatGPT / OpenAI Dots';
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 110_000);
        try {
          const { response } = await dialog.showMessageBox(mainWindow, {
            type: 'warning',
            title: serviceTitle,
            message: `Разрешить подключение «${info.clientName.slice(0, 80)}»?`,
            detail: [
              `Адрес возврата: ${redirectHost}${isTrustedHost ? '' : '  ⚠ неизвестный домен (не claude.ai и не chatgpt.com)'}`,
              'Ресурс: ' + (info.resource ?? 'не указан'),
              `Права: ${info.scope.slice(0, 120)}`,
              '',
              info.scope === 'acc:standalone-worker' ? 'Только одна задача от Claude Duet: получение, прогресс и ответ. Без локальных команд и доступа к другим миссиям.' : 'Подключённый клиент сможет запускать ваших локальных агентов (Claude, Codex, Antigravity) с доступом к файлам и командам.',
              `Разрешайте, только если вы сами прямо сейчас подключаете ${expectedProvider}. Если вы этого не делали — нажмите «Отклонить» и остановите туннель.`,
            ].join('\n'),
            buttons: ['Отклонить', 'Разрешить'],
            defaultId: 0,
            cancelId: 0,
            noLink: true,
            signal: controller.signal,
          });
          return response === 1;
        } catch {
          return false;
        } finally {
          clearTimeout(timer);
        }
      },
      onConfirmRemoteRun: async (info) => {
        // Only used when "ask at the desktop before remote tasks" is on in Settings.
        showAndFocusWindow();
        if (!mainWindow || mainWindow.isDestroyed()) return false;
        const who = info.sourceAgent === 'duet' ? 'Claude Duet' : 'OpenAI Dots';
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 10 * 60_000);
        try {
          let page = 0;
          while (!controller.signal.aborted && mainWindow && !mainWindow.isDestroyed()) {
            const view = approvalPage(info.summary,page,info.standalone,who);
            const {response} = await dialog.showMessageBox(mainWindow, {
              ...view, type:'question', title:'Задача из ' + who + ' · ' + info.action,
              defaultId:0, cancelId:0, noLink:true, signal:controller.signal,
            });
            if (response === 0 || controller.signal.aborted) return false;
            if (response === 1) return true;
            if (view.buttons[response] === 'Далее') page++;
            else if (view.buttons[response] === 'Назад') page--;
            else return false;
          }
          return false;
        } catch {
          return false;
        } finally {
          clearTimeout(timer);
        }
      },
      onLaunchAtLoginChanged: (enabled) => {
        try {
          app.setLoginItemSettings({
            openAtLogin: enabled,
            path: process.execPath,
            args: app.isPackaged ? [] : [app.getAppPath()],
          });
        } catch {
          // ignore OS policy restrictions
        }
      },
      onOpenTarget: async (target, opts) => {
        try {
          if (opts?.revealOnly) {
            return revealLocalPath(target);
          }
          const isLocalUrl = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(target);
          // HTML pages and Markdown docs are shown in the embedded Live Preview pane
          const isLocalHtml =
            !/^https?:\/\//i.test(target) && /\.(html?|md|markdown)$/i.test(target);

          if ((isLocalUrl || isLocalHtml) && previewServer && mainWindow && !mainWindow.isDestroyed()) {
            let url = target;
            let baseUrl = '';
            let rootDir = '';
            let htmlFiles: string[] = [];
            if (isLocalHtml && fs.existsSync(target)) {
              // Markdown: serve from the repository root so ../README.md and ../img.png links
              // work. HTML keeps its own folder as root so root-relative URLs (/assets/app.js)
              // in built pages such as dist/index.html still resolve.
              const previewRoot = /\.(md|markdown)$/i.test(target)
                ? findRepositoryRoot(path.dirname(target)) ?? path.dirname(target)
                : path.dirname(target);
              const info = await previewServer.setRootDir(
                previewRoot,
                path.relative(previewRoot, target).replace(/\\/g, '/')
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
          return await openLocalPathSafely(target);
        } catch (e) {
          return { ok: false, message: e instanceof Error ? e.message : String(e) };
        }
      },
    }, bridgeResourcesDir);

    await engine.init();
    if(process.platform==='win32' && !app.isPackaged && !process.env.VITE_DEV_SERVER_URL) {
      if(consumeUpdateError(appRootDir)) engine.reportSelfUpdateFailure('Не удалось применить подготовленное обновление ACC.');
      const idle=()=>!isQuitting && engine?.idleForSelfUpdate()===true;
      const poll=createIdleUpdatePoll(idle, failed=>{
        const node=resolveNodeExe();
        return prepareIdleUpdate({root:appRootDir,node,idle,failed,
          handoff:p=>startHandoff(p,node,idle,()=>{isQuitting=true;app.quit();})});
      }, (message,target)=>engine?.reportSelfUpdateFailure(message,target));
      selfUpdateTimer=setInterval(()=>void poll(),5*60_000);selfUpdateTimer.unref();
      void poll();
    }
    if (engine.getSnapshot().settings.launchAtLogin) {
      try {
        app.setLoginItemSettings({
          openAtLogin: true,
          path: process.execPath,
          args: app.isPackaged ? [] : [app.getAppPath()],
        });
      } catch {
        // ignore
      }
    }
    powerMonitor.on('resume', () => {
      engine?.onSystemResume();
    });
    registerIpcHandlers();
    setupTray();
    createWindow();
  });

  const destroyTray = () => {
    if (tray) {
      try {
        tray.destroy();
      } catch {
        // ignore
      }
      tray = null;
    }
  };

  let flushing: Promise<void> | undefined;
  let flushed = false;
  app.on('before-quit', (event) => {
    clearInterval(selfUpdateTimer);
    isQuitting = true;
    destroyTray();
    previewServer?.stop();
    if (engine && !flushed) {
      event.preventDefault();
      flushing ??= engine.shutdown().finally(() => { flushed = true; app.quit(); });
    }
  });

  app.on('will-quit', () => {
    destroyTray();
  });

  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => {
      isQuitting = true;
      destroyTray();
      app.quit();
    });
  }

  app.on('window-all-closed', () => {
    // Keep alive in system tray when minimizeToTray is active
    if (isQuitting) {
      app.quit();
    }
  });
}
