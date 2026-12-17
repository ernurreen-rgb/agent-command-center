import React, { useState } from 'react';
import {
  CheckCircle2,
  Minus,
  Moon,
  Plus,
  RefreshCw,
  Sun,
  X,
  XCircle,
} from 'lucide-react';
import {
  AGENT_META,
  EFFORT_OPTIONS,
  type AgentId,
  type AppSettings,
  type CliStatus,
  type EffortLevel,
  type ModelOption,
  type PermissionPreset,
} from '../types';
import { CleanSelect } from './CleanSelect';

interface SettingsModalProps {
  settings: AppSettings;
  cliStatuses: Record<AgentId, CliStatus>;
  availableModels: Record<AgentId, ModelOption[]>;
  bridgePort: number;
  agyMcpConnected: boolean;
  onClose: () => void;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  onRefreshClis: () => Promise<void>;
  onToggleAgyMcp: (enable: boolean) => Promise<{ ok: boolean; message: string }>;
}

const AGENTS: AgentId[] = ['claude', 'codex', 'antigravity'];

export const SettingsModal: React.FC<SettingsModalProps> = ({
  settings,
  cliStatuses,
  availableModels,
  bridgePort,
  agyMcpConnected,
  onClose,
  onUpdateSettings,
  onRefreshClis,
  onToggleAgyMcp,
}) => {
  const [refreshing, setRefreshing] = useState(false);
  const [mcpMsg, setMcpMsg] = useState<string | null>(null);
  const [mcpBusy, setMcpBusy] = useState(false);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await onRefreshClis();
    } finally {
      setRefreshing(false);
    }
  };

  const handleToggleMcp = async () => {
    setMcpBusy(true);
    setMcpMsg(null);
    try {
      const res = await onToggleAgyMcp(!agyMcpConnected);
      setMcpMsg(res.message);
    } finally {
      setMcpBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/30 dark:bg-black/65 backdrop-blur-[2px] flex items-center justify-center p-6">
      <div className="w-full max-w-2xl max-h-[86vh] rounded-2xl border border-[#EAEAE6] dark:border-[#343330] bg-white dark:bg-[#1F1E1D] shadow-2xl flex flex-col overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[#EAEAE6] dark:border-[#2E2D2A] flex items-center justify-between">
          <div>
            <h3 className="text-sm font-semibold text-[#1F1F1E] dark:text-[#ECEBE4]">Настройки</h3>
            <p className="text-[11px] text-[#8A8983]">
              Локальный мост · <span className="font-code">127.0.0.1:{bridgePort}</span>
            </p>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 rounded-lg hover:bg-[#F2F1ED] dark:hover:bg-[#2C2B29] text-[#7A7974] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-6">
          {/* Theme */}
          <section className="space-y-2">
            <h4 className="text-xs font-medium text-[#8A8983]">Оформление</h4>
            <div className="grid grid-cols-2 gap-2">
              <button
                onClick={() => onUpdateSettings({ theme: 'light' })}
                className={`p-3 rounded-xl border flex items-center gap-2.5 text-left transition cursor-pointer ${
                  settings.theme === 'light'
                    ? 'bg-[#F7F7F5] border-[#1F1F1E] text-[#1F1F1E] dark:bg-[#2C2B29] dark:border-[#ECEBE4] dark:text-[#ECEBE4]'
                    : 'bg-white dark:bg-[#191817] border-[#EAEAE6] dark:border-[#2E2D2A] text-[#7A7974]'
                }`}
              >
                <Sun className="w-4 h-4" />
                <span className="text-xs font-medium">Светлая тема</span>
              </button>
              <button
                onClick={() => onUpdateSettings({ theme: 'dark' })}
                className={`p-3 rounded-xl border flex items-center gap-2.5 text-left transition cursor-pointer ${
                  settings.theme === 'dark'
                    ? 'bg-[#F7F7F5] border-[#1F1F1E] text-[#1F1F1E] dark:bg-[#2C2B29] dark:border-[#ECEBE4] dark:text-[#ECEBE4]'
                    : 'bg-white dark:bg-[#191817] border-[#EAEAE6] dark:border-[#2E2D2A] text-[#7A7974]'
                }`}
              >
                <Moon className="w-4 h-4" />
                <span className="text-xs font-medium">Тёмная тема</span>
              </button>
            </div>

            {/* UI Scale / Zoom control */}
            <div className="rounded-xl border border-[#EAEAE6] dark:border-[#2E2D2A] bg-[#F7F7F5] dark:bg-[#262523] px-3.5 py-2.5 flex items-center justify-between gap-3 flex-wrap">
              <div>
                <div className="text-xs font-medium text-[#1F1F1E] dark:text-[#ECEBE4]">
                  Масштаб интерфейса
                </div>
                <div className="text-[11px] text-[#8A8983]">
                  Ctrl + / Ctrl − / Ctrl 0 · или Ctrl + колесо мыши
                </div>
              </div>
              <div className="flex items-center gap-1.5">
                {[80, 90, 100, 110, 125].map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => onUpdateSettings({ uiZoom: preset })}
                    className={`px-2 py-1 rounded-md font-code text-[11px] transition cursor-pointer ${
                      (settings.uiZoom ?? 100) === preset
                        ? 'bg-[#1F1F1E] text-white dark:bg-[#ECEBE4] dark:text-[#1F1F1E] font-medium'
                        : 'bg-white dark:bg-[#1F1E1D] border border-[#E2E1DC] dark:border-[#3A3935] text-[#5C5B57] dark:text-[#BDBCB4] hover:text-[#1F1F1E]'
                    }`}
                  >
                    {preset}%
                  </button>
                ))}
                <div className="flex items-center gap-0.5 ml-1">
                  <button
                    type="button"
                    onClick={() =>
                      onUpdateSettings({ uiZoom: Math.max(70, (settings.uiZoom ?? 100) - 10) })
                    }
                    disabled={(settings.uiZoom ?? 100) <= 70}
                    className="w-6 h-6 rounded-md bg-white dark:bg-[#1F1E1D] border border-[#E2E1DC] dark:border-[#3A3935] flex items-center justify-center text-[#1F1F1E] dark:text-[#ECEBE4] cursor-pointer disabled:opacity-35"
                  >
                    <Minus className="w-3 h-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      onUpdateSettings({ uiZoom: Math.min(150, (settings.uiZoom ?? 100) + 10) })
                    }
                    disabled={(settings.uiZoom ?? 100) >= 150}
                    className="w-6 h-6 rounded-md bg-white dark:bg-[#1F1E1D] border border-[#E2E1DC] dark:border-[#3A3935] flex items-center justify-center text-[#1F1F1E] dark:text-[#ECEBE4] cursor-pointer disabled:opacity-35"
                  >
                    <Plus className="w-3 h-3" />
                  </button>
                </div>
              </div>
            </div>
          </section>

          {/* CLIs & Models */}
          <section className="space-y-2.5">
            <div className="flex items-center justify-between">
              <h4 className="text-xs font-medium text-[#8A8983]">Харнессы и модели</h4>
              <button
                onClick={handleRefresh}
                className="inline-flex items-center gap-1.5 text-xs text-[#7A7974] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
                <span>Пересканировать</span>
              </button>
            </div>

            <div className="divide-y divide-[#EAEAE6] dark:divide-[#2E2D2A] border border-[#EAEAE6] dark:border-[#2E2D2A] rounded-xl">
              {AGENTS.map((id) => {
                const cli = cliStatuses[id];
                const meta = AGENT_META[id];
                const cfg = settings.agents[id];
                return (
                  <div
                    key={id}
                    className="p-3.5 bg-white dark:bg-[#1F1E1D] first:rounded-t-xl last:rounded-b-xl space-y-2.5"
                  >
                    <div className="flex items-center justify-between gap-3">
                      <div className="flex items-center gap-2 min-w-0">
                        {cli.installed ? (
                          <CheckCircle2 className="w-4 h-4 text-[#3D8B68] shrink-0" />
                        ) : (
                          <XCircle className="w-4 h-4 text-[#B84A39] shrink-0" />
                        )}
                        <span className="text-xs font-semibold text-[#1F1F1E] dark:text-[#ECEBE4]">
                          {cli.name}
                        </span>
                        {cli.version && (
                          <span className="text-[11px] font-code text-[#8A8983]">
                            {cli.version}
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-3">
                        {cli.installed && (
                          <button
                            onClick={() => void window.commandCenter.openCliLogin(id)}
                            className="text-xs text-[#C66547] dark:text-[#E28F72] hover:underline cursor-pointer"
                          >
                            Войти
                          </button>
                        )}
                        <label className="inline-flex items-center gap-1.5 text-xs text-[#4B4A46] dark:text-[#C5C4BC] cursor-pointer">
                          <input
                            type="checkbox"
                            checked={cfg.enabled}
                            onChange={(e) =>
                              onUpdateSettings({
                                agents: {
                                  ...settings.agents,
                                  [id]: { ...cfg, enabled: e.target.checked },
                                },
                              })
                            }
                            className="accent-[#D97757]"
                          />
                          <span>В команде</span>
                        </label>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-4 gap-2">
                      <input
                        type="text"
                        value={cfg.role}
                        onChange={(e) =>
                          onUpdateSettings({
                            agents: {
                              ...settings.agents,
                              [id]: { ...cfg, role: e.target.value },
                            },
                          })
                        }
                        placeholder="Роль в команде"
                        className="md:col-span-2 px-2.5 py-1.5 rounded-lg bg-[#F7F7F5] dark:bg-[#282725] border border-[#EAEAE6] dark:border-[#343330] text-xs text-[#1F1F1E] dark:text-[#ECEBE4] focus:outline-none focus:border-[#C66547]"
                      />
                      <CleanSelect
                        value={cfg.model || ''}
                        options={[
                          { value: '', label: `По умолчанию (${meta.label})` },
                          ...(availableModels[id] ?? []).map((opt) => ({
                            value: opt.id,
                            label: opt.label,
                          })),
                          ...(cfg.model &&
                          !(availableModels[id] ?? []).some((opt) => opt.id === cfg.model)
                            ? [{ value: cfg.model, label: cfg.model }]
                            : []),
                        ]}
                        onChange={(val) =>
                          onUpdateSettings({
                            agents: {
                              ...settings.agents,
                              [id]: { ...cfg, model: val },
                            },
                          })
                        }
                        direction="down"
                        align="left"
                        menuWidthClass="min-w-[210px]"
                        triggerClassName="w-full justify-between px-2.5 py-1.5 rounded-lg bg-[#F7F7F5] dark:bg-[#282725] border border-[#EAEAE6] dark:border-[#343330] text-xs text-[#1F1F1E] dark:text-[#ECEBE4]"
                      />
                      <CleanSelect
                        value={cfg.effort || ''}
                        options={EFFORT_OPTIONS.filter((opt) => {
                          if (opt.id === '') return true;
                          if (id === 'codex' && opt.id === 'max') return false;
                          const mObj = (availableModels[id] ?? []).find((m) => m.id === cfg.model);
                          if (id === 'antigravity' && mObj?.effortSlugs) {
                            return Boolean(mObj.effortSlugs[opt.id]);
                          }
                          return true;
                        }).map((opt) => ({
                          value: opt.id,
                          label: opt.id === '' ? 'Effort: авто' : opt.label,
                        }))}
                        onChange={(val) =>
                          onUpdateSettings({
                            agents: {
                              ...settings.agents,
                              [id]: { ...cfg, effort: val as EffortLevel },
                            },
                          })
                        }
                        direction="down"
                        align="right"
                        menuWidthClass="min-w-[155px]"
                        triggerClassName="w-full justify-between px-2.5 py-1.5 rounded-lg bg-[#F7F7F5] dark:bg-[#282725] border border-[#EAEAE6] dark:border-[#343330] text-xs text-[#1F1F1E] dark:text-[#ECEBE4]"
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </section>

          {/* Antigravity MCP */}
          <section className="rounded-xl border border-[#EAEAE6] dark:border-[#2E2D2A] bg-[#F7F7F5] dark:bg-[#262523] p-3.5 flex items-center justify-between gap-4">
            <div className="space-y-0.5">
              <div className="text-xs font-medium text-[#1F1F1E] dark:text-[#ECEBE4]">
                Нативный MCP для Antigravity (`agy`)
              </div>
              <p className="text-[11.5px] text-[#7A7974]">
                Опционально — по умолчанию работает через встроенный CLI-мост.
              </p>
              {mcpMsg && <div className="text-[11px] text-[#3D8B68]">{mcpMsg}</div>}
            </div>
            <button
              disabled={mcpBusy || !cliStatuses.antigravity.installed}
              onClick={handleToggleMcp}
              className="px-3 py-1.5 rounded-lg bg-white hover:bg-[#EFECE6] dark:bg-[#32312E] border border-[#E2E1DC] dark:border-[#3E3D39] text-xs font-medium text-[#1F1F1E] dark:text-[#ECEBE4] shrink-0 cursor-pointer disabled:opacity-50"
            >
              {agyMcpConnected ? 'Отключить' : 'Подключить'}
            </button>
          </section>

          {/* Permissions */}
          <section className="space-y-2">
            <h4 className="text-xs font-medium text-[#8A8983]">Уровень прав агентов</h4>
            <div className="grid grid-cols-3 gap-2">
              {(
                [
                  { id: 'safe', title: 'Safe', desc: 'Только чтение и план' },
                  { id: 'standard', title: 'Standard', desc: 'Правки и команды в папке' },
                  { id: 'autonomous', title: 'Autonomous', desc: 'Полный bypass (для worktree)' },
                ] as Array<{ id: PermissionPreset; title: string; desc: string }>
              ).map((preset) => (
                <button
                  key={preset.id}
                  onClick={() => onUpdateSettings({ permissionPreset: preset.id })}
                  className={`p-3 rounded-xl border text-left transition cursor-pointer ${
                    settings.permissionPreset === preset.id
                      ? 'bg-[#F7F7F5] border-[#1F1F1E] text-[#1F1F1E] dark:bg-[#2C2B29] dark:border-[#ECEBE4] dark:text-[#ECEBE4]'
                      : 'bg-white dark:bg-[#191817] border-[#EAEAE6] dark:border-[#2E2D2A] text-[#7A7974]'
                  }`}
                >
                  <div className="text-xs font-semibold">{preset.title}</div>
                  <div className="text-[11px] text-[#8A8983] mt-0.5">{preset.desc}</div>
                </button>
              ))}
            </div>
          </section>

          {/* Quota Guard & Auto-Fallback */}
          <section className="space-y-2.5">
            <h4 className="text-xs font-medium text-[#8A8983]">Квоты и авто-фолбэк</h4>
            <div className="rounded-xl border border-[#EAEAE6] dark:border-[#2E2D2A] bg-[#F7F7F5] dark:bg-[#262523] p-3.5 space-y-3 text-xs">
              <label className="inline-flex items-center gap-2 text-[#1F1F1E] dark:text-[#ECEBE4] cursor-pointer">
                <input
                  type="checkbox"
                  checked={settings.autoQuotaFallback !== false}
                  onChange={(e) => onUpdateSettings({ autoQuotaFallback: e.target.checked })}
                  className="accent-[#D97757]"
                />
                <span>Автоматически переключать делегирование на свободную модель при лимите ≥ 95%</span>
              </label>

              <div className="flex items-center justify-between gap-2 text-[#5C5B57] dark:text-[#BDBCB4]">
                <span>Предупреждать в окне ввода при расходе лимита от:</span>
                <div className="flex items-center gap-1">
                  {[85, 90, 95].map((pct) => (
                    <button
                      key={pct}
                      type="button"
                      onClick={() => onUpdateSettings({ quotaWarningThreshold: pct })}
                      className={`px-2 py-0.5 rounded-md font-code text-[11.5px] transition cursor-pointer ${
                        (settings.quotaWarningThreshold ?? 90) === pct
                          ? 'bg-[#1F1F1E] text-white dark:bg-[#ECEBE4] dark:text-[#1F1F1E] font-medium'
                          : 'bg-white dark:bg-[#1F1E1D] border border-[#E2E1DC] dark:border-[#3A3935] text-[#5C5B57] dark:text-[#BDBCB4] hover:text-[#1F1F1E]'
                      }`}
                    >
                      {pct}%
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </section>

          {/* System toggles */}
          <section className="space-y-2">
            <h4 className="text-xs font-medium text-[#8A8983]">Система</h4>
            <div className="flex flex-col gap-2 text-xs text-[#3D3D3A] dark:text-[#D5D4CC]">
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={settings.notificationsEnabled}
                  onChange={(e) => onUpdateSettings({ notificationsEnabled: e.target.checked })}
                  className="accent-[#D97757]"
                />
                <span>Уведомления Windows об отчётах и аппрувах</span>
              </label>

              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={settings.minimizeToTray}
                  onChange={(e) => onUpdateSettings({ minimizeToTray: e.target.checked })}
                  className="accent-[#D97757]"
                />
                <span>Сворачивать в системный трей при закрытии окна</span>
              </label>

              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={Boolean(settings.launchAtLogin)}
                  onChange={(e) => onUpdateSettings({ launchAtLogin: e.target.checked })}
                  className="accent-[#D97757]"
                />
                <span>Запускать автоматически при входе в Windows</span>
              </label>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
};
