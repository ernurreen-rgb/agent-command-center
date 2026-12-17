import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ExternalLink,
  FolderOpen,
  GitBranch,
  GitMerge,
  GitPullRequest,
  Loader2,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import type { WorktreeDiffInfo, WorktreeMergeResult, WorktreePrResult } from '../types';
import { useModalEscape } from '../hooks/useModalEscape';

interface DiffModalProps {
  missionId: string;
  missionTitle: string;
  onClose: () => void;
}

export const DiffModal: React.FC<DiffModalProps> = ({ missionId, missionTitle, onClose }) => {
  const [info, setInfo] = useState<WorktreeDiffInfo | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [commitMsg, setCommitMsg] = useState(`Command Center: ${missionTitle}`);
  const [actionStatus, setActionStatus] = useState<
    (WorktreeMergeResult & { prUrl?: string }) | null
  >(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [busy, setBusy] = useState(false);
  const closeTimerRef = useRef<number | null>(null);

  useModalEscape(onClose);

  useEffect(() => {
    return () => {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
      }
    };
  }, []);

  const loadDiff = async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const data = await window.commandCenter.getDiff(missionId);
      setInfo(data);
      if (data?.error) setLoadError(data.error);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Не удалось загрузить Git Diff.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    setCommitMsg(`Command Center: ${missionTitle}`);
    setConfirmDiscard(false);
    setActionStatus(null);
    void loadDiff();
  }, [missionId, missionTitle]);

  const handleMerge = async () => {
    setBusy(true);
    setConfirmDiscard(false);
    setActionStatus(null);
    try {
      const res = await window.commandCenter.mergeWorktree(missionId, commitMsg);
      setActionStatus(res);
      await loadDiff();
    } catch (err) {
      setActionStatus({
        ok: false,
        message: err instanceof Error ? err.message : 'Ошибка слияния worktree.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleCreatePr = async () => {
    setBusy(true);
    setConfirmDiscard(false);
    setActionStatus(null);
    try {
      const res: WorktreePrResult = await window.commandCenter.createPullRequest(
        missionId,
        commitMsg
      );
      setActionStatus({ ok: res.ok, message: res.message, prUrl: res.url });
      await loadDiff();
    } catch (err) {
      setActionStatus({
        ok: false,
        message: err instanceof Error ? err.message : 'Не удалось создать Pull Request.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleDiscard = async () => {
    setBusy(true);
    setActionStatus(null);
    try {
      const res = await window.commandCenter.discardWorktree(missionId);
      setActionStatus(res);
      setConfirmDiscard(false);
      if (res.ok) {
        closeTimerRef.current = window.setTimeout(onClose, 650);
      }
    } catch (err) {
      setActionStatus({
        ok: false,
        message: err instanceof Error ? err.message : 'Не удалось удалить worktree.',
      });
    } finally {
      setBusy(false);
    }
  };

  const problemFiles = actionStatus?.conflictFiles?.length
    ? actionStatus.conflictFiles
    : actionStatus?.dirtyFiles ?? [];

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Изменения: ${missionTitle}`}
      onClick={onClose}
      className="fixed inset-0 z-50 bg-black/30 dark:bg-black/65 backdrop-blur-[2px] flex items-center justify-center p-6"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-5xl h-[84vh] rounded-2xl border border-[#EAEAE6] dark:border-[#343330] bg-white dark:bg-[#1F1E1D] shadow-2xl flex flex-col overflow-hidden"
      >
        <div className="px-5 py-3.5 border-b border-[#EAEAE6] dark:border-[#2E2D2A] flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <GitBranch className="w-4 h-4 text-[#7A7974] shrink-0" />
            <h3 className="text-sm font-semibold text-[#1F1F1E] dark:text-[#ECEBE4] truncate">
              Изменения: {missionTitle}
            </h3>
            {info?.branch && (
              <span className="px-2 py-0.5 rounded-md bg-[#F7F7F5] dark:bg-[#2A2926] font-code text-[11px] text-[#5C5B57] dark:text-[#BDBCB4] shrink-0">
                {info.branch} → {info.baseBranch}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            {info?.worktreePath && (
              <button
                type="button"
                onClick={() => void window.commandCenter.openPath(info.worktreePath)}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[#F7F7F5] hover:bg-[#EFECE6] dark:bg-[#2A2926] dark:hover:bg-[#343330] text-xs text-[#3D3D3A] dark:text-[#D5D4CC] cursor-pointer"
              >
                <FolderOpen className="w-3.5 h-3.5" />
                <span>Открыть папку</span>
              </button>
            )}
            <button
              type="button"
              aria-label="Обновить diff"
              onClick={() => void loadDiff()}
              className="p-1.5 rounded-lg hover:bg-[#F2F1ED] dark:hover:bg-[#2C2B29] text-[#7A7974] cursor-pointer"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
            </button>
            <button
              type="button"
              aria-label="Закрыть"
              onClick={onClose}
              className="p-1.5 rounded-lg hover:bg-[#F2F1ED] dark:hover:bg-[#2C2B29] text-[#7A7974] cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          {loading ? (
            <div className="h-full flex items-center justify-center text-[#7A7974] gap-2 text-sm">
              <Loader2 className="w-4 h-4 animate-spin" />
              <span>Собираю Git Diff…</span>
            </div>
          ) : loadError ? (
            <div className="max-w-md mx-auto text-center space-y-2 py-16">
              <AlertCircle className="w-5 h-5 text-[#B84A39] dark:text-[#E28F72] mx-auto" />
              <div className="text-sm font-medium text-[#1F1F1E] dark:text-[#ECEBE4]">
                Ошибка чтения Git Diff
              </div>
              <div className="text-xs text-[#7A7974] break-words">{loadError}</div>
            </div>
          ) : !info?.isGitRepo ? (
            <div className="text-center text-sm text-[#8A8983] py-16">
              Выбранная папка не является Git-репозиторием.
            </div>
          ) : (
            <>
              <div className="flex flex-wrap gap-1.5">
                {info.changedFiles.length === 0 ? (
                  <span className="text-xs text-[#8A8983]">Нет изменённых файлов.</span>
                ) : (
                  info.changedFiles.map((f) => (
                    <span
                      key={f}
                      className="px-2 py-0.5 rounded-md bg-[#F7F7F5] dark:bg-[#2A2926] border border-[#EAEAE6] dark:border-[#343330] font-code text-[11px] text-[#2B2B29] dark:text-[#DDDCD4]"
                    >
                      {f}
                    </span>
                  ))
                )}
              </div>

              {info.diff && (
                <pre className="rounded-xl border border-[#EAEAE6] dark:border-[#2E2D2A] bg-[#F7F7F5] dark:bg-[#171615] p-4 font-code text-[11.5px] leading-relaxed overflow-x-auto">
                  {info.diff.split(/\r?\n/).map((line, i) => {
                    const color =
                      line.startsWith('+') && !line.startsWith('+++')
                        ? 'text-[#216E39] bg-[#2DA44E]/10 dark:text-[#74C69D] dark:bg-[#2DA44E]/12'
                        : line.startsWith('-') && !line.startsWith('---')
                          ? 'text-[#A4262C] bg-[#CF222E]/10 dark:text-[#E28F72] dark:bg-[#CF222E]/14'
                          : line.startsWith('@@')
                            ? 'text-[#4B79A1] dark:text-[#89A8E0]'
                            : line.startsWith('diff --git')
                              ? 'text-[#1F1F1E] dark:text-[#ECEBE4] font-semibold mt-2'
                              : 'text-[#5C5B57] dark:text-[#9E9D95]';
                    return (
                      <div key={i} className={`px-1 ${color}`}>
                        {line || ' '}
                      </div>
                    );
                  })}
                </pre>
              )}
            </>
          )}
        </div>

        {(info?.canMerge || actionStatus) && (
          <div className="px-5 py-3.5 border-t border-[#EAEAE6] dark:border-[#2E2D2A] bg-[#F7F7F5] dark:bg-[#191817] space-y-2.5">
            {actionStatus && (
              <div
                className={`text-xs px-3 py-2 rounded-lg border space-y-1.5 ${
                  actionStatus.ok
                    ? 'bg-white dark:bg-[#262523] border-[#EAEAE6] dark:border-[#343330] text-[#1F1F1E] dark:text-[#ECEBE4]'
                    : 'bg-[#FDF6F3] dark:bg-[#2F2420] border-[#F2DCD2] dark:border-[#4A322A] text-[#7A3E2A] dark:text-[#E5B8A8]'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    {actionStatus.ok ? (
                      <CheckCircle2 className="w-4 h-4 shrink-0 text-[#3D8B68]" />
                    ) : (
                      <AlertCircle className="w-4 h-4 shrink-0 text-[#B84A39] dark:text-[#E28F72]" />
                    )}
                    <span className="break-words">{actionStatus.message}</span>
                  </div>
                  {actionStatus.prUrl && (
                    <button
                      type="button"
                      onClick={() => void window.commandCenter.openExternalUrl(actionStatus.prUrl!)}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#F2F1ED] hover:bg-[#E6E5DF] dark:bg-[#32312E] text-[11px] font-medium text-[#1F1F1E] dark:text-[#ECEBE4] shrink-0 cursor-pointer"
                    >
                      <ExternalLink className="w-3 h-3" />
                      <span>Открыть PR</span>
                    </button>
                  )}
                </div>

                {problemFiles.length > 0 && (
                  <div className="flex flex-wrap gap-1 pt-0.5 pl-6">
                    {problemFiles.map((f) => (
                      <span
                        key={f}
                        className="px-1.5 py-0.5 rounded bg-white/80 dark:bg-black/25 border border-[#E6CFC4] dark:border-[#5C4035] font-code text-[10.5px]"
                      >
                        {f}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}

            {info?.canMerge && (
              <div className="flex items-center gap-2 flex-wrap">
                <input
                  type="text"
                  value={commitMsg}
                  onChange={(e) => setCommitMsg(e.target.value)}
                  placeholder="Сообщение коммита / заголовок PR…"
                  className="flex-1 min-w-[200px] px-3 py-2 rounded-lg bg-white dark:bg-[#262523] border border-[#E2E1DC] dark:border-[#363532] text-xs text-[#1F1F1E] dark:text-[#ECEBE4] focus:outline-none focus:border-[#C66547]"
                />
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleMerge()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#D97757] hover:bg-[#C66547] text-white text-xs font-medium cursor-pointer disabled:opacity-50"
                >
                  <GitMerge className="w-3.5 h-3.5" />
                  <span>Влить в {info.baseBranch}</span>
                </button>
                {info.canCreatePr && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleCreatePr()}
                    title="Запушить ветку worktree и открыть Pull Request через gh CLI"
                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-[#1F1F1E] hover:bg-[#3A3A37] dark:bg-[#ECEBE4] dark:hover:bg-white text-white dark:text-[#1F1F1E] text-xs font-medium cursor-pointer disabled:opacity-50"
                  >
                    <GitPullRequest className="w-3.5 h-3.5" />
                    <span>Создать PR</span>
                  </button>
                )}
                {confirmDiscard ? (
                  <div className="inline-flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleDiscard()}
                      className="inline-flex items-center gap-1 px-3 py-2 rounded-lg bg-[#B84A39] hover:bg-[#9E3D2E] text-white text-xs font-medium cursor-pointer disabled:opacity-50"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>Точно удалить</span>
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setConfirmDiscard(false)}
                      className="px-2.5 py-2 rounded-lg bg-[#EAE9E4] hover:bg-[#DFDDD5] dark:bg-[#2E2D2A] text-xs text-[#5C5B57] dark:text-[#C5C4BC] cursor-pointer"
                    >
                      Отмена
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setConfirmDiscard(true)}
                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-[#EAE9E4] hover:bg-[#DFDDD5] dark:bg-[#2E2D2A] dark:hover:bg-[#3A3935] text-[#3D3D3A] dark:text-[#D5D4CC] text-xs font-medium cursor-pointer disabled:opacity-50"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>Удалить worktree</span>
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
