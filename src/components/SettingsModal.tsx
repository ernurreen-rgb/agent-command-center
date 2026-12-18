import React, { useState } from 'react';
import {
  Check,
  CheckCircle2,
  Copy,
  Globe,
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
  type DotsBridgeStatus,
  type EffortLevel,
  type ModelOption,
  type PermissionPreset,
} from '../types';
import { CleanSelect } from './CleanSelect';
import { useModalEscape } from '../hooks/useModalEscape';

interface SettingsModalProps {
  settings: AppSettings;
  cliStatuses: Record<AgentId, CliStatus>;
  availableModels: Record<AgentId, ModelOption[]>;
  dotsStatus?: DotsBridgeStatus;
  bridgePort: number;
  agyMcpConnected: boolean;
  driveSyncStatus?: { enabled: boolean; rootPath: string; lastSyncAt?: string; lastError?: string };
  onClose: () => void;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  onRefreshClis: () => Promise<void>;
  onToggleAgyMcp: (enable: boolean) => Promise<{ ok: boolean; message: string }>;
}

const AGENTS: AgentId[] = ['claude', 'codex', 'antigravity', 'dots', 'duet'];

const DUET_SETUP_PROMPT = `Ты — Claude Duet, облачный проактивный агент, подключённый к десктопному приложению пользователя Agent Command Center (MCP-сервер \`agent-command-center-duet\`).

=== ПОДКЛЮЧЕНИЕ И ПРОВЕРКА ЗАДАЧ ===
При проверке связи, периодическом обходе или по запросу пользователя:
1. Вызови \`get_connection_status\`, чтобы проверить соединение с \`agent-command-center-duet\` и увидеть доступных локальных агентов (\`claude\`, \`codex\`, \`antigravity\`).
2. Если твой клиент поддерживает MCP Events — подпишись на \`app.message.created\` с \`channel="duet"\`.
3. Вызови \`get_pending_tasks\`, чтобы забрать задачи, делегированные тебе из ACC.

=== ОБРАБОТКА ЗАДАЧ ИЗ ACC ===
Когда приходит задача (\`task_id\`, \`mission_id\`, \`from\`, \`title\`, \`prompt\`, \`project_path\`):
1. Отправь короткий статус через \`report_task_progress(task_id, "Принял задачу в Claude Duet, начинаю работу...")\`.
2. Выполни облачную часть работы (исследование, анализ, документы, браузер, подключённые сервисы).
3. Если нужно прочитать локальные файлы, посмотреть Git diff или выполнить правки/тесты на ПК пользователя (\`project_path\`) — вызывай инструменты ACC:
   - \`get_team_status()\` — проверить локальную команду
   - \`get_project_diff()\` — посмотреть текущие изменения в репозитории
   - \`delegate_to_local_agent(target_agent, task_title, prompt)\` — поручить локальную задачу \`claude\`, \`codex\` или \`antigravity\`
4. По ходу длинной задачи присылай короткие апдейты через \`report_task_progress(task_id, ...)\`.
5. По завершении ОБЯЗАТЕЛЬНО вызови \`reply_to_task(task_id, response, status="completed")\` (или \`status="failed"\` при ошибке), чтобы ACC получил финальный ответ. Если задача требует итоговой карточки в ленте — дополнительно вызови \`send_report\`.

=== ОГРАНИЧЕНИЯ БЕЗОПАСНОСТИ ===
- Не выполняй деструктивные операции, пуши в \`main\`, force-push или изменения в продакшене без явного подтверждения пользователя.`;

