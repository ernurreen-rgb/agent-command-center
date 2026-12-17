#!/usr/bin/env node
/**
 * Lightweight CLI helper for Chief harnesses (especially Antigravity CLI when MCP isn't registered globally).
 * Supports PowerShell-safe named flags AND raw JSON / stdin JSON.
 *
 * Examples:
 *   node ccTool.mjs status
 *   node ccTool.mjs diff
 *   node ccTool.mjs delegate --agent codex --title "Review" --prompt "Review package.json"
 *   node ccTool.mjs report --title "Готово" --summary "Краткий итог" --status done --workers codex
 *   node ccTool.mjs approval --title "Подтверждение" --description "Детали" --options "Одобрить,Отклонить"
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

function getConfig() {
  let url = process.env.CC_BRIDGE_URL || '';
  let token = process.env.CC_BRIDGE_TOKEN || '';
  let missionId = process.env.CC_MISSION_ID || '';
  const author = process.env.CC_CHIEF_AGENT || 'antigravity';

  if (!url || !token || !missionId) {
    const lockPath = path.join(os.homedir(), '.agent-command-center', 'active-bridge.json');
    if (fs.existsSync(lockPath)) {
      const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      url = url || parsed.url;
      token = token || parsed.token;
      missionId = missionId || parsed.activeMissionId;
    }
  }
  return { url, token, missionId, author };
}

function parseFlags(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = 'true';
      }
    } else {
      positional.push(a);
    }
  }
  return { flags, positional };
}

function splitCsv(val) {
  if (!val) return [];
  return String(val)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

async function readStdinIfPiped() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}

async function post(endpoint, payload) {
  const cfg = getConfig();
  if (!cfg.url || !cfg.token) {
    console.error('Command Center bridge is not running.');
    process.exit(1);
  }
  const parsed = new URL(`${cfg.url}${endpoint}`);
  const bodyStr = JSON.stringify({
    missionId: cfg.missionId,
    author: cfg.author,
    ...payload,
  });

  const res = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        method: 'POST',
        agent: false,
        timeout: 0,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(bodyStr),
          'Connection': 'close',
          'x-cc-token': cfg.token,
        },
      },
      (response) => {
        response.socket?.setTimeout(0);
        response.socket?.setKeepAlive(true, 15_000);
        const chunks = [];
        response.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        response.on('end', () => {
          resolve({
            ok: (response.statusCode ?? 500) >= 200 && (response.statusCode ?? 500) < 300,
            text: Buffer.concat(chunks).toString('utf8').trim(),
          });
        });
        response.on('error', reject);
      }
    );
    req.setTimeout(0);
    req.on('socket', (sock) => {
      sock.setTimeout(0);
      sock.setKeepAlive(true, 15_000);
    });
    req.on('error', reject);
    req.write(bodyStr);
    req.end();
  });

  console.log(res.text);
  if (!res.ok) process.exit(1);
}

const [cmd, ...rest] = process.argv.slice(2);
const { flags, positional } = parseFlags(rest);

if (cmd === 'status') {
  await post('/api/team-status', {});
} else if (cmd === 'diff') {
  await post('/api/diff', {});
} else if (cmd === 'delegate') {
  const targetAgent = flags.agent || positional[0];
  const taskTitle = flags.title || positional[1] || 'Subtask';
  const prompt = flags.prompt || positional.slice(2).join(' ') || (await readStdinIfPiped());
  await post('/api/delegate', {
    targetAgent,
    taskTitle,
    prompt,
    reuseSession: flags.reuse !== 'false',
  });
} else if (cmd === 'delegate-parallel') {
  let raw = '';
  if (flags.file && fs.existsSync(flags.file)) {
    raw = fs.readFileSync(flags.file, 'utf8');
  } else {
    raw = positional.join(' ') || (await readStdinIfPiped());
  }
  const parsed = JSON.parse(raw);
  const tasks = Array.isArray(parsed) ? parsed : parsed.tasks || [];
  await post('/api/delegate-parallel', { tasks });
} else if (cmd === 'report') {
  if (flags.title || flags.summary) {
    await post('/api/report', {
      title: flags.title || 'Отчёт Главного AI',
      summary: flags.summary || (await readStdinIfPiped()) || '',
      status: flags.status || 'done',
      filesChanged: splitCsv(flags.files),
      workersUsed: splitCsv(flags.workers),
      risks: splitCsv(flags.risks),
      nextSteps: splitCsv(flags.next),
    });
  } else {
    const raw = positional.join(' ') || (await readStdinIfPiped());
    const data = JSON.parse(raw);
    await post('/api/report', {
      title: data.title,
      summary: data.summary,
      status: data.status || 'done',
      filesChanged: data.files_changed || data.filesChanged || [],
      workersUsed: data.workers_used || data.workersUsed || [],
      risks: data.risks || [],
      nextSteps: data.next_steps || data.nextSteps || [],
    });
  }
} else if (cmd === 'approval') {
  if (flags.title || flags.description) {
    const options = splitCsv(flags.options);
    await post('/api/approval', {
      title: flags.title || 'Требуется решение',
      description: flags.description || (await readStdinIfPiped()) || '',
      options: options.length > 0 ? options : ['Одобрить', 'Отклонить'],
    });
  } else {
    const raw = positional.join(' ') || (await readStdinIfPiped());
    const data = JSON.parse(raw);
    await post('/api/approval', {
      title: data.title,
      description: data.description,
      options: data.options || ['Одобрить', 'Отклонить'],
    });
  }
} else if (cmd === 'open-browser') {
  const target = flags.target || positional.join(' ') || (await readStdinIfPiped());
  await post('/api/open-browser', { target });
} else {
  console.error('Unknown command. Use: status | diff | delegate | delegate-parallel | report | approval | open-browser');
  process.exit(1);
}
