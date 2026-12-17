import React, { useState } from 'react';
import { Brain, Download, FileText, X } from 'lucide-react';
import type { ProjectContext } from '../types';
import { useModalEscape } from '../hooks/useModalEscape';

export type ProjectContextTab = 'instructions' | 'memory';

interface ProjectContextModalProps {
  projectPath: string;
  initialTab: ProjectContextTab;
  context?: ProjectContext;
  onClose: () => void;
  onSave: (patch: { instructions: string; memory: string }) => Promise<void>;
  onImportFromRepo: () => Promise<{ ok: boolean; source?: string; content?: string }>;
}

export const ProjectContextModal: React.FC<ProjectContextModalProps> = ({
  projectPath,
  initialTab,
  context,
  onClose,
  onSave,
  onImportFromRepo,
}) => {
  const [tab, setTab] = useState<ProjectContextTab>(initialTab);
  const [instructions, setInstructions] = useState(context?.instructions ?? '');
  const [memory, setMemory] = useState(context?.memory ?? '');
  const [saving, setSaving] = useState(false);
  const [importNote, setImportNote] = useState<string | null>(null);

  useModalEscape(onClose);

  const folderName = projectPath
    ? projectPath.split(/[/\\]/).filter(Boolean).pop() || projectPath
    : 'Проект';

  const handleSave = async () => {
    setSaving(true);
    try {
      await onSave({ instructions, memory });
      onClose();
    } finally {
      setSaving(false);
    }
  };

  const handleImport = async () => {
    setImportNote(null);
    const res = await onImportFromRepo();
    if (res.ok && res.content) {
      setInstructions((prev) =>
        prev.trim() ? `${prev.trim()}\n\n${res.content}` : res.content!
      );
      setTab('instructions');
      setImportNote(`Импортировано из ${res.source}`);
    } else {
      setImportNote('Файлы CLAUDE.md или AGENTS.md не найдены в этой папке.');
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Контекст проекта · ${folderName}`}
      onClick={onClose}
      className="fixed inset-0 z-50 bg-black/30 dark:bg-black/65 backdrop-blur-[2px] flex items-center justify-center p-6"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-2xl max-h-[84vh] rounded-2xl border border-[#EAEAE6] dark:border-[#343330] bg-white dark:bg-[#1F1E1D] shadow-2xl flex flex-col overflow-hidden"
      >
        {/* Header */}
        <div className="px-5 py-3.5 border-b border-[#EAEAE6] dark:border-[#2E2D2A] flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-[#1F1F1E] dark:text-[#ECEBE4] truncate">
              Контекст проекта · {folderName}
            </h3>
            <p className="text-[11.5px] text-[#8A8983] truncate">
              Автоматически передаётся в Claude, Codex и Antigravity
            </p>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 rounded-lg hover:bg-[#F2F1ED] dark:hover:bg-[#2C2B29] text-[#7A7974] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Tabs */}
        <div className="px-5 pt-3 flex items-center justify-between gap-2">
          <div className="flex items-center gap-1 text-[12.5px]">
            <button
              onClick={() => setTab('instructions')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg transition cursor-pointer ${
                tab === 'instructions'
                  ? 'bg-[#F2F1ED] dark:bg-[#2E2D2A] text-[#1F1F1E] dark:text-[#ECEBE4] font-medium'
                  : 'text-[#7A7974] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4]'
              }`}
            >
              <FileText className="w-3.5 h-3.5" />
              <span>Инструкции</span>
              {instructions.trim().length > 0 && (
                <span className="w-1.5 h-1.5 rounded-full bg-[#C66547]" />
              )}
            </button>

            <button
              onClick={() => setTab('memory')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg transition cursor-pointer ${
                tab === 'memory'
                  ? 'bg-[#F2F1ED] dark:bg-[#2E2D2A] text-[#1F1F1E] dark:text-[#ECEBE4] font-medium'
                  : 'text-[#7A7974] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4]'
              }`}
            >
              <Brain className="w-3.5 h-3.5" />
              <span>Память</span>
              {memory.trim().length > 0 && (
                <span className="w-1.5 h-1.5 rounded-full bg-[#3D8B68]" />
              )}
            </button>
          </div>

          {tab === 'instructions' && (
            <button
              onClick={() => void handleImport()}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[#F7F7F5] hover:bg-[#EFECE6] dark:bg-[#2A2926] dark:hover:bg-[#343330] border border-[#EAEAE6] dark:border-[#363532] text-[11.5px] text-[#4B4A46] dark:text-[#D5D4CC] transition cursor-pointer"
            >
              <Download className="w-3 h-3" />
              <span>Из CLAUDE.md / AGENTS.md</span>
            </button>
          )}
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-5 py-3.5 space-y-2.5">
          {importNote && (
            <div className="text-[11.5px] text-[#4B4A46] dark:text-[#BDBCB4] bg-[#F7F7F5] dark:bg-[#262523] border border-[#EAEAE6] dark:border-[#343330] rounded-lg px-3 py-1.5">
              {importNote}
            </div>
          )}

          {tab === 'instructions' ? (
            <>
              <p className="text-[12px] text-[#7A7974] dark:text-[#96958D]">
                Правила кодирования, стек, язык ответов, ограничения. Все три харнесса будут
                следовать этим правилам в каждой миссии по папке{' '}
                <span className="font-code text-[#4B4A46] dark:text-[#D5D4CC]">{folderName}</span>.
              </p>
              <textarea
                value={instructions}
                onChange={(e) => setInstructions(e.target.value)}
                rows={12}
                placeholder={`Например:\n- Отвечай на русском языке, кратко и по делу\n- Не коммить без подтверждения\n- Стек: React 19, TypeScript, Tailwind CSS\n- Всегда запускай тесты перед отчётом`}
                className="w-full rounded-xl border border-[#E2E1DC] dark:border-[#3A3935] bg-[#FAFAFA] dark:bg-[#191817] p-3.5 text-[13px] text-[#1F1F1E] dark:text-[#ECEBE4] placeholder:text-[#9B9A93] leading-relaxed focus:outline-none focus:border-[#C66547] resize-y font-code"
              />
            </>
          ) : (
            <>
              <p className="text-[12px] text-[#7A7974] dark:text-[#96958D]">
                Долгосрочные факты о проекте, архитектурные решения, важные пути и договорённости,
                которые должны помнить все агенты между сессиями.
              </p>
              <textarea
                value={memory}
                onChange={(e) => setMemory(e.target.value)}
                rows={12}
                placeholder={`Например:\n- Прод-база на Neon, локальная — Docker Postgres\n- Авторизация через Better Auth в src/lib/auth.ts\n- Дизайн-система: минималистичный светлый стиль без градиентов`}
                className="w-full rounded-xl border border-[#E2E1DC] dark:border-[#3A3935] bg-[#FAFAFA] dark:bg-[#191817] p-3.5 text-[13px] text-[#1F1F1E] dark:text-[#ECEBE4] placeholder:text-[#9B9A93] leading-relaxed focus:outline-none focus:border-[#C66547] resize-y font-code"
              />
            </>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-[#EAEAE6] dark:border-[#2E2D2A] flex items-center justify-between gap-2 bg-[#FAFAFA] dark:bg-[#191817]">
          <span className="text-[11px] text-[#8A8983] font-code truncate max-w-[360px]">
            {projectPath}
          </span>
          <div className="flex items-center gap-2 shrink-0">
            <button
              onClick={onClose}
              className="px-3 py-1.5 rounded-lg text-xs text-[#5C5B57] dark:text-[#BDBCB4] hover:bg-[#EFECE6] dark:hover:bg-[#2C2B29] transition cursor-pointer"
            >
              Отмена
            </button>
            <button
              onClick={() => void handleSave()}
              disabled={saving}
              className="px-3.5 py-1.5 rounded-lg bg-[#1F1F1E] hover:bg-[#3A3A37] dark:bg-[#ECEBE4] dark:hover:bg-white text-white dark:text-[#1F1F1E] text-xs font-medium transition cursor-pointer disabled:opacity-50"
            >
              {saving ? 'Сохранение…' : 'Сохранить'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
