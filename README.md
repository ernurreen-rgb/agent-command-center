# Agent Command Center

Desktop orchestrator for **Claude Code**, **Codex CLI**, and **Antigravity CLI (`agy`)** — coordinate all three coding harnesses from a single minimalist desktop interface without juggling terminals or IDEs.

## Features

- **Dynamic Chief Orchestrator:** Pick which harness commands the mission (`Claude`, `Codex`, or `Antigravity`) while the others act as specialist subordinates in the same workspace.
- **Native MCP Bridge (`command_center`):** Exposes `delegate_to_agent`, `delegate_parallel`, `send_report`, `request_approval`, `get_team_status`, `get_project_diff`, and `open_in_browser` to the active Chief AI.
- **Mission scratch space:** Each ordinary mission gets a [managed temporary directory](docs/mission-scratch.md) for verification clones, logs, and other disposable files.
- **Parallel Delegation & Direct Chat:** Run multiple agents concurrently on independent subtasks, filter the conversation feed per model, or message any model directly.
- **Live Activity & Clickable Files:** Expandable inline step progress during runs, plus clickable file links in reports and messages (HTML files open directly in your browser).
- **Shared Project Instructions & Memory:** Define rules and persistent facts once per project folder (with one-click import from `CLAUDE.md` / `AGENTS.md`) — automatically injected into Claude, Codex, and Antigravity.
- **Message Queue & Quota Guard:** Queue follow-up tasks while agents are busy, monitor live 5-hour and weekly usage quotas for all harnesses, get inline limit warnings with 1-click switching, and auto-fallback subordinate delegations when a limit nears exhaustion.
- **Screenshots & Image Attachments:** Paste screenshots with `Ctrl+V`, drag-and-drop images, or attach files via picker.
- **Isolated `git worktree` Mode:** Keep edits isolated per mission with built-in Diff viewer and 1-click Merge / Discard, or switch to direct local mode.
- **Mission Management:** Search (`Ctrl+K`), pin, rename, and archive missions grouped by project folder, with light and dark themes.
- **Windows Integration:** System tray, desktop notifications, launch-at-login toggle, and Desktop / Start Menu shortcut installer (`install-shortcuts.ps1`).

## Pipeline missions

Chief orchestration remains the default for existing settings and missions. Under **Настройки → Режим новых миссий**, select **Конвейер с приёмкой** and two different enabled agents (defaults: Dots, Antigravity). Connect Dots before using it as a role. The composer can override the mode for an individual mission before its first directive. The mission keeps its role choices even if the defaults later change.

1. The worker receives the directive, project/workspace context and attachment references. The reviewer receives the original task, full worker output and the mission's Git diff. Stopping either role or a failed run stops the pipeline; no quota fallback substitutes a different agent.
2. The review and current diff appear in a report and a separate, persistent acceptance card. With Duet wakes enabled, ACC sends an MCP subscription notice or, for a Routine-only setup, an approval webhook. Neither a webhook acknowledgement nor a task reply is a decision.
3. The owner can accept or reject on the desktop, including after restart or while Duet is offline. Alternatively, Claude Duet reads `get_approvals` and relays the owner's explicit choice with `answer_approval` using its Duet OAuth credential or API key. Acceptance **does not merge or publish**. Interrupted execution is not replayed after restart.

The diff is the local mission workspace relative to its merge base, with the existing preview limit. A cloud worker's separate checkout or local attachment paths are not automatically synchronized; review the actual branch and artifacts before acceptance.

## Prerequisites

