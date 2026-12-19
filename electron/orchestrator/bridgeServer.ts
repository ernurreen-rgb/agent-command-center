import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentId, MissionMode, ReportStatus } from './types';

export interface BridgeHandlers {
  onDelegate: (payload: {
    missionId: string;
    targetAgent: AgentId;
    taskTitle: string;
    prompt: string;
    reuseSession?: boolean;
  }) => Promise<{ ok: boolean; agent: AgentId; output: string; error?: string; sessionId?: string }>;

  onDelegateParallel: (payload: {
    missionId: string;
    tasks: Array<{
      targetAgent: AgentId;
      taskTitle: string;
      prompt: string;
      reuseSession?: boolean;
    }>;
  }) => Promise<{
    ok: boolean;
    results: Array<{ ok: boolean; agent: AgentId; output: string; error?: string; sessionId?: string }>;
  }>;

  onReport: (payload: {
    missionId: string;
    author: AgentId;
    title: string;
    summary: string;
    status: ReportStatus;
    filesChanged?: string[];
    workersUsed?: AgentId[];
    risks?: string[];
    nextSteps?: string[];
  }) => Promise<{ ok: boolean; reportId: string }>;

  onRequestApproval: (payload: {
    missionId: string;
    author: AgentId;
    title: string;
    description: string;
    options?: string[];
  }) => Promise<{ approved: boolean; selectedOption: string; comment?: string; cancelled?: boolean }>;

  onGetTeamStatus: (missionId: string) => Promise<unknown>;
  onGetProjectDiff: (missionId: string) => Promise<unknown>;
  onOpenInBrowser?: (payload: { missionId: string; target: string }) => Promise<{ ok: boolean; message: string }>;
  onSendDirective?: (payload: {
    missionId?: string;
    text: string;
    chiefAgent?: AgentId;
    missionMode?: MissionMode;
    workspaceMode?: 'worktree' | 'direct';
    projectPath?: string;
  }) => Promise<unknown>;
  onSendDirectMessage?: (payload: {
    missionId?: string;
    targetAgent: AgentId;
    text: string;
    workspaceMode?: 'worktree' | 'direct';
    projectPath?: string;
  }) => Promise<unknown>;
  onDotsSetup?: (payload: {
    enabled?: boolean;
    autoStartTunnel?: boolean;
    ngrokDomain?: string;
    launchAtLogin?: boolean;
    startTunnel?: boolean;
    preferred?: 'ngrok' | 'cloudflared' | 'ssh';
  }) => Promise<unknown>;
  onGetSnapshot?: () => unknown;
}

export class LocalBridgeServer {
  private server: http.Server | null = null;
  public port = 0;
  public readonly token: string;
  private readonly lockFilePath: string;
  private activeMissionId = '';