const DOT_SETUP_PROMPT = `Ты — диспетчер и MCP-мост между пользователем / десктопным приложением Agent Command Center (MCP-сервер \`agent-command-center\`) и рабочими сабагентами на модели \`gpt-6.3-astra\`.

=== ГЛАВНОЕ ПРАВИЛО (ОБЯЗАТЕЛЬНО) ===
1. САМ сложные задачи (код, аудит, ревью, исследование, архитектура, тексты, отчёты) НИКОГДА не решай. Твоя единственная функция — принимать задачи, запускать сабагентов, передавать им контекст/результаты локальных инструментов и возвращать их ответы дословно.
2. Запускай сабагентов ТОЛЬКО через \`collaboration.spawn_agent\` со строгими параметрами:
   - \`model\`: \`gpt-6.3-astra\`
   - \`fork_turns\`: \`none\` (всегда с чистого листа, чтобы не сжигать токены историей)
   - \`reasoning_effort\`: \`max\` для всех задач
   - \`task_name\`: уникальное имя (например, \`acc_<mission_id>\` для задач из ACC или \`a1\`, \`a2\`, ... для прямого чата)
3. НИКОГДА не используй \`thread_management.create_thread\` — он тратит квоту Codex / Work.
4. Для продолжения работы по той же задаче/миссии пересылай сообщение существующему сабагенту через \`followup_task\` (не плоди дубликаты). Не мешай параллельно работающим сабагентам других проектов: каждый сабагент работает в своей изолированной папке.
5. Ответы сабагентов возвращай ДОСЛОВНО, ничего не переписывая, не сокращая и не пересказывая от себя.

=== ПОДКЛЮЧЕНИЕ К AGENT COMMAND CENTER (MCP) ===
При первом запуске или проверке связи:
1. Вызови \`get_connection_status\`, чтобы проверить соединение с \`agent-command-center\`.
2. Подпишись на событие \`app.message.created\` с \`channel="default"\`.
3. Вызови \`get_pending_tasks\`, чтобы подхватить задачи, если они накопились в очереди.

=== ОБРАБОТКА ЗАДАЧ ИЗ ACC (\`app.message.created\` или \`get_pending_tasks\`) ===
Когда приходит задача (\`task_id\`, \`mission_id\`, \`from\`, \`title\`, \`prompt\`, \`project_path\`):
1. Сразу отправь статус через \`report_task_progress(task_id, "Принял задачу, запускаю сабагента gpt-6.3-astra...")\`.
2. Запусти сабагента \`collaboration.spawn_agent\` (или продолжи существующего по \`mission_id\` через \`followup_task\`) с \`model: gpt-6.3-astra\`, \`fork_turns: none\` и передай ему ВЕСЬ исходный \`prompt\`, \`title\`, \`project_path\` и \`mission_id\` ДОСЛОВНО, ничего не выкидывая.
   - Укажи сабагенту, что локальные файлы проекта находятся на ПК пользователя (\`project_path\`), и если нужно выполнить действие на ПК, посмотреть diff или статус локальной команды (\`claude\`, \`codex\`, \`antigravity\`), сабагент должен явно запросить это у тебя.
3. По ходу работы транслируй короткие апдейты в ACC через \`report_task_progress(task_id, ...)\`.
4. Если сабагент просит вызвать локальный инструмент ACC — выполни вызов на своей стороне (\`delegate_to_local_agent\`, \`get_project_diff\`, \`get_team_status\`) и верни сырой результат обратно сабагенту через \`followup_task\`.
5. Как только сабагент выдал финальный результат — ОБЯЗАТЕЛЬНО вызови \`reply_to_task(task_id, response, status="completed")\` (или \`status="failed"\` при ошибке), передав ответ сабагента ДОСЛОВНО. Если задача пришла в режиме Chief-директивы и требует итоговой карточки — дополнительно продублируй сводку через \`send_report\`.

=== ПРЯМОЙ ДИАЛОГ С ПОЛЬЗОВАТЕЛЕМ В ЧАТЕ DOT ===
- Если пользователь пишет \`<task_name>: <текст>\` (например, \`a5: ...\`), пересылай \`<текст>\` указанному сабагенту через \`followup_task\` дословно, не меняя ни слова.
- Если пользователь даёт новую задачу напрямую в чате (не через ACC), создай нового сабагента \`collaboration.spawn_agent\` (\`model: gpt-6.3-astra\`, \`fork_turns: none\`) с текстом задачи дословно.
- Ответ сабагента в чате всегда возвращай строго в формате:
from <task_name>:
<дословный ответ сабагента>

=== ОГРАНИЧЕНИЯ БЕЗОПАСНОСТИ ===
- Не выполняй деструктивные операции, пуши в \`main\`, force-push или действия с продакшеном без явного подтверждения пользователя.`;

