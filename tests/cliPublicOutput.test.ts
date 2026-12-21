import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { runCliAgent } from '../electron/orchestrator/runners';
import { redactSecrets } from '../electron/orchestrator/driveSync';
import type { AgentId } from '../electron/orchestrator/types';

const opaqueFixture = 'desktop-fixture-opaque';
async function cli(agent: AgentId, stdout: string[], stderr = '', code = 0) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-public-cli-'));
  const fixture = path.join(dir, 'fixture.cjs');
  fs.writeFileSync(
    fixture,
    [
      'process.stdin.resume();',
      'process.stdout.write(' + JSON.stringify(stdout.join('\n')) + ');',
      'process.stderr.write(' + JSON.stringify(stderr) + ');',
      'process.exitCode = ' + code + ';',
    ].join('\n')
  );
  const lines: string[] = [];
  try {
    const result = await runCliAgent({
      agent,
      prompt: 'test assignment',
      cwd: dir,
      isChief: false,
      permissionPreset: 'safe',
      cliStatus: {
        id: agent,
        name: agent,
        installed: true,
        executablePath: process.execPath,
        nodeScriptPath: fixture,
      },
      missionId: 'fixture',
      bridgeUrl: 'http://127.0.0.1:1',
      bridgeToken: opaqueFixture,
      mcpScriptPath: 'unused',
      onStreamLine: (s) => lines.push(s),
      redactPublicText: (s) => redactSecrets(s.split(opaqueFixture).join('[REDACTED]')),
    });
    return { lines, result };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

it('keeps ordinary text-mode stdout and human CLI stderr (including a final unterminated line)', async () => {
  const { lines, result } = await cli(
    'codex',
    [
      'Visible plain answer',
      '<system-reminder>',
      'fixture-internal-marker',
      '</system-reminder>',
      'Additional note',
    ],
    'WARN: using Basic auth\n[DEBUG] debug-only\nError: X-API-Key: ' + opaqueFixture + ' credential rejected',
    7
  );
  expect(result.outputText).toBe('Visible plain answer\nAdditional note');
  expect(result.errorText).toBe('WARN: using Basic auth\nError: X-API-Key: [REDACTED] credential rejected');
  expect(lines).toContain('[stderr] Error: X-API-Key: [REDACTED] credential rejected');
  expect(lines.join('\n')).not.toMatch(/debug-only|fixture-internal-marker|desktop-fixture-opaque/);
});
it('supports explicit public status and generic result frames; does not expose unknown event bodies', async () => {
  const { lines, result } = await cli(
    'claude',
    [
      {
        type: 'system',
        subtype: 'task_started',
        description: 'Checking files',
        internal: 'fixture-hidden-1',
      },
      { type: 'progress', visibility: 'public', message: 'Finished checks' },
      { type: 'progress', message: 'fixture-hidden-2' },
      { type: 'developer', text: 'fixture-hidden-3' },
      { result: 'Visible compatibility reply', reasoning: 'fixture-hidden-4' },
      { response: 'Visible compatibility reply' },
    ].map((x) => JSON.stringify(x))
  );
  expect(lines).toEqual([
    '[progress] Checking files',
    '[progress] Finished checks',
    '[say] Visible compatibility reply',
  ]);
  expect(result.outputText).toBe('Visible compatibility reply');
});
it('keeps public Codex commentary and final text without hidden reasoning or command arguments', async () => {
  const { lines, result } = await cli(
    'codex',
    [
      { type: 'item.completed', item: { type: 'reasoning', text: 'fixture-hidden-reasoning' } },
      {
        type: 'item.started',
        item: { type: 'command_execution', command: 'npm run fixture-script -- ' + opaqueFixture },
      },
      {
        type: 'item.completed',
        item: { type: 'agent_message', phase: 'commentary', text: 'Running checks' },
      },
      { type: 'item.completed', item: { type: 'agent_message', text: 'Checks passed' } },
    ].map((x) => JSON.stringify(x))
  );
  expect(lines).toEqual([
    '[tool:Bash] npm (аргументы скрыты)',
    '[progress] Running checks',
    '[say] Checks passed',
  ]);
  expect(result.outputText).toBe('Checks passed');
});
it('assembles public Antigravity response deltas before redaction, never its private step data', async () => {
  const { lines, result } = await cli(
    'antigravity',
    [
      {
        event: 'step_update',
        step_update: { step_type: 'thought', state: 'DONE', text_delta: 'fixture-omitted' },
      },
      {
        event: 'step_update',
        step_update: {
          step_type: 'agent_response',
          state: 'ACTIVE',
          text_delta: 'Processed desktop-fixture-',
        },
      },
      {
        event: 'step_update',
        step_update: { step_type: 'agent_response', state: 'DONE', text_delta: 'opaque successfully' },
      },
    ].map((x) => JSON.stringify(x))
  );
  expect(lines).toEqual(['[say] Processed [REDACTED] successfully']);
  expect(result.outputText).toBe('Processed [REDACTED] successfully');
});

it('carries a structured provider failure even when the wrapper exits normally', async () => {
  const { lines, result } = await cli('claude', [
    JSON.stringify({
      type: 'result',
      is_error: true,
      result: 'Не удалось прочитать конфигурацию. X-API-Key: ' + opaqueFixture,
    }),
  ]);
  expect(result).toMatchObject({
    ok: false,
    exitCode: 0,
    errorText: 'Ошибка: Не удалось прочитать конфигурацию. X-API-Key: [REDACTED]',
  });
  expect(lines).toContain('[error] Ошибка: Не удалось прочитать конфигурацию. X-API-Key: [REDACTED]');
});

it('only a provider failure envelope sets the quota retry marker, not worker messages or plain stderr',async()=>{
  const structured=await cli('codex',[JSON.stringify({type:'turn.failed',error:{code:'usage_limit_reached'}})]);
  expect(structured.result).toMatchObject({ok:false,failureKind:'usage_limit'});
  const text=await cli('codex',[JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'usage limit reached'}})],'Error: usage limit reached',1);
  expect(text.result.ok).toBe(false);expect(text.result.failureKind).toBeUndefined();
});
