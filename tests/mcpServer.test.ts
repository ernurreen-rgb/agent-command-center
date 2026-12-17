import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('Bundled MCP bridge server (zod 4 + MCP SDK compatibility)', () => {
  it('handles stdio initialize and tools/list cleanly', async () => {
    const bundlePath = path.resolve(process.cwd(), 'dist-electron', 'bridge', 'mcpServer.mjs');
    const scriptPath = fs.existsSync(bundlePath)
      ? bundlePath
      : path.resolve(process.cwd(), 'electron', 'orchestrator', 'mcpServer.mjs');

    const proc = spawn(process.execPath, [scriptPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const responses: Array<Record<string, unknown>> = [];
    let buf = '';
    proc.stdout.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          responses.push(JSON.parse(trimmed) as Record<string, unknown>);
        } catch {
          // ignore non-json
        }
      }
    });

    const send = (msg: unknown) => {
      proc.stdin.write(`${JSON.stringify(msg)}\n`);
    };

    try {
      send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'vitest', version: '1.0.0' },
        },
      });
      send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });

      const deadline = Date.now() + 8000;
      while (Date.now() < deadline && responses.length < 2) {
        await new Promise((r) => setTimeout(r, 50));
      }

      const listResp = responses.find((r) => r.id === 2) as
        | { result?: { tools?: Array<{ name: string }> } }
        | undefined;
      expect(listResp).toBeDefined();
      const toolNames = (listResp?.result?.tools ?? []).map((t) => t.name);
      expect(toolNames).toContain('delegate_to_agent');
      expect(toolNames).toContain('delegate_parallel');
      expect(toolNames).toContain('send_report');
      expect(toolNames).toContain('request_approval');
      expect(toolNames).toContain('get_team_status');
      expect(toolNames).toContain('get_project_diff');
      expect(toolNames).toContain('open_in_browser');
    } finally {
      proc.kill();
    }
  });
});
