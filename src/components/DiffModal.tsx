import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  FolderOpen,
  GitBranch,
  GitMerge,
  Loader2,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import type { WorktreeDiffInfo } from '../types';

interface DiffModalProps {
  missionId: string;
  missionTitle: string;
  onClose: () => void;
}

export const DiffModal: React.FC<DiffModalProps> = ({ missionId, missionTitle, onClose }) => {
  const [info, setInfo] = useState<WorktreeDiffInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [commitMsg, setCommitMsg] = useState(`Command Center: ${missionTitle}`);
  const [actionStatus, setActionStatus] = useState<{ ok: boolean; message: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const loadDiff = async () => {
    setLoading(true);
    try {
      const data = await window.commandCenter.getDiff(missionId);
      setInfo(data);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadDiff();
  }, [missionId]);

  const handleMerge = async () => {
    setBusy(true);
    setActionStatus(null);
    try {
      const res = await window.commandCenter.mergeWorktree(missionId, commitMsg);
      setActionStatus(res);
      await loadDiff();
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
      if (res.ok) setTimeout(onClose, 700);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/30 dark:bg-black/65 backdrop-blur-[2px] flex items-center justify-center p-6">
      <div className="w-full max-w-5xl h-[84vh] rounded-2xl border border-[#EAEAE6] dark:border-[#343330] bg-white dark:bg-[#1F1E1D] shadow-2xl flex flex-col overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[#EAEAE6] dark:border-[#2E2D2A] flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <GitBranch className="w-4 h-4 text-[#7A7974] shrink-0" />
            <h3 className="text-sm font-semibold text-[#1F1F1E] dark:text-[#ECEBE4] truncate">
              Изменения: {missionTitle}
            </h3>
            {info?.branch && (
              <span className="px-2 py-0.5 rounded-md bg-[#F7F7F5] dark:bg-[#2A2926] font-code text-[11px] text-[#5C5B57] dark:text-[#BDBCB4]">
                {info.branch} → {info.baseBranch}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            {info?.worktreePath && (
              <button
                onClick={() => void window.commandCenter.openPath(info.worktreePath)}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[#F7F7F5] hover:bg-[#EFECE6] dark:bg-[#2A2926] dark:hover:bg-[#343330] text-xs text-[#3D3D3A] dark:text-[#D5D4CC] cursor-pointer"
              >
                <FolderOpen className="w-3.5 h-3.5" />
                <span>Открыть папку</span>
              </button>
            )}
            <button
              onClick={loadDiff}
              className="p-1.5 rounded-lg hover:bg-[#F2F1ED] dark:hover:bg-[#2C2B29] text-[#7A7974] cursor-pointer"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
            </button>
            <button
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

        {info?.canMerge && (
          <div className="px-5 py-3.5 border-t border-[#EAEAE6] dark:border-[#2E2D2A] bg-[#F7F7F5] dark:bg-[#191817] space-y-2.5">
            {actionStatus && (
              <div className="text-xs px-3 py-2 rounded-lg bg-white dark:bg-[#262523] border border-[#EAEAE6] dark:border-[#343330] flex items-center gap-2 text-[#1F1F1E] dark:text-[#ECEBE4]">
                <CheckCircle2 className="w-4 h-4 shrink-0 text-[#3D8B68]" />
                <span>{actionStatus.message}</span>
              </div>
            )}
            <div className="flex items-center gap-2.5">
              <input
                type="text"
                value={commitMsg}
                onChange={(e) => setCommitMsg(e.target.value)}
                placeholder="Commit message..."
                className="flex-1 px-3 py-2 rounded-lg bg-white dark:bg-[#262523] border border-[#E2E1DC] dark:border-[#363532] text-xs text-[#1F1F1E] dark:text-[#ECEBE4] focus:outline-none focus:border-[#C66547]"
              />
              <button
                disabled={busy}
                onClick={handleMerge}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#D97757] hover:bg-[#C66547] text-white text-xs font-medium cursor-pointer disabled:opacity-50"
              >
                <GitMerge className="w-3.5 h-3.5" />
                <span>Влить в {info.baseBranch}</span>
              </button>
              <button
                disabled={busy}
                onClick={handleDiscard}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-[#EAE9E4] hover:bg-[#DFDDD5] dark:bg-[#2E2D2A] dark:hover:bg-[#3A3935] text-[#3D3D3A] dark:text-[#D5D4CC] text-xs font-medium cursor-pointer disabled:opacity-50"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Удалить worktree</span>
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
