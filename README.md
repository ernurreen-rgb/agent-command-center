# Agent Command Center

Desktop orchestrator for **Claude Code**, **Codex CLI**, and **Antigravity CLI (`agy`)** — coordinate all three coding harnesses from a single minimalist desktop interface without juggling terminals or IDEs.

## Features

- **Dynamic Chief Orchestrator:** Pick which harness commands the mission (`Claude`, `Codex`, or `Antigravity`) while the others act as specialist subordinates in the same workspace.
- **Native MCP Bridge (`command_center`):** Exposes `delegate_to_agent`, `delegate_parallel`, `send_report`, `request_approval`, `get_team_status`, `get_project_diff`, and `open_in_browser` to the active Chief AI.
- **Parallel Delegation & Direct Chat:** Run multiple agents concurrently on independent subtasks, filter the conversation feed per model, or message any model directly.
- **Live Activity & Clickable Files:** Expandable inline step progress during runs, plus clickable file links in reports and messages (HTML files open directly in your browser).
- **Shared Project Instructions & Memory:** Define rules and persistent facts once per project folder (with one-click import from `CLAUDE.md` / `AGENTS.md`) — automatically injected into Claude, Codex, and Antigravity.
- **Message Queue & Quota Guard:** Queue follow-up tasks while agents are busy, monitor live 5-hour and weekly usage quotas for all harnesses, get inline limit warnings with 1-click switching, and auto-fallback subordinate delegations when a limit nears exhaustion.
- **Screenshots & Image Attachments:** Paste screenshots with `Ctrl+V`, drag-and-drop images, or attach files via picker.
- **Isolated `git worktree` Mode:** Keep edits isolated per mission with built-in Diff viewer and 1-click Merge / Discard, or switch to direct local mode.
- **Mission Management:** Search (`Ctrl+K`), pin, rename, and archive missions grouped by project folder, with light and dark themes.
- **Windows Integration:** System tray, desktop notifications, launch-at-login toggle, and Desktop / Start Menu shortcut installer (`install-shortcuts.ps1`).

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
