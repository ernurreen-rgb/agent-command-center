import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Camera,
  Check,
  ExternalLink,
  Loader2,
  Monitor,
  RefreshCw,
  Smartphone,
  Terminal,
  X,
} from 'lucide-react';
import type { AttachmentItem } from '../types';
import { primeAttachmentPreview } from './AttachmentPreview';

interface ElectronWebviewElement extends HTMLElement {
  src: string;
  reload: () => void;
  reloadIgnoringCache: () => void;
  goBack: () => void;
  goForward: () => void;
  canGoBack: () => boolean;
  canGoForward: () => boolean;
  getWebContentsId: () => number;
  getURL: () => string;
  getTitle: () => string;
  loadURL: (url: string) => Promise<void>;
  openDevTools: () => void;
}

declare global {
  namespace JSX {
    interface IntrinsicElements {
      webview: React.DetailedHTMLProps<
        React.HTMLAttributes<ElectronWebviewElement> & {
          src?: string;
          partition?: string;
          webpreferences?: string;
          allowpopups?: string;
        },
        ElectronWebviewElement
      >;
    }
  }
}

export interface PreviewConsoleError {
  id: string;
  message: string;
  sourceId?: string;
  line?: number;
}

interface PreviewPaneProps {
  url: string;
  baseUrl: string;
  projectKey?: string;
  htmlFiles: string[];
  reloadTick: number;
  lastChangedFile?: string;
  width: number;
  onResizeWidth: (width: number) => void;
  onNavigateUrl: (url: string) => void;
  onAttachScreenshot: (item: AttachmentItem) => void;
  onSendErrorsToChat: (text: string) => void;
  onClose: () => void;
}

function normalizeUserUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^(localhost|127\.0\.0\.1)(:\d+)?(\/.*)?$/i.test(trimmed)) {
    return `http://${trimmed}`;
  }
  if (/^:\d+/.test(trimmed)) {
    return `http://localhost${trimmed}`;
  }
  return `http://${trimmed}`;
}

