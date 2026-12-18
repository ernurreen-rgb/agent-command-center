import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

function resolveBridgeConfig() {
  let url = process.env.CC_BRIDGE_URL || '';
  let token = process.env.CC_BRIDGE_TOKEN || '';
  let missionId = process.env.CC_MISSION_ID || '';
  const chiefAgent = process.env.CC_CHIEF_AGENT || 'antigravity';

  if (!url || !token || !missionId) {
    const lockPath = path.join(os.homedir(), '.agent-command-center', 'active-bridge.json');
    if (fs.existsSync(lockPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        if (!url && parsed.url) url = parsed.url;
        if (!token && parsed.token) token = parsed.token;
        if (!missionId && parsed.activeMissionId) missionId = parsed.activeMissionId;
      } catch {
        // ignore invalid lockfile
      }
    }
  }

  return { url, token, missionId, chiefAgent };
}

function postJsonNoTimeout(targetUrl, token, payload) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(targetUrl);
    const bodyStr = JSON.stringify(payload);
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
          'x-cc-token': token,
        },
      },
      (res) => {
        res.socket?.setTimeout(0);
        res.socket?.setKeepAlive(true, 15_000);
        const chunks = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8').trim();
          resolve({
            ok: (res.statusCode ?? 500) >= 200 && (res.statusCode ?? 500) < 300,
            status: res.statusCode ?? 500,
            text,
          });
        });
        res.on('error', reject);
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
}

async function callBridge(endpoint, body) {
  const cfg = resolveBridgeConfig();
  if (!cfg.url || !cfg.token) {
    return {
      ok: false,
      error: 'Agent Command Center desktop app is not running or bridge is unavailable.',
    };
  }

  try {
    const res = await postJsonNoTimeout(`${cfg.url}${endpoint}`, cfg.token, {
      missionId: cfg.missionId,
      author: cfg.chiefAgent,
      ...body,
    });
    try {
      return JSON.parse(res.text);
    } catch {
      return { ok: res.ok, raw: res.text };
    }
  } catch (err) {
    return {
      ok: false,
      error: `Bridge request error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

const server = new McpServer({
  name: 'command_center',
  version: '0.1.0',
});

server.tool(
  'delegate_to_agent',
  'Delegate a concrete coding, review, testing, web research, or planning subtask to another AI harness (claude, codex, antigravity, dots, or duet). Runs headless in the mission workspace (or via Cloud MCP bridge for OpenAI Dots / Claude Duet) and returns the worker result.',
  {
    target_agent: z.enum(['claude', 'codex', 'antigravity', 'dots', 'duet']).describe('Which subordinate AI harness to invoke'),
    task_title: z.string().describe('Short 3-8 word title shown on the live worker board'),
    prompt: z.string().describe('Clear, self-contained instructions for the worker agent'),
    reuse_session: z.boolean().optional().default(true).describe('Continue the worker previous session in this mission if available'),
  },
  { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  async ({ target_agent, task_title, prompt, reuse_session }) => {
    const result = await callBridge('/api/delegate', {
      targetAgent: target_agent,
      taskTitle: task_title,
      prompt,
      reuseSession: reuse_session,
    });
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    };
  }
);

server.tool(
  'delegate_parallel',
  'Delegate independent subtasks to multiple subordinate AI harnesses IN PARALLEL at the same time (e.g. UI to antigravity while tests/backend to codex). Waits for all to complete and returns all results together.',
  {
    tasks: z
      .array(
        z.object({
          target_agent: z.enum(['claude', 'codex', 'antigravity', 'dots', 'duet']).describe('Subordinate AI harness'),
          task_title: z.string().describe('Short 3-8 word title for the worker board'),
          prompt: z.string().describe('Clear, self-contained instructions (avoid editing the exact same file concurrently)'),
          reuse_session: z.boolean().optional().default(true),
        })
      )
      .min(1)
      .max(4)
      .describe('List of subtasks to execute concurrently'),
  },
  { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  async ({ tasks }) => {
    const result = await callBridge('/api/delegate-parallel', {
      tasks: tasks.map((t) => ({
        targetAgent: t.target_agent,
        taskTitle: t.task_title,
        prompt: t.prompt,
        reuseSession: t.reuse_session,
      })),
    });
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    };
  }
);

server.tool(
  'send_report',
  'Publish a clean executive report card directly to the user in the Agent Command Center desktop app. Always call this when completing a directive or reporting a major milestone.',
  {
    title: z.string().describe('Concise report headline'),
    summary: z.string().describe('Clear Markdown executive summary for the user: what was done, verification results, key decisions'),
    status: z.enum(['done', 'in_progress', 'needs_approval', 'blocked', 'info']).default('done'),
    files_changed: z.array(z.string()).optional().describe('List of created or modified file paths'),
    workers_used: z.array(z.enum(['claude', 'codex', 'antigravity', 'dots', 'duet'])).optional().describe('Subordinate agents consulted or delegated to'),
    risks: z.array(z.string()).optional().describe('Remaining risks, caveats, or failing checks'),
    next_steps: z.array(z.string()).optional().describe('Suggested next directives for the user'),
  },
  { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  async ({ title, summary, status, files_changed, workers_used, risks, next_steps }) => {
    const result = await callBridge('/api/report', {
      title,
      summary,
      status,
      filesChanged: files_changed ?? [],
      workersUsed: workers_used ?? [],
      risks: risks ?? [],
      nextSteps: next_steps ?? [],
    });
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    };
  }
);

server.tool(
  'request_approval',
  'Pause and ask the user in the desktop app to approve a risky action or choose between architectural options. Blocks until the user clicks a decision button.',
  {
    title: z.string().describe('Short decision title'),
    description: z.string().describe('Context, trade-offs, and exact action requiring user approval'),
    options: z.array(z.string()).optional().describe('Button labels for the user, e.g. ["Approve", "Reject"] or custom choices'),
  },
  { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  async ({ title, description, options }) => {
    const result = await callBridge('/api/approval', {
      title,
      description,
      options: options && options.length > 0 ? options : ['Approve', 'Reject'],
    });
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    };
  }
);

server.tool(
  'get_team_status',
  'Check which AI harnesses (claude, codex, antigravity) are installed, enabled, and currently idle or busy, plus mission workspace mode.',
  {},
  { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  async () => {
    const result = await callBridge('/api/team-status', {});
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    };
  }
);

server.tool(
  'get_project_diff',
  'Inspect the current Git changed files and unified diff in the mission workspace before writing a report or delegating review.',
  {},
  { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  async () => {
    const result = await callBridge('/api/diff', {});
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    };
  }
);

server.tool(
  'open_in_browser',
  'Open a local HTML file (absolute or relative to the mission workspace) or an http/https URL in the user default desktop browser.',
  {
    target: z.string().describe('Absolute path, relative file path (e.g. "index.html"), or http(s) URL to open'),
  },
  { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  async ({ target }) => {
    const result = await callBridge('/api/open-browser', { target });
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    };
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