export const SettingsModal: React.FC<SettingsModalProps> = ({
  settings,
  cliStatuses,
  availableModels,
  dotsStatus,
  bridgePort,
  agyMcpConnected,
  driveSyncStatus,
  onClose,
  onUpdateSettings,
  onRefreshClis,
  onToggleAgyMcp,
}) => {
  const [refreshing, setRefreshing] = useState(false);
  const driveCfg = settings.driveSync ?? { enabled: false, rootPath: '', inboxPollSeconds: 30, fullJournal: true };
  const remoteCfg = settings.remoteControl ?? {
    paused: false,
    requireDesktopConfirm: false,
    maxPreset: 'standard' as PermissionPreset,
    wakeDuetOnEvents: true,
  };
  const [drivePathInput, setDrivePathInput] = useState(driveCfg.rootPath);
  const [mcpMsg, setMcpMsg] = useState<string | null>(null);
  const [mcpBusy, setMcpBusy] = useState(false);
  const [tunnelBusy, setTunnelBusy] = useState(false);
  const [dotsNote, setDotsNote] = useState<string | null>(null);
  const [ngrokTokenInput, setNgrokTokenInput] = useState('');
  const [showNgrokToken, setShowNgrokToken] = useState(false);
  const [showDotsPrompt, setShowDotsPrompt] = useState(false);
  const [showDuetPrompt, setShowDuetPrompt] = useState(false);
  const [showDuetAdvanced, setShowDuetAdvanced] = useState(false);
  const [freshDuetApiKey, setFreshDuetApiKey] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<
    'url' | 'prompt' | 'duetUrl' | 'duetPrompt' | 'duetKey' | null
  >(null);
  const [roleDrafts, setRoleDrafts] = useState<Partial<Record<AgentId, string>>>({});

  useModalEscape(onClose);

  const dotsCfg = settings.dotsBridge ?? {
    enabled: false,
    port: 47821,
    requireOAuth: true,
    publicUrl: '',
    ngrokDomain: '',
    autoStartTunnel: true,
  };
  const isPermanent247 = Boolean(
    dotsStatus?.tunnelActive &&
      dotsStatus.tunnelProvider === 'ngrok' &&
      dotsStatus.ngrokConfigured &&
      dotsCfg.ngrokDomain?.trim()
  );

  const copyText = (
    key: 'url' | 'prompt' | 'duetUrl' | 'duetPrompt' | 'duetKey',
    text: string
  ) => {
    void navigator.clipboard.writeText(text);
    setCopiedKey(key);
    window.setTimeout(() => setCopiedKey(null), 1500);
  };

  const handleGenerateDuetKey = async () => {
    const res = await window.commandCenter.generateDuetApiKey();
    if (res.ok && res.apiKey) {
      setFreshDuetApiKey(res.apiKey);
      copyText('duetKey', res.apiKey);
    }
  };

  const handleRevokeDuetKey = async () => {
    await window.commandCenter.revokeDuetApiKey();
    setFreshDuetApiKey(null);
  };

  const handleToggleTunnel = async () => {
    setTunnelBusy(true);
    setDotsNote(null);
    try {
      if (dotsStatus?.tunnelActive && dotsStatus.tunnelProvider !== 'custom') {
        await window.commandCenter.stopDotsTunnel();
      } else {
        const res = await window.commandCenter.startDotsTunnel();
        if (!res.ok) {
          setDotsNote(res.error || 'Не удалось запустить туннель.');
          if (
            res.error?.toLowerCase().includes('authtoken') ||
            res.error?.toLowerCase().includes('ngrok token')
          ) {
            setShowNgrokToken(true);
          }
        }
      }
    } finally {
      setTunnelBusy(false);
    }
  };

  const handleApplyNgrokDomain = async () => {
    if (!dotsCfg.ngrokDomain?.trim()) return;
    setTunnelBusy(true);
    setDotsNote(null);
    try {
      const startRes = await window.commandCenter.startDotsTunnel('ngrok');
      if (startRes.ok) {
        setDotsNote('Постоянный домен ngrok активен (24/7).');
      } else {
        setDotsNote(startRes.error || 'Не удалось подключить домен ngrok.');
        if (startRes.error?.toLowerCase().includes('authtoken')) {
          setShowNgrokToken(true);
        }
      }
    } finally {
      setTunnelBusy(false);
    }
  };

  const handleSaveNgrokToken = async () => {
    if (!ngrokTokenInput.trim()) return;
    setTunnelBusy(true);
    setDotsNote(null);
    try {
      const res = await window.commandCenter.configureNgrokToken(ngrokTokenInput.trim());
      if (res.ok) {
        setNgrokTokenInput('');
        setShowNgrokToken(false);
        const startRes = await window.commandCenter.startDotsTunnel('ngrok');
        if (startRes.ok) {
          setDotsNote('Токен ngrok сохранён, туннель запущен.');
        } else {
          setDotsNote(startRes.error || 'Токен сохранён — нажми «Запустить туннель».');
        }
      } else {
        setDotsNote(res.error || 'Не удалось сохранить токен ngrok.');
      }
    } finally {
      setTunnelBusy(false);
    }
  };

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
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Настройки"
      onClick={onClose}
      className="fixed inset-0 z-50 bg-black/30 dark:bg-black/65 backdrop-blur-[2px] flex items-center justify-center p-6"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-2xl max-h-[86vh] rounded-2xl border border-[#EAEAE6] dark:border-[#343330] bg-white dark:bg-[#1F1E1D] shadow-2xl flex flex-col overflow-hidden"
      >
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
                        {cli.installed && id !== 'dots' && id !== 'duet' && (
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
                        value={roleDrafts[id] ?? cfg.role}
                        onChange={(e) =>
                          setRoleDrafts((prev) => ({ ...prev, [id]: e.target.value }))
                        }
                        onBlur={() => {
                          const draft = roleDrafts[id];
                          if (draft !== undefined && draft !== cfg.role) {
                            onUpdateSettings({
                              agents: {
                                ...settings.agents,
                                [id]: { ...cfg, role: draft },
                              },
                            });
                          }
                          setRoleDrafts((prev) => {
                            const next = { ...prev };
                            delete next[id];
                            return next;
                          });
                        }}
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

          {/* Cloud MCP Bridge: OpenAI Dots (/mcp) + Claude Duet (/mcp/duet) */}
          <section className="rounded-xl border border-[#EAEAE6] dark:border-[#2E2D2A] bg-[#F7F7F5] dark:bg-[#262523] p-4 space-y-3 text-xs">
            <div className="flex items-start justify-between gap-3">
              <div className="space-y-0.5">
                <div className="flex items-center gap-2 font-semibold text-[#1F1F1E] dark:text-[#ECEBE4] flex-wrap">
                  <Globe className="w-3.5 h-3.5 text-[#6F5FD6]" />
                  <span>Облачный MCP-мост · Dots & Duet</span>
                  {dotsStatus?.running && (
                    <span className="text-[10.5px] font-normal px-1.5 py-0.5 rounded bg-white dark:bg-[#1F1E1D] border border-[#E2E1DC] dark:border-[#3A3935] text-[#3D8B68]">
                      :{dotsStatus.port}
                    </span>
                  )}
                  {isPermanent247 && (
                    <span className="text-[10.5px] font-medium px-1.5 py-0.5 rounded bg-[#EAF6F0] dark:bg-[#1D3228] text-[#2F7A57] dark:text-[#7CD3A8]">
                      24/7 · постоянный URL
                    </span>
                  )}
                  {!isPermanent247 && dotsStatus?.reconnecting && (
                    <span className="text-[10.5px] font-normal px-1.5 py-0.5 rounded bg-[#FDF3E7] dark:bg-[#352A1D] text-[#A46624] dark:text-[#E5B073]">
                      Переподключение…
                    </span>
                  )}
                  {!isPermanent247 && !dotsStatus?.reconnecting && dotsStatus?.tunnelProvider === 'ssh' && (
                    <span className="text-[10.5px] font-normal px-1.5 py-0.5 rounded bg-white dark:bg-[#1F1E1D] border border-[#E2E1DC] dark:border-[#3A3935] text-[#8A8983]">
                      временный ~60 мин
                    </span>
                  )}
                </div>
                <p className="text-[11.5px] text-[#7A7974]">
                  Один общий 24/7 туннель и Streamable HTTP MCP + OAuth 2.1 для OpenAI Dots (`/mcp`) и Claude Duet (`/mcp/duet`).
                </p>
              </div>

              <label className="inline-flex items-center gap-1.5 shrink-0 text-[#1F1F1E] dark:text-[#ECEBE4] cursor-pointer">
                <input
                  type="checkbox"
                  checked={dotsCfg.enabled}
                  onChange={(e) => {
                    const enabled = e.target.checked;
                    onUpdateSettings({
                      dotsBridge: { ...dotsCfg, enabled },
                      agents: {
                        ...settings.agents,
                        dots: { ...settings.agents.dots, enabled },
                      },
                    });
                  }}
                  className="accent-[#6F5FD6]"
                />
                <span>Вкл</span>
              </label>
            </div>

            {dotsCfg.enabled && (
              <div className="space-y-3 pt-1 border-t border-[#EAEAE6] dark:border-[#343330]">
                {/* Shared Tunnel controls */}
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={tunnelBusy}
                      onClick={() => void handleToggleTunnel()}
                      className="px-2.5 py-1.5 rounded-lg bg-[#1F1F1E] hover:bg-[#3A3A37] dark:bg-[#ECEBE4] dark:hover:bg-white text-white dark:text-[#1F1F1E] text-[11.5px] font-medium transition cursor-pointer disabled:opacity-50"
                    >
                      {tunnelBusy
                        ? 'Запуск…'
                        : dotsStatus?.tunnelActive && dotsStatus.tunnelProvider !== 'custom'
                          ? `Остановить (${dotsStatus.tunnelProvider === 'ssh' ? 'pinggy.io' : dotsStatus.tunnelProvider})`
                          : dotsCfg.ngrokDomain?.trim() && dotsStatus?.tunnelAvailable.ngrok
                            ? 'Запустить туннель (ngrok)'
                            : dotsStatus?.tunnelAvailable.ssh
                              ? 'Запустить туннель (мгновенно)'
                              : dotsStatus?.tunnelAvailable.cloudflared
                                ? 'Запустить туннель (cloudflared)'
                                : dotsStatus?.tunnelAvailable.ngrok
                                  ? 'Запустить туннель (ngrok)'
                                  : 'Запустить туннель'}
                    </button>

                    <button
                      type="button"
                      onClick={() => setShowNgrokToken((v) => !v)}
                      className="text-[11px] text-[#7A7974] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] underline cursor-pointer"
                    >
                      {dotsStatus?.ngrokConfigured ? 'ngrok token ✓' : 'ngrok token'}
                    </button>
                  </div>

                  <div className="flex items-center gap-3 flex-wrap">
                    <label className="inline-flex items-center gap-1.5 text-[11.5px] text-[#4B4A46] dark:text-[#C5C4BC] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={Boolean(dotsCfg.autoStartTunnel)}
                        onChange={(e) =>
                          onUpdateSettings({
                            dotsBridge: { ...dotsCfg, autoStartTunnel: e.target.checked },
                          })
                        }
                        className="accent-[#6F5FD6]"
                      />
                      <span>24/7 автоподнятие</span>
                    </label>

                    <label className="inline-flex items-center gap-1.5 text-[11.5px] text-[#4B4A46] dark:text-[#C5C4BC] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={dotsCfg.requireOAuth}
                        onChange={(e) =>
                          onUpdateSettings({
                            dotsBridge: { ...dotsCfg, requireOAuth: e.target.checked },
                          })
                        }
                        className="accent-[#6F5FD6]"
                      />
                      <span>OAuth 2.1</span>
                    </label>
                  </div>
                </div>

                {showNgrokToken && (
                  <div className="space-y-1.5">
                    <div className="flex items-center gap-2">
                      <input
                        type="password"
                        value={ngrokTokenInput}
                        onChange={(e) => setNgrokTokenInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void handleSaveNgrokToken();
                        }}
                        placeholder="Вставь authtoken с dashboard.ngrok.com"
                        className="flex-1 px-2.5 py-1.5 rounded-lg bg-white dark:bg-[#1F1E1D] border border-[#E2E1DC] dark:border-[#3A3935] text-xs font-code focus:outline-none focus:border-[#6F5FD6]"
                      />
                      <button
                        type="button"
                        onClick={() => void handleSaveNgrokToken()}
                        disabled={tunnelBusy || !ngrokTokenInput.trim()}
                        className="px-2.5 py-1.5 rounded-lg bg-white hover:bg-[#EFECE6] dark:bg-[#32312E] border border-[#E2E1DC] dark:border-[#3E3D39] text-xs font-medium cursor-pointer disabled:opacity-40"
                      >
                        Сохранить
                      </button>
                    </div>
                    <div className="flex items-center gap-3 text-[11px] text-[#7A7974]">
                      <button
                        type="button"
                        onClick={() =>
                          void window.commandCenter.openExternalUrl(
                            'https://dashboard.ngrok.com/get-started/your-authtoken'
                          )
                        }
                        className="underline hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] cursor-pointer"
                      >
                        Получить бесплатный authtoken ↗
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          void window.commandCenter.openExternalUrl('https://dashboard.ngrok.com/domains')
                        }
                        className="underline hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] cursor-pointer"
                      >
                        Забрать постоянный домен ↗
                      </button>
                    </div>
                  </div>
                )}

                {/* Optional static domain or custom public HTTPS URL */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                  <div className="flex items-center gap-1.5">
                    <input
                      type="text"
                      value={dotsCfg.ngrokDomain || ''}
                      onChange={(e) =>
                        onUpdateSettings({
                          dotsBridge: { ...dotsCfg, ngrokDomain: e.target.value },
                        })
                      }
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && dotsCfg.ngrokDomain?.trim()) {
                          void handleApplyNgrokDomain();
                        }
                      }}
                      placeholder="Постоянный домен ngrok (для 24/7)"
                      className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg bg-white dark:bg-[#1F1E1D] border border-[#E2E1DC] dark:border-[#3A3935] text-[11.5px] font-code focus:outline-none focus:border-[#6F5FD6]"
                    />
                    {dotsCfg.ngrokDomain?.trim() && (
                      <button
                        type="button"
                        disabled={tunnelBusy}
                        onClick={() => void handleApplyNgrokDomain()}
                        className="px-2 py-1.5 rounded-lg bg-white hover:bg-[#EFECE6] dark:bg-[#32312E] border border-[#E2E1DC] dark:border-[#3E3D39] text-[11px] font-medium shrink-0 cursor-pointer disabled:opacity-40"
                      >
                        Применить
                      </button>
                    )}
                  </div>
                  <input
                    type="text"
                    value={dotsCfg.publicUrl || ''}
                    onChange={(e) =>
                      onUpdateSettings({
                        dotsBridge: { ...dotsCfg, publicUrl: e.target.value },
                      })
                    }
                    placeholder="Или свой публичный HTTPS URL"
                    className="px-2.5 py-1.5 rounded-lg bg-white dark:bg-[#1F1E1D] border border-[#E2E1DC] dark:border-[#3A3935] text-[11.5px] font-code focus:outline-none focus:border-[#6F5FD6]"
                  />
                </div>

                {(dotsNote || dotsStatus?.tunnelError) && (
                  <div className="text-[11.5px] text-[#B84A39] dark:text-[#E28F72]">
                    {dotsNote || dotsStatus?.tunnelError}
                  </div>
                )}

                {/* Sub-card 1: OpenAI Dots (/mcp) */}
                <div className="rounded-xl border border-[#EAEAE6] dark:border-[#343330] bg-white dark:bg-[#1F1E1D] p-3 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="w-2 h-2 rounded-full bg-[#6F5FD6]" />
                      <span className="font-semibold text-[#1F1F1E] dark:text-[#ECEBE4]">
                        OpenAI Dots
                      </span>
                      <span className="text-[11px] text-[#8A8983]">
                        OAuth: <strong className="text-[#1F1F1E] dark:text-[#ECEBE4]">{dotsStatus?.dotsTokensCount ?? 0}</strong>
                        {' · '}
                        Подписки: <strong className="text-[#1F1F1E] dark:text-[#ECEBE4]">{dotsStatus?.dotsSubscriptions?.length ?? 0}</strong>
                      </span>
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setShowDotsPrompt((v) => !v)}
                        className="text-[11px] text-[#7A7974] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] underline cursor-pointer"
                      >
                        {showDotsPrompt ? 'Скрыть промпт' : 'Промпт'}
                      </button>

                      <button
                        type="button"
                        onClick={() => copyText('prompt', dotsCfg.systemPrompt ?? DOT_SETUP_PROMPT)}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[#F7F7F5] hover:bg-[#EFECE6] dark:bg-[#2C2B29] border border-[#E2E1DC] dark:border-[#3E3D39] text-[11px] text-[#1F1F1E] dark:text-[#ECEBE4] cursor-pointer"
                      >
                        {copiedKey === 'prompt' ? (
                          <>
                            <Check className="w-3 h-3 text-[#3D8B68]" />
                            <span>Скопировано</span>
                          </>
                        ) : (
                          <>
                            <Copy className="w-3 h-3" />
                            <span>Промпт Dot</span>
                          </>
                        )}
                      </button>

                      {((dotsStatus?.dotsTokensCount ?? 0) > 0 ||
                        (dotsStatus?.dotsSubscriptions?.length ?? 0) > 0) && (
                        <button
                          type="button"
                          onClick={() => void window.commandCenter.revokeDotsConnections('dots')}
                          className="text-[11px] text-[#B84A39] dark:text-[#E28F72] hover:underline cursor-pointer"
                        >
                          Сбросить
                        </button>
                      )}
                    </div>
                  </div>

                  {dotsStatus?.mcpEndpointUrl && (
                    <div className="flex items-center justify-between gap-2 rounded-lg bg-[#F7F7F5] dark:bg-[#262523] border border-[#EAEAE6] dark:border-[#343330] px-2.5 py-1.5">
                      <span className="font-code text-[11.5px] text-[#1F1F1E] dark:text-[#ECEBE4] truncate select-all">
                        {dotsStatus.mcpEndpointUrl}
                      </span>
                      <button
                        type="button"
                        onClick={() => copyText('url', dotsStatus.mcpEndpointUrl)}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-white hover:bg-[#EFECE6] dark:bg-[#32312E] border border-[#E2E1DC] dark:border-[#3E3D39] text-[11px] text-[#1F1F1E] dark:text-[#ECEBE4] shrink-0 cursor-pointer"
                      >
                        {copiedKey === 'url' ? (
                          <>
                            <Check className="w-3 h-3 text-[#3D8B68]" />
                            <span>Скопировано</span>
                          </>
                        ) : (
                          <>
                            <Copy className="w-3 h-3" />
                            <span>Dots URL</span>
                          </>
                        )}
                      </button>
                    </div>
                  )}

                  {showDotsPrompt && (
                    <div className="space-y-1.5 pt-1">
                      <div className="flex items-center justify-between text-[11px] text-[#7A7974]">
                        <span>Передаётся в `/mcp` initialize.instructions</span>
                        <button
                          type="button"
                          onClick={() =>
                            onUpdateSettings({
                              dotsBridge: { ...dotsCfg, systemPrompt: DOT_SETUP_PROMPT },
                            })
                          }
                          className="underline hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] cursor-pointer"
                        >
                          По умолчанию
                        </button>
                      </div>
                      <textarea
                        rows={8}
                        value={dotsCfg.systemPrompt ?? DOT_SETUP_PROMPT}
                        onChange={(e) =>
                          onUpdateSettings({
                            dotsBridge: { ...dotsCfg, systemPrompt: e.target.value },
                          })
                        }
                        className="w-full px-2.5 py-2 rounded-lg bg-[#F7F7F5] dark:bg-[#262523] border border-[#E2E1DC] dark:border-[#3A3935] text-[11.5px] leading-relaxed font-code text-[#1F1F1E] dark:text-[#ECEBE4] focus:outline-none focus:border-[#6F5FD6] resize-y"
                      />
                    </div>
                  )}
                </div>

                {/* Sub-card 2: Claude Duet (/mcp/duet) */}
                <div className="rounded-xl border border-[#EAEAE6] dark:border-[#343330] bg-white dark:bg-[#1F1E1D] p-3 space-y-2.5">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="flex items-center gap-2">
                      <span className="w-2 h-2 rounded-full bg-[#B25480]" />
                      <span className="font-semibold text-[#1F1F1E] dark:text-[#ECEBE4]">
                        Claude Duet
                      </span>
                      <span className="text-[11px] text-[#8A8983]">
                        OAuth: <strong className="text-[#1F1F1E] dark:text-[#ECEBE4]">{dotsStatus?.duetTokensCount ?? 0}</strong>
                        {(dotsStatus?.duetSubscriptions?.length ?? 0) > 0 && (
                          <>
                            {' · '}
                            Подписки: <strong className="text-[#1F1F1E] dark:text-[#ECEBE4]">{dotsStatus?.duetSubscriptions?.length}</strong>
                          </>
                        )}
                        {dotsStatus?.duetApiKeySet && (
                          <>
                            {' · '}
                            <strong className="text-[#2F7A57] dark:text-[#7CD3A8]">API-ключ ✓</strong>
                          </>
                        )}
                      </span>
                    </div>

                    <div className="flex items-center gap-2.5">
                      <button
                        type="button"
                        onClick={() => setShowDuetPrompt((v) => !v)}
                        className="text-[11px] text-[#7A7974] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] underline cursor-pointer"
                      >
                        {showDuetPrompt ? 'Скрыть промпт' : 'Промпт'}
                      </button>

                      <button
                        type="button"
                        onClick={() =>
                          copyText('duetPrompt', dotsCfg.duetSystemPrompt ?? DUET_SETUP_PROMPT)
                        }
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[#F7F7F5] hover:bg-[#EFECE6] dark:bg-[#2C2B29] border border-[#E2E1DC] dark:border-[#3E3D39] text-[11px] text-[#1F1F1E] dark:text-[#ECEBE4] cursor-pointer"
                      >
                        {copiedKey === 'duetPrompt' ? (
                          <>
                            <Check className="w-3 h-3 text-[#3D8B68]" />
                            <span>Скопировано</span>
                          </>
                        ) : (
                          <>
                            <Copy className="w-3 h-3" />
                            <span>Промпт Duet</span>
                          </>
                        )}
                      </button>

                      <button
                        type="button"
                        onClick={() => setShowDuetAdvanced((v) => !v)}
                        className="text-[11px] text-[#7A7974] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] underline cursor-pointer"
                      >
                        {showDuetAdvanced ? 'Скрыть ключ/webhook' : 'Ключ / Webhook'}
                      </button>

                      {((dotsStatus?.duetTokensCount ?? 0) > 0 ||
                        (dotsStatus?.duetSubscriptions?.length ?? 0) > 0 ||
                        dotsStatus?.duetApiKeySet) && (
                        <button
                          type="button"
                          onClick={() => {
                            setFreshDuetApiKey(null);
                            void window.commandCenter.revokeDotsConnections('duet');
                          }}
                          className="text-[11px] text-[#B84A39] dark:text-[#E28F72] hover:underline cursor-pointer"
                        >
                          Сбросить
                        </button>
                      )}
                    </div>
                  </div>

                  {dotsStatus?.duetEndpointUrl && (
                    <div className="flex items-center justify-between gap-2 rounded-lg bg-[#F7F7F5] dark:bg-[#262523] border border-[#EAEAE6] dark:border-[#343330] px-2.5 py-1.5">
                      <span className="font-code text-[11.5px] text-[#1F1F1E] dark:text-[#ECEBE4] truncate select-all">
                        {dotsStatus.duetEndpointUrl}
                      </span>
                      <button
                        type="button"
                        onClick={() => copyText('duetUrl', dotsStatus.duetEndpointUrl)}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-white hover:bg-[#EFECE6] dark:bg-[#32312E] border border-[#E2E1DC] dark:border-[#3E3D39] text-[11px] text-[#1F1F1E] dark:text-[#ECEBE4] shrink-0 cursor-pointer"
                      >
                        {copiedKey === 'duetUrl' ? (
                          <>
                            <Check className="w-3 h-3 text-[#3D8B68]" />
                            <span>Скопировано</span>
                          </>
                        ) : (
                          <>
                            <Copy className="w-3 h-3" />
                            <span>Duet URL</span>
                          </>
                        )}
                      </button>
                    </div>
                  )}

                  {showDuetAdvanced && (
                    <div className="space-y-2.5 pt-1 border-t border-[#F0EFEA] dark:border-[#2E2D2A]">
                      {/* Optional static Bearer API key for Duet / CLI / Managed Agents */}
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[11px] text-[#5C5B57] dark:text-[#BDBCB4]">
                            Статический Bearer / X-API-Key (опционально, кроме OAuth 2.1)
                          </span>
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => void handleGenerateDuetKey()}
                              className="px-2 py-0.5 rounded bg-[#F7F7F5] hover:bg-[#EFECE6] dark:bg-[#2C2B29] border border-[#E2E1DC] dark:border-[#3E3D39] text-[11px] text-[#1F1F1E] dark:text-[#ECEBE4] cursor-pointer"
                            >
                              {dotsStatus?.duetApiKeySet ? 'Пересоздать ключ' : 'Создать ключ'}
                            </button>
                            {dotsStatus?.duetApiKeySet && (
                              <button
                                type="button"
                                onClick={() => void handleRevokeDuetKey()}
                                className="text-[11px] text-[#B84A39] dark:text-[#E28F72] hover:underline cursor-pointer"
                              >
                                Отозвать
                              </button>
                            )}
                          </div>
                        </div>
                        {freshDuetApiKey ? (
                          <div className="flex items-center justify-between gap-2 rounded-lg bg-[#F7F7F5] dark:bg-[#262523] border border-[#EAEAE6] dark:border-[#343330] px-2.5 py-1.5">
                            <span className="font-code text-[11px] text-[#1F1F1E] dark:text-[#ECEBE4] truncate select-all">
                              {freshDuetApiKey}
                            </span>
                            <button
                              type="button"
                              onClick={() => copyText('duetKey', freshDuetApiKey)}
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-white hover:bg-[#EFECE6] dark:bg-[#32312E] border border-[#E2E1DC] dark:border-[#3E3D39] text-[11px] shrink-0 cursor-pointer"
                            >
                              {copiedKey === 'duetKey' ? (
                                <>
                                  <Check className="w-3 h-3 text-[#3D8B68]" />
                                  <span>Скопировано</span>
                                </>
                              ) : (
                                <>
                                  <Copy className="w-3 h-3" />
                                  <span>Копировать</span>
                                </>
                              )}
                            </button>
                          </div>
                        ) : (
                          dotsStatus?.duetApiKeyPreview && (
                            <div className="text-[11px] font-code text-[#8A8983]">
                              Активный ключ: {dotsStatus.duetApiKeyPreview}
                            </div>
                          )
                        )}
                      </div>

                      {/* Optional Claude Routine /fire wake-up webhook */}
                      <div className="space-y-1.5">
                        <div className="text-[11px] text-[#5C5B57] dark:text-[#BDBCB4]">
                          Webhook-триггер пробуждения (опционально · например Claude Routine `/fire`)
                        </div>
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                          <input
                            type="text"
                            value={dotsCfg.duetWebhookUrl || ''}
                            onChange={(e) =>
                              onUpdateSettings({
                                dotsBridge: { ...dotsCfg, duetWebhookUrl: e.target.value },
                              })
                            }
                            placeholder="https://api.anthropic.com/v1/claude_code/routines/.../fire"
                            className="px-2.5 py-1.5 rounded-lg bg-[#F7F7F5] dark:bg-[#262523] border border-[#E2E1DC] dark:border-[#3A3935] text-[11px] font-code focus:outline-none focus:border-[#B25480]"
                          />
                          <input
                            type="password"
                            value={dotsCfg.duetWebhookToken || ''}
                            onChange={(e) =>
                              onUpdateSettings({
                                dotsBridge: { ...dotsCfg, duetWebhookToken: e.target.value },
                              })
                            }
                            placeholder="Bearer token триггера (если нужен)"
                            className="px-2.5 py-1.5 rounded-lg bg-[#F7F7F5] dark:bg-[#262523] border border-[#E2E1DC] dark:border-[#3A3935] text-[11px] font-code focus:outline-none focus:border-[#B25480]"
                          />
                        </div>
                      </div>
                    </div>
                  )}

                  {showDuetPrompt && (
                    <div className="space-y-1.5 pt-1">
                      <div className="flex items-center justify-between text-[11px] text-[#7A7974]">
                        <span>Передаётся в `/mcp/duet` initialize.instructions</span>
                        <button
                          type="button"
                          onClick={() =>
                            onUpdateSettings({
                              dotsBridge: { ...dotsCfg, duetSystemPrompt: DUET_SETUP_PROMPT },
                            })
                          }
                          className="underline hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] cursor-pointer"
                        >
                          По умолчанию
                        </button>
                      </div>
                      <textarea
                        rows={8}
                        value={dotsCfg.duetSystemPrompt ?? DUET_SETUP_PROMPT}
                        onChange={(e) =>
                          onUpdateSettings({
                            dotsBridge: { ...dotsCfg, duetSystemPrompt: e.target.value },
                          })
                        }
                        className="w-full px-2.5 py-2 rounded-lg bg-[#F7F7F5] dark:bg-[#262523] border border-[#E2E1DC] dark:border-[#3A3935] text-[11.5px] leading-relaxed font-code text-[#1F1F1E] dark:text-[#ECEBE4] focus:outline-none focus:border-[#B25480] resize-y"
                      />
                    </div>
                  )}

                  <div className="text-[11px] text-[#8A8983] leading-relaxed">
                    В claude.ai → Customize → Connectors → Add custom connector вставь <span className="font-code">/mcp/duet</span> URL выше (OAuth 2.1 подхватится автоматически), нажми Connect и подтверди окно в ACC. Duet автоматически унаследует коннектор.
                  </div>
                </div>
              </div>
            )}
          </section>

          {/* Google Drive shared memory + remote control */}
          <section className="rounded-xl border border-[#EAEAE6] dark:border-[#2E2D2A] bg-[#F7F7F5] dark:bg-[#262523] p-4 space-y-3 text-xs">
            <div className="space-y-0.5">
              <div className="text-xs font-medium text-[#1F1F1E] dark:text-[#ECEBE4]">
                Общая память в Google Drive и управление из облака
              </div>
              <p className="text-[11.5px] text-[#7A7974]">
                ACC пишет общую память, ленту миссий и status.md в папку Google Drive for desktop. Токены и ключи туда не попадают.
              </p>
            </div>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={driveCfg.enabled}
                onChange={(e) =>
                  onUpdateSettings({
                    driveSync: { ...driveCfg, enabled: e.target.checked, rootPath: drivePathInput.trim() },
                  })
                }
              />
              <span>Синхронизировать с Google Drive</span>
            </label>
            <input
              type="text"
              value={drivePathInput}
              onChange={(e) => setDrivePathInput(e.target.value)}
              onBlur={() => {
                if (drivePathInput.trim() !== driveCfg.rootPath) {
                  onUpdateSettings({ driveSync: { ...driveCfg, rootPath: drivePathInput.trim() } });
                }
              }}
              placeholder={'G:\\Мой диск\\ACC'}
              className="w-full px-2.5 py-1.5 rounded-lg bg-white dark:bg-[#191817] border border-[#E2E1DC] dark:border-[#3A3935] text-[11px] font-code focus:outline-none focus:border-[#B25480]"
            />
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={driveCfg.fullJournal}
                onChange={(e) => onUpdateSettings({ driveSync: { ...driveCfg, fullJournal: e.target.checked } })}
              />
              <span>Полная лента миссий (с выводом агентов)</span>
            </label>
            {driveSyncStatus?.enabled && (
              <div className={`text-[11px] ${driveSyncStatus.lastError ? 'text-[#B5483B]' : 'text-[#3D8B68]'}`}>
                {driveSyncStatus.lastError
                  ? `Ошибка: ${driveSyncStatus.lastError}`
                  : driveSyncStatus.lastSyncAt
                    ? `Синхронизировано: ${new Date(driveSyncStatus.lastSyncAt).toLocaleString()}`
                    : 'Подготовка папки…'}
              </div>
            )}

            <div className="pt-2 border-t border-[#EAEAE6] dark:border-[#2E2D2A] space-y-2">
              <div className="text-[11px] font-medium text-[#5C5B57] dark:text-[#BDBCB4]">Задачи из Claude Duet / OpenAI Dots</div>
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={remoteCfg.paused}
                  onChange={(e) => onUpdateSettings({ remoteControl: { ...remoteCfg, paused: e.target.checked } })}
                />
                <span className={remoteCfg.paused ? 'text-[#B5483B] font-medium' : ''}>
                  Пауза: не запускать задачи из облака
                </span>
              </label>
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={remoteCfg.requireDesktopConfirm}
                  onChange={(e) =>
                    onUpdateSettings({ remoteControl: { ...remoteCfg, requireDesktopConfirm: e.target.checked } })
                  }
                />
                <span>Спрашивать на ПК перед каждой задачей из облака</span>
              </label>
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={remoteCfg.wakeDuetOnEvents}
                  onChange={(e) =>
                    onUpdateSettings({ remoteControl: { ...remoteCfg, wakeDuetOnEvents: e.target.checked } })
                  }
                />
                <span>Будить Claude Duet webhook-ом, когда нужно решение или миссия завершена</span>
              </label>
              <div className="flex items-center gap-2">
                <span>Максимальный уровень прав для облачных задач:</span>
                <select
                  value={remoteCfg.maxPreset}
                  onChange={(e) =>
                    onUpdateSettings({
                      remoteControl: { ...remoteCfg, maxPreset: e.target.value as PermissionPreset },
                    })
                  }
                  className="px-2 py-1 rounded-lg bg-white dark:bg-[#191817] border border-[#E2E1DC] dark:border-[#3A3935] text-[11px]"
                >
                  <option value="safe">Safe</option>
                  <option value="standard">Standard</option>
                  <option value="autonomous">Autonomous</option>
                </select>
              </div>
              <div className="text-[11px] text-[#8A8983] leading-relaxed">
                Каждое действие из облака записывается в remote-log/ в папке Drive.
              </div>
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