export const PreviewPane: React.FC<PreviewPaneProps> = ({
  url,
  baseUrl,
  projectKey,
  htmlFiles,
  reloadTick,
  lastChangedFile,
  width,
  onResizeWidth,
  onNavigateUrl,
  onAttachScreenshot,
  onSendErrorsToChat,
  onClose,
}) => {
  const webviewRef = useRef<ElectronWebviewElement | null>(null);
  const [urlInput, setUrlInput] = useState(url);
  const [loading, setLoading] = useState(false);
  const [canBack, setCanBack] = useState(false);
  const [canForward, setCanForward] = useState(false);
  const [viewport, setViewport] = useState<'desktop' | 'mobile'>('desktop');
  const [autoReload, setAutoReload] = useState(true);
  const [capturing, setCapturing] = useState(false);
  const [capturedToast, setCapturedToast] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [consoleErrors, setConsoleErrors] = useState<PreviewConsoleError[]>([]);
  const [consoleOpen, setConsoleOpen] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const lastReloadTickRef = useRef(reloadTick);
  const webviewReadyRef = useRef(false);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    };
  }, []);

  const previewPartition = React.useMemo(() => {
    const raw = (projectKey || baseUrl || 'default').toLowerCase();
    let hash = 0;
    for (let i = 0; i < raw.length; i += 1) {
      hash = (hash * 31 + raw.charCodeAt(i)) | 0;
    }
    // Ephemeral non-persist partition per project so cookies/storage stay isolated
    return `acc-preview-${Math.abs(hash).toString(36)}`;
  }, [projectKey, baseUrl]);

  useEffect(() => {
    setUrlInput(url);
    setLoadError(null);
  }, [url]);

  // Attach native Electron webview lifecycle listeners
  useEffect(() => {
    const wv = webviewRef.current;
    if (!wv) return;

    const onStartLoading = () => {
      setLoading(true);
      setLoadError(null);
    };
    const onStopLoading = () => {
      setLoading(false);
      webviewReadyRef.current = true;
      try {
        setCanBack(wv.canGoBack());
        setCanForward(wv.canGoForward());
        const current = wv.getURL();
        if (current) setUrlInput(current);
      } catch {
        // ignore
      }
    };
    const onDidNavigate = (ev: Event) => {
      const navUrl = (ev as unknown as { url?: string }).url;
      if (navUrl) setUrlInput(navUrl);
      setConsoleErrors([]);
      try {
        setCanBack(wv.canGoBack());
        setCanForward(wv.canGoForward());
      } catch {
        // ignore
      }
    };
    const onDidFailLoad = (ev: Event) => {
      const failEv = ev as unknown as {
        errorCode?: number;
        errorDescription?: string;
        validatedURL?: string;
        isMainFrame?: boolean;
      };
      // Ignore benign aborted loads (-3) and sub-frame cancellations
      if (failEv.errorCode === -3 || failEv.isMainFrame === false) return;
      setLoading(false);
      setLoadError(
        `${failEv.errorDescription || 'Ошибка загрузки'} (${failEv.validatedURL || url})`
      );
    };
    const onConsoleMessage = (ev: Event) => {
      const cEv = ev as unknown as {
        level?: number;
        message?: string;
        sourceId?: string;
        line?: number;
      };
      // level 3 === console.error in Electron webview
      if (cEv.level === 3 && cEv.message) {
        setConsoleErrors((prev) => [
          ...prev.slice(-19),
          {
            id: `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            message: cEv.message!,
            sourceId: cEv.sourceId,
            line: cEv.line,
          },
        ]);
      }
    };

    wv.addEventListener('did-start-loading', onStartLoading);
    wv.addEventListener('did-stop-loading', onStopLoading);
    wv.addEventListener('did-navigate', onDidNavigate);
    wv.addEventListener('did-navigate-in-page', onDidNavigate);
    wv.addEventListener('did-fail-load', onDidFailLoad);
    wv.addEventListener('console-message', onConsoleMessage);

    return () => {
      wv.removeEventListener('did-start-loading', onStartLoading);
      wv.removeEventListener('did-stop-loading', onStopLoading);
      wv.removeEventListener('did-navigate', onDidNavigate);
      wv.removeEventListener('did-navigate-in-page', onDidNavigate);
      wv.removeEventListener('did-fail-load', onDidFailLoad);
      wv.removeEventListener('console-message', onConsoleMessage);
    };
  }, [url]);

  // Auto-reload when workspace files change
  useEffect(() => {
    if (reloadTick === lastReloadTickRef.current) return;
    lastReloadTickRef.current = reloadTick;
    if (!autoReload) return;
    const wv = webviewRef.current;
    if (!wv || !webviewReadyRef.current) return;
    try {
      setConsoleErrors([]);
      wv.reloadIgnoringCache();
    } catch {
      // ignore if webview not yet ready
    }
  }, [reloadTick, autoReload]);

  // Drag resize splitter (with unmount cleanup)
  const startResize = (e: React.MouseEvent) => {
    e.preventDefault();
    dragCleanupRef.current?.();
    setIsDragging(true);
    const startX = e.clientX;
    const startW = width;

    const onMove = (ev: MouseEvent) => {
      const delta = startX - ev.clientX;
      const maxW = Math.max(460, Math.floor(window.innerWidth * 0.68));
      const next = Math.max(360, Math.min(maxW, startW + delta));
      onResizeWidth(next);
    };
    const cleanup = () => {
      setIsDragging(false);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', cleanup);
      dragCleanupRef.current = null;
    };
    dragCleanupRef.current = cleanup;
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', cleanup);
  };

  const handleReload = () => {
    const wv = webviewRef.current;
    setLoadError(null);
    setConsoleErrors([]);
    if (!wv) return;
    try {
      if (webviewReadyRef.current) {
        wv.reloadIgnoringCache();
      } else if (url) {
        void wv.loadURL(url);
      }
    } catch {
      if (url) {
        try {
          void wv.loadURL(url);
        } catch {
          onNavigateUrl(url);
        }
      }
    }
  };

  const handleSubmitUrl = (e: React.FormEvent) => {
    e.preventDefault();
    const normalized = normalizeUserUrl(urlInput);
    if (!normalized) return;
    setLoadError(null);
    setConsoleErrors([]);
    onNavigateUrl(normalized);
    if (normalized === url) {
      handleReload();
    }
  };

  const handleCaptureToChat = async () => {
    const wv = webviewRef.current;
    if (!wv || capturing) return;
    setCapturing(true);
    try {
      const wcId = wv.getWebContentsId();
      const title = (() => {
        try {
          return wv.getTitle() || 'preview';
        } catch {
          return 'preview';
        }
      })();
      const res = await window.commandCenter.captureWebview(wcId, title);
      if (res.ok && res.attachment) {
        if (res.dataUrl) {
          primeAttachmentPreview(res.attachment.path, res.dataUrl);
        }
        onAttachScreenshot(res.attachment);
        setCapturedToast(true);
        window.setTimeout(() => setCapturedToast(false), 1600);
      }
    } finally {
      setCapturing(false);
    }
  };

  const handleSendErrors = () => {
    if (consoleErrors.length === 0) return;
    const formatted = consoleErrors
      .map((err) => `- ${err.message}${err.line ? ` (line ${err.line})` : ''}`)
      .join('\n');
    onSendErrorsToChat(`Исправь ошибки в консоли превью (${urlInput}):\n${formatted}`);
    setConsoleOpen(false);
  };

  const handleOpenExternal = () => {
    const target = urlInput.trim() || url;
    if (target) {
      void window.commandCenter.openExternalUrl(target);
    }
  };

  return (
    <section
      style={{ width }}
      className="relative shrink-0 border-l border-[#EAEAE6] dark:border-[#2E2D2A] bg-white dark:bg-[#1F1E1D] flex flex-col overflow-hidden"
    >
      {/* Left resize drag handle */}
      <div
        onMouseDown={startResize}
        title="Потяни, чтобы изменить ширину превью"
        className="absolute left-0 top-0 bottom-0 w-1.5 -ml-0.5 cursor-col-resize hover:bg-[#C66547]/35 active:bg-[#C66547]/55 transition z-20"
      />

      {/* Minimal Top Toolbar */}
      <div className="h-10 shrink-0 px-2.5 border-b border-[#EAEAE6] dark:border-[#2E2D2A] bg-[#FAFAFA] dark:bg-[#1B1A19] flex items-center gap-1.5 select-none">
        {/* Back / Forward / Reload */}
        <div className="flex items-center gap-0.5 shrink-0">
          <button
            type="button"
            disabled={!canBack}
            onClick={() => webviewRef.current?.goBack()}
            title="Назад"
            className="p-1 rounded-md text-[#7A7974] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] hover:bg-[#EFECE6] dark:hover:bg-[#2C2B29] disabled:opacity-30 cursor-pointer"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            disabled={!canForward}
            onClick={() => webviewRef.current?.goForward()}
            title="Вперёд"
            className="p-1 rounded-md text-[#7A7974] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] hover:bg-[#EFECE6] dark:hover:bg-[#2C2B29] disabled:opacity-30 cursor-pointer"
          >
            <ArrowRight className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={handleReload}
            title="Перезагрузить превью"
            className="p-1 rounded-md text-[#7A7974] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] hover:bg-[#EFECE6] dark:hover:bg-[#2C2B29] cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin text-[#C66547]' : ''}`} />
          </button>
        </div>

        {/* Clean Address Bar */}
        <form onSubmit={handleSubmitUrl} className="flex-1 min-w-0">
          <input
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            placeholder="http://localhost:5173 или путь…"
            className="w-full h-7 px-2.5 rounded-lg bg-white dark:bg-[#262523] border border-[#E2E1DC] dark:border-[#363532] text-[12px] font-code text-[#1F1F1E] dark:text-[#ECEBE4] placeholder:text-[#9B9A93] focus:outline-none focus:border-[#C66547]"
          />
        </form>

        {/* Controls: Viewport + Auto-reload + Screenshot-to-Chat + External + Close */}
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => setViewport(viewport === 'desktop' ? 'mobile' : 'desktop')}
            title={
              viewport === 'desktop'
                ? 'Переключить на мобильный вид (390px)'
                : 'Переключить на десктопный вид (100%)'
            }
            className={`p-1.5 rounded-md transition cursor-pointer ${
              viewport === 'mobile'
                ? 'bg-[#EAE9E4] dark:bg-[#32312E] text-[#1F1F1E] dark:text-[#ECEBE4]'
                : 'text-[#7A7974] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] hover:bg-[#EFECE6] dark:hover:bg-[#2C2B29]'
            }`}
          >
            {viewport === 'desktop' ? (
              <Monitor className="w-3.5 h-3.5" />
            ) : (
              <Smartphone className="w-3.5 h-3.5" />
            )}
          </button>

          <button
            type="button"
            onClick={() => setAutoReload((v) => !v)}
            title={
              autoReload
                ? `Автообновление при правках агентов включено${lastChangedFile ? ` (последний: ${lastChangedFile})` : ''}`
                : 'Автообновление выключено'
            }
            className={`px-1.5 py-1 rounded-md text-[11px] inline-flex items-center gap-1 transition cursor-pointer ${
              autoReload
                ? 'text-[#3D3D3A] dark:text-[#D5D4CC] hover:bg-[#EFECE6] dark:hover:bg-[#2C2B29]'
                : 'text-[#9B9A93] hover:bg-[#EFECE6] dark:hover:bg-[#2C2B29]'
            }`}
          >
            <span
              className={`w-1.5 h-1.5 rounded-full ${
                autoReload ? 'bg-[#3D8B68]' : 'bg-[#C4C3BC] dark:bg-[#52514B]'
              }`}
            />
            <span>Авто</span>
          </button>

          {consoleErrors.length > 0 && (
            <button
              type="button"
              onClick={() => setConsoleOpen((v) => !v)}
              title="Ошибки консоли JS"
              className="px-1.5 py-1 rounded-md bg-[#FDF6F3] dark:bg-[#332420] border border-[#F2DCD2] dark:border-[#4A322A] text-[11px] text-[#B84A39] dark:text-[#E28F72] inline-flex items-center gap-1 cursor-pointer"
            >
              <AlertCircle className="w-3 h-3" />
              <span className="font-code">{consoleErrors.length}</span>
            </button>
          )}

          {/* 1-Click Screenshot to Chat */}
          <button
            type="button"
            onClick={() => void handleCaptureToChat()}
            disabled={capturing || !url}
            title="Сделать скриншот превью и сразу прикрепить в чат агенту"
            className={`h-7 px-2 rounded-lg text-[11.5px] font-medium inline-flex items-center gap-1.5 transition cursor-pointer disabled:opacity-40 ${
              capturedToast
                ? 'bg-[#EDF7F1] dark:bg-[#1E3127] text-[#2D6A4F] dark:text-[#74C69D] border border-[#CBE5D6] dark:border-[#2E4D3D]'
                : 'bg-[#F2F1ED] hover:bg-[#E6E5DF] dark:bg-[#2E2D2A] dark:hover:bg-[#3A3935] text-[#1F1F1E] dark:text-[#ECEBE4]'
            }`}
          >
            {capturing ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : capturedToast ? (
              <Check className="w-3.5 h-3.5" />
            ) : (
              <Camera className="w-3.5 h-3.5" />
            )}
            <span>{capturedToast ? 'В чате' : 'В чат'}</span>
          </button>

          <button
            type="button"
            onClick={handleOpenExternal}
            title="Открыть во внешнем браузере"
            className="p-1.5 rounded-md text-[#7A7974] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] hover:bg-[#EFECE6] dark:hover:bg-[#2C2B29] cursor-pointer"
          >
            <ExternalLink className="w-3.5 h-3.5" />
          </button>

          <button
            type="button"
            onClick={onClose}
            title="Закрыть превью"
            className="p-1.5 rounded-md text-[#7A7974] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] hover:bg-[#EFECE6] dark:hover:bg-[#2C2B29] cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Quick file switcher when multiple HTML pages exist in the project */}
      {htmlFiles.length > 1 && baseUrl && (
        <div className="px-2.5 py-1.5 border-b border-[#EAEAE6] dark:border-[#2E2D2A] bg-white dark:bg-[#1F1E1D] flex items-center gap-1.5 overflow-x-auto select-none">
          {htmlFiles.slice(0, 6).map((file) => {
            const targetUrl = `${baseUrl}/${file
              .split('/')
              .map((s) => encodeURIComponent(s))
              .join('/')}`;
            const isActive = url === targetUrl;
            return (
              <button
                key={file}
                type="button"
                onClick={() => onNavigateUrl(targetUrl)}
                className={`px-2 py-0.5 rounded-md font-code text-[11px] shrink-0 transition cursor-pointer ${
                  isActive
                    ? 'bg-[#F2F1ED] dark:bg-[#2E2D2A] text-[#1F1F1E] dark:text-[#ECEBE4] font-medium'
                    : 'text-[#7A7974] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4]'
                }`}
              >
                {file}
              </button>
            );
          })}
        </div>
      )}

      {/* Embedded Webview Area */}
      <div
        className={`relative flex-1 min-h-0 flex items-center justify-center overflow-auto ${
          viewport === 'mobile'
            ? 'bg-[#F2F1ED] dark:bg-[#151413] p-4'
            : 'bg-white dark:bg-[#1F1E1D]'
        }`}
      >
        {/* Transparent drag shield so webview never steals mouse events during split resize */}
        {isDragging && <div className="absolute inset-0 z-30 cursor-col-resize" />}

        {url ? (
          <div
            className={
              viewport === 'mobile'
                ? 'w-[390px] h-[760px] max-h-full rounded-[24px] border-[5px] border-[#262523] dark:border-[#3A3935] shadow-xl overflow-hidden bg-white shrink-0'
                : 'w-full h-full'
            }
          >
            <webview
              ref={webviewRef}
              src={url}
              partition={previewPartition}
              webpreferences="contextIsolation=yes,nodeIntegration=no,sandbox=yes"
              className="w-full h-full bg-white"
            />
          </div>
        ) : (
          <div className="text-xs text-[#8A8983]">Выберите проект или введите URL…</div>
        )}

        {/* Render load errors as an overlay without unmounting <webview> so Retry always works */}
        {loadError && (
          <div className="absolute inset-0 z-20 flex items-center justify-center bg-white/96 dark:bg-[#1F1E1D]/96 p-6">
            <div className="max-w-sm text-center space-y-3">
              <div className="text-[13px] font-medium text-[#1F1F1E] dark:text-[#ECEBE4]">
                Страница не загрузилась
              </div>
              <div className="text-[12px] text-[#7A7974] dark:text-[#96958D] break-words">
                {loadError}
              </div>
              <div className="flex items-center justify-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={handleReload}
                  className="px-3 py-1.5 rounded-lg bg-[#1F1F1E] text-white dark:bg-[#ECEBE4] dark:text-[#1F1F1E] text-xs font-medium cursor-pointer"
                >
                  Повторить
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Collapsible Console Errors Strip (with 1-click "Send errors to chat") */}
      {consoleOpen && consoleErrors.length > 0 && (
        <div className="shrink-0 max-h-44 border-t border-[#EAEAE6] dark:border-[#2E2D2A] bg-[#FAFAFA] dark:bg-[#181716] flex flex-col">
          <div className="px-3 py-1.5 border-b border-[#EAEAE6] dark:border-[#2C2B29] flex items-center justify-between gap-2 text-[11.5px]">
            <span className="inline-flex items-center gap-1.5 text-[#B84A39] dark:text-[#E28F72] font-medium">
              <Terminal className="w-3.5 h-3.5" />
              <span>Ошибки консоли ({consoleErrors.length})</span>
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleSendErrors}
                className="px-2 py-0.5 rounded-md bg-[#1F1F1E] text-white dark:bg-[#ECEBE4] dark:text-[#1F1F1E] text-[11px] font-medium cursor-pointer"
              >
                Вставить в чат
              </button>
              <button
                type="button"
                onClick={() => setConsoleErrors([])}
                className="text-[11px] text-[#8A8983] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] cursor-pointer"
              >
                Очистить
              </button>
            </div>
          </div>
          <div className="flex-1 overflow-y-auto px-3 py-2 space-y-1 font-code text-[11px] text-[#7A3E2A] dark:text-[#E5B8A8] select-text">
            {consoleErrors.map((err) => (
              <div key={err.id} className="break-words">
                • {err.message}
                {err.line ? <span className="opacity-65"> (:{err.line})</span> : null}
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
};
