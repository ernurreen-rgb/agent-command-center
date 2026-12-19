import { describe, expect, it } from 'vitest';
import { extractAssistantBlocks, formatToolStep } from '../electron/orchestrator/runners';
import {
  countToolSteps,
  getLatestLiveSummary,
  groupStreamLines,
  parseStreamLine,
} from '../src/utils/streamFormat';

describe('CLI stream log parser and CLI-style formatter', () => {
  it('omits private blocks, extracts public assistant text, and human-readable tools from Claude messages', () => {
    const blocks = extractAssistantBlocks([
      {
        type: 'thinking',
        thinking: 'Checking the PPTX builder imports before copying them to MCP.',
      },
      {
        type: 'text',
        text: '<system-reminder>hidden</system-reminder>Next: checking exact site settings.',
      },
      {
        type: 'tool_use',
        name: 'Bash',
        input: {
          description: 'Search author and topics in pptx modules',
          command: '"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command \'git status\'',
        },
      },
      {
        type: 'tool_use',
        name: 'Read',
        input: { file_path: 'E:\\CursorMathbot\\web\\lib\\pptx\\task-deck.ts' },
      },
    ]);

    expect(JSON.stringify(blocks)).not.toContain('Checking the PPTX builder imports');
    expect(blocks.texts).toEqual(['Next: checking exact site settings.']);
    expect(blocks.tools[0]).toBe(
      '[tool:Bash] git status'
    );
    expect(blocks.tools[1]).toBe('[tool:Read] …/lib/pptx/task-deck.ts');
  });

  it('does not copy arbitrary arguments of an unknown tool to the activity stream', () => {
    expect(formatToolStep('custom_lookup', { session: 'fixture-session-handle', prompt: 'private input' }))
      .toBe('[tool:custom_lookup]');
  });

  it('strips shell wrappers and formats ACC delegation tools cleanly', () => {
    expect(
      formatToolStep('exec', {
        command: '"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command \'git diff --stat\'',
      })
    ).toBe('[tool:Bash] git diff --stat');

    expect(
      formatToolStep('mcp__command_center__delegate_to_agent', {
        target_agent: 'codex',
        task_title: 'Security review',
      })
    ).toBe('[tool:Delegate] → codex: Security review');
  });

  it('shows public progress as activity, not as a thought', () => {
    expect(parseStreamLine('[progress] Checking files')).toMatchObject({ kind: 'system', text: 'Checking files' });
  });

  it('filters out thinking_tokens, tool_result, and Codex raw JSON noise while prettifying legacy lines', () => {
    expect(parseStreamLine('[system:thinking_tokens] session ready')).toBeNull();
    expect(parseStreamLine('[tool_result received]')).toBeNull();
    expect(parseStreamLine('[turn.started] {"type":"turn.started"}')).toBeNull();
    expect(
      parseStreamLine('[item.completed] {"type":"item.completed","item":{"id":"item_1","type":"tool_call"}}')
    ).toBeNull();
    expect(parseStreamLine('[cmd:done] git status')).toBeNull();
    expect(parseStreamLine('[tool_done] read_file')).toBeNull();

    const legacyBash = parseStreamLine(
      'Tool → Bash {"command":"cd /e/CursorMathbot; grep -n \\"author\\" web/lib/pptx/task-deck.ts'
    );
    expect(legacyBash?.kind).toBe('tool');
    expect(legacyBash?.toolCategory).toBe('Bash');
    expect(legacyBash?.text).toContain('grep -n');
  });

  it('groups consecutive tool calls in CLI style between thoughts and intermediate replies', () => {
    const rawLines = [
      '[system:thinking_tokens] session ready',
      '[system:thinking_tokens] session ready',
      '[thought] Checking PPTX builder imports first.',
      '[tool:Read] …/lib/pptx/task-deck.ts',
      '[tool:Read] …/lib/pptx/package.ts',
      '[tool:Bash] npm run typecheck',
      '[tool:Bash] npm test',
      '[tool_result received]',
      '[say] Baseline passed: typecheck and 6/6 tests are green.',
      '[tool:Edit] …/src/export.ts',
    ];

    const grouped = groupStreamLines(rawLines);
    expect(grouped.toolCount).toBe(5);
    expect(grouped.blocks.length).toBe(4);
    expect(grouped.blocks[0].type).toBe('entry');
    if (grouped.blocks[0].type === 'entry') {
      expect(grouped.blocks[0].entry.kind).toBe('thought');
    }
    expect(grouped.blocks[1].type).toBe('tool_group');
    if (grouped.blocks[1].type === 'tool_group') {
      expect(grouped.blocks[1].summary).toBe('Прочитал 2 файла, выполнил 2 команды');
      expect(grouped.blocks[1].tools.length).toBe(4);
    }
    expect(grouped.blocks[2].type).toBe('entry');
    if (grouped.blocks[2].type === 'entry') {
      expect(grouped.blocks[2].entry.kind).toBe('say');
      expect(grouped.blocks[2].entry.text).toContain('Baseline passed');
    }

    expect(countToolSteps(rawLines)).toBe(5);
    expect(getLatestLiveSummary([...rawLines, '[system:thinking_tokens] session ready'])).toEqual({
      kind: 'tool',
      toolCategory: 'Edit',
      text: '…/src/export.ts',
    });
  });
});