  constructor(private readonly handlers: BridgeHandlers) {
    this.token = crypto.randomBytes(24).toString('hex');
    const dir = path.join(os.homedir(), '.agent-command-center');
    fs.mkdirSync(dir, { recursive: true });
    this.lockFilePath = path.join(dir, 'active-bridge.json');
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  setActiveMission(missionId: string): void {
    this.activeMissionId = missionId;
    this.writeLockFile();
  }

  private writeLockFile(): void {
    if (!this.port) return;
    try {
      fs.writeFileSync(
        this.lockFilePath,
        JSON.stringify(
          {
            url: this.url,
            token: this.token,
            activeMissionId: this.activeMissionId,
            pid: process.pid,
            updatedAt: new Date().toISOString(),
          },
          null,
          2
        ),
        'utf8'
      );
    } catch {
      // ignore
    }
  }

  async start(): Promise<number> {
    if (this.server) return this.port;

    this.server = http.createServer(async (req, res) => {
      try {
        const auth = req.headers['x-cc-token'];
        if (auth !== this.token) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Unauthorized' }));
          return;
        }

        if (req.method === 'GET' && req.url === '/health') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }

        if (req.method === 'GET' && req.url === '/api/snapshot' && this.handlers.onGetSnapshot) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(this.handlers.onGetSnapshot()));
          return;
        }

        if (req.method !== 'POST') {
          res.writeHead(405, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Method not allowed' }));
          return;
        }

        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) : {};
        const missionId = String(body.missionId || this.activeMissionId || '');

        const isLongRunning =
          req.url === '/api/delegate' ||
          req.url === '/api/delegate-parallel' ||
          req.url === '/api/approval';

        // For long-running operations (delegations / human approvals that can take >5 min),
        // flush HTTP headers immediately and send JSON whitespace keepalive every 15s
        // so neither headersTimeout nor idle socket timeouts ever fire.
        let heartbeatTimer: NodeJS.Timeout | null = null;
        if (isLongRunning) {
          req.socket?.setTimeout(0);
          req.socket?.setKeepAlive(true, 15_000);
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          res.flushHeaders();
          heartbeatTimer = setInterval(() => {
            if (!res.writableEnded && !res.destroyed) {
              res.write(' ');
            }
          }, 15_000);
        }

        try {
          let result: unknown;
          if (req.url === '/api/delegate') {
            result = await this.handlers.onDelegate({
              missionId,
              targetAgent: body.targetAgent as AgentId,
              taskTitle: String(body.taskTitle || 'Subtask'),
              prompt: String(body.prompt || ''),
              reuseSession: body.reuseSession !== false,
            });
          } else if (req.url === '/api/delegate-parallel') {
            const rawTasks = Array.isArray(body.tasks) ? body.tasks : [];
            result = await this.handlers.onDelegateParallel({
              missionId,
              tasks: rawTasks.map((t: Record<string, unknown>) => ({
                targetAgent: (t.targetAgent || t.target_agent) as AgentId,
                taskTitle: String(t.taskTitle || t.task_title || 'Parallel Subtask'),
                prompt: String(t.prompt || ''),
                reuseSession: t.reuseSession !== false && t.reuse_session !== false,
              })),
            });
          } else if (req.url === '/api/report') {
            result = await this.handlers.onReport({
              missionId,
              author: (body.author as AgentId) || 'claude',
              title: String(body.title || 'Status Report'),
              summary: String(body.summary || ''),
              status: (body.status as ReportStatus) || 'done',
              filesChanged: Array.isArray(body.filesChanged) ? body.filesChanged.map(String) : undefined,
              workersUsed: Array.isArray(body.workersUsed) ? (body.workersUsed as AgentId[]) : undefined,
              risks: Array.isArray(body.risks) ? body.risks.map(String) : undefined,
              nextSteps: Array.isArray(body.nextSteps) ? body.nextSteps.map(String) : undefined,
            });
          } else if (req.url === '/api/approval') {
            result = await this.handlers.onRequestApproval({
              missionId,
              author: (body.author as AgentId) || 'claude',
              title: String(body.title || 'Approval Required'),
              description: String(body.description || ''),
              options: Array.isArray(body.options) ? body.options.map(String) : undefined,
            });
          } else if (req.url === '/api/team-status') {
            result = await this.handlers.onGetTeamStatus(missionId);
          } else if (req.url === '/api/diff') {
            result = await this.handlers.onGetProjectDiff(missionId);
          } else if (req.url === '/api/open-browser' && this.handlers.onOpenInBrowser) {
            result = await this.handlers.onOpenInBrowser({
              missionId,
              target: String(body.target || ''),
            });
          } else if (req.url === '/api/directive' && this.handlers.onSendDirective) {
            result = await this.handlers.onSendDirective({
              missionId: body.missionId ? String(body.missionId) : undefined,
              text: String(body.text || ''),
              chiefAgent: body.chiefAgent as AgentId | undefined,
              missionMode: body.missionMode as MissionMode | undefined,
              workspaceMode: body.workspaceMode as 'worktree' | 'direct' | undefined,
              projectPath: body.projectPath ? String(body.projectPath) : undefined,
            });
          } else if (req.url === '/api/direct-message' && this.handlers.onSendDirectMessage) {
            result = await this.handlers.onSendDirectMessage({
              missionId: body.missionId ? String(body.missionId) : undefined,
              targetAgent: body.targetAgent as AgentId,
              text: String(body.text || ''),
              workspaceMode: body.workspaceMode as 'worktree' | 'direct' | undefined,
              projectPath: body.projectPath ? String(body.projectPath) : undefined,
            });
          } else if (req.url === '/api/dots/setup' && this.handlers.onDotsSetup) {
            result = await this.handlers.onDotsSetup({
              enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
              autoStartTunnel: typeof body.autoStartTunnel === 'boolean' ? body.autoStartTunnel : undefined,
              ngrokDomain: typeof body.ngrokDomain === 'string' ? body.ngrokDomain : undefined,
              launchAtLogin: typeof body.launchAtLogin === 'boolean' ? body.launchAtLogin : undefined,
              startTunnel: typeof body.startTunnel === 'boolean' ? body.startTunnel : undefined,
              preferred:
                body.preferred === 'ngrok' ||
                body.preferred === 'cloudflared' ||
                body.preferred === 'ssh'
                  ? body.preferred
                  : undefined,
            });
          } else {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Not found' }));
            return;
          }

          if (heartbeatTimer) {
            clearInterval(heartbeatTimer);
            heartbeatTimer = null;
          }
          if (!isLongRunning && !res.headersSent) {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          }
          res.end(JSON.stringify(result));
        } finally {
          if (heartbeatTimer) {
            clearInterval(heartbeatTimer);
          }
        }
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
        }
        if (!res.writableEnded) {
          res.end(
            JSON.stringify({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            })
          );
        }
      }
    });

    // Disable request/header timeouts for long delegations & approvals; keep idle keepAlive reasonable
    this.server.requestTimeout = 0;
    this.server.headersTimeout = 0;
    this.server.keepAliveTimeout = 5_000;
    this.server.setTimeout(0);

    return new Promise<number>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(0, '127.0.0.1', () => {
        const addr = this.server!.address();
        if (addr && typeof addr === 'object') {
          this.port = addr.port;
          this.writeLockFile();
          resolve(this.port);
        } else {
          reject(new Error('Failed to bind local bridge server'));
        }
      });
    });
  }

  stop(): void {
    if (this.server) {
      this.server.close();
      this.server = null;
    }
    try {
      if (fs.existsSync(this.lockFilePath)) {
        fs.unlinkSync(this.lockFilePath);
      }
    } catch {
      // ignore
    }
  }
}