- **Node.js 20+**
- At least one installed & authenticated CLI harness:
  - [Claude Code](https://docs.anthropic.com/en/docs/claude-code)
  - [Codex CLI](https://github.com/openai/codex)
  - Antigravity CLI (`agy`)

## Download (Windows)

Grab the latest prebuilt Windows binaries from [GitHub Releases](https://github.com/ernurreen-rgb/agent-command-center/releases/latest):

- **`Agent-Command-Center-Setup-1.0.0.exe`** — standard Windows installer (Desktop & Start Menu shortcuts + uninstaller)
- **`Agent-Command-Center-Portable-1.0.0.exe`** — standalone single-file portable executable (no installation required)

## Build from Source

```powershell
npm install
npm run build
npm start
```

To build standalone Windows `.exe` packages (NSIS Setup + Portable) into `release/`:

```powershell
npm run dist:win
```

### Windows Shortcuts

To create Desktop and Start Menu shortcuts with the app icon:

```powershell
powershell -ExecutionPolicy Bypass -File .\install-shortcuts.ps1
```

Or launch directly via `launch.cmd`.

### Журналы запусков
Когда указана локальная папка Drive, ACC по умолчанию пишет события в `logs/<mission_id>/<run_id>.jsonl`. Отдельную папку можно задать даже при выключенной синхронизации. Пустая конфигурация ничего не пишет. В настройках можно отключить запись. Содержимое видят все, у кого есть доступ к этой папке. Записываются текст задания и публичный ответ; скрытые рассуждения, внутренние инструкции, тела вызовов и сырые отладочные данные пропускаются. Публичный прогресс, имена файлов из безопасных событий и отфильтрованные ошибки CLI сохраняются после маскирования секретов. Автоматическое маскирование известных форматов не заменяет контроль доступа к папке.

### Панель статуса для телефона
Скопируйте URL из настроек облачного моста ACC. На телефоне по HTTPS откройте именно этот URL, затем введите действующий access token ACC или ключ Duet в форму. Не передавайте секрет в URL. Публичный мост требует входа; исключение для локальной разработки относится только к loopback без прокси. Панель показывает состояние, но не выполняет команды и не принимает решения. Сессия просмотра действует не дольше 12 часов; отзыв, замена или истечение срока исходного ключа/токена немедленно закрывает доступ. Пять неудачных входов с одного сетевого адреса вызывают минутную паузу (за одним прокси адрес может быть общим).

### Duet → OpenAI Dots (one cloud worker, no local chief)

On `/mcp/duet` use either `delegate_to_local_agent(target_agent="dots", task_title=…, prompt=…)`
or `start_mission(chief_agent="dots", prompt=…, title=…)`. Both **enqueue** one new mission and
immediately return `mission_id`; they do not synchronously return the worker's answer. Poll
`get_mission_feed(mission_id)` for progress and the result. The usual Duet terminal notification
is sent if enabled. To follow up, start a new task. Existing local targets retain their previous behavior.

Use a Duet-specific API key or OAuth explicitly approved for the exact `/mcp/duet` resource.
An omitted OAuth resource selects ordinary `/mcp`, never Duet or worker rights. Old tokens
without an explicit approved audience cannot create standalone tasks or accept pipeline decisions.
Reconnect to obtain a dedicated grant. Desktop approval shows the actual route and selected project.
Long task text can be reviewed in full in local, paged confirmation dialogs.

Connect exactly one unused Dots OAuth grant for `/mcp/worker`. Only this worker receives
the supplied prompt, title and selected project path, never a checkout, diff or shared memory.
A callback is only a wake hint. Poll this worker endpoint with `get_pending_tasks`:
the same offer can be fetched again by the same worker for up to one minute (within the original
five-minute queue deadline), including after ACC restarts. Before doing work call
`claim_task(task_id, attempt_id)` with a new, unique ID for this execution. Start only on success.
Retry a lost claim response using the **same** execution ID; do not start a second execution.
After acknowledgement the task is no longer offered. Report public progress and reply within
one hour. A claimed task interrupted by an ACC restart is aborted, never automatically replayed.
A lost final receipt can be recovered by submitting the identical result.

Ordinary Dots and Duet subscriptions are separate from worker wake hints. They deliver ordinary
task content only while both the subscription and the registering credential are live.
Reconnect and re-subscribe after token rotation, revocation or upgrade from unbound subscriptions;
polling remains available. The desktop-configured Duet Routine webhook is a separate destination
for ordinary tasks and is never used for a private standalone result.

ACC cannot select or attest a runtime model or reasoning effort through this protocol. The
desktop and the exact originating Duet credential can stop the standalone mission. A follow-up
requires a new task; ordinary local-chief missions retain their own recipient.
