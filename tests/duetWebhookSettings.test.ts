import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { SettingsModal, DuetWebhookSettings } from '../src/components/SettingsModal';
import type { DotsBridgeStatus } from '../src/types';
import { getDefaultSettings } from '../electron/orchestrator/store';
import { OrchestratorEngine } from '../electron/orchestrator/engine';

const props = () => {
  const settings = getDefaultSettings();
  settings.dotsBridge.enabled = true;
  return { settings, bridgePort: 0, agyMcpConnected: false, cliStatuses: Object.fromEntries(
    Object.keys(settings.agents).map(id => [id, { name: id, id, installed: false }])
  ), availableModels: Object.fromEntries(Object.keys(settings.agents).map(id => [id, []])),
  onClose() {}, onOpenMergeQueue() {}, onUpdateSettings() {}, onRefreshClis: async () => {},
  onToggleAgyMcp: async () => ({ ok: true, message: '' }) } as React.ComponentProps<typeof SettingsModal>;
};
const status = (parts: Partial<DotsBridgeStatus>): DotsBridgeStatus => ({
  running: true, port: 47821, localUrl: '', publicUrl: '', statusPanelUrl: '', mcpEndpointUrl: '', duetEndpointUrl: '',
  tunnelActive: false, tunnelAvailable: { ngrok: false, cloudflared: false }, oauthClientsCount: 0,
  activeTokensCount: 0, dotsTokensCount: 0, duetTokensCount: 0, subscriptions: [], dotsSubscriptions: [],
  duetSubscriptions: [], pendingTasksCount: 0, duetPendingTasksCount: 0, duetApiKeySet: false, ...parts,
});

describe('Duet webhook desktop controls', () => {
  it.each([['', true], ['  ', true], ['https://receiver.example/hook', false]] as const)(
    'renders test for saved URL "%s", disabled=%s', (url, disabled) => {
      const cfg = { ...getDefaultSettings().dotsBridge, duetWebhookUrl: url };
      const html = renderToStaticMarkup(React.createElement(DuetWebhookSettings, { cfg, onUpdateSettings() {} }));
      const testButton = html.match(/<button\b[^>]*>Тест webhook<\/button>/)?.[0];
      expect(testButton).toBeDefined();
      expect(testButton!.includes('disabled=""')).toBe(disabled);
      expect(html).toContain('Создать Routine ↗');
      expect(html).toContain('anthropic-version');
      expect(html).toContain('anthropic-beta');
      expect(html).toContain('type="password"');
      expect(html).not.toContain('Открыть сессию');
    }
  );

  const subscription = { id: 's', eventName: 'app.message.created', channel: 'duet', createdAt: '' };
  it.each([
    ['legacy snapshot', {}, false, null],
    ['saved keys without a push transport', { duetTokensCount: 1, duetApiKeySet: true }, false, true],
    ['Dots SSE only', { dotsSseClientsCount: 1 }, false, null],
    ['Duet SSE only', { duetSseClientsCount: 1 }, true, null],
    ['configured webhook only', { duetWebhookConfigured: true }, true, null],
    ['Duet subscription only', { duetSubscriptions: [subscription] }, true, true],
    ['bridge stopped', { running: false, duetWebhookConfigured: true, duetSseClientsCount: 1 }, false, false],
  ] as const)('projects %s without changing login or installation', (_name, fields, push, loggedIn) => {
    const st = status({ ...fields } as Partial<DotsBridgeStatus>);
    const html = renderToStaticMarkup(React.createElement(SettingsModal, { ...props(), dotsStatus: st }));
    expect(html.includes('Push ✓')).toBe(push);
    const engine = Object.assign(Object.create(OrchestratorEngine.prototype), {
      dotsBridge: { getStatus: () => st }, cliStatuses: {}, authQuotas: {},
    });
    engine.syncDotsStatusIntoAgentMaps();
    expect(engine.authQuotas.duet.loggedIn).toBe(loggedIn);
    expect(engine.authQuotas.dots.loggedIn).toBe(st.running ? null : false);
    expect(engine.cliStatuses.duet.installed).toBe(st.running);
    expect(engine.cliStatuses.dots.installed).toBe(st.running);
    expect(engine.cliStatuses.duet.version?.includes('Push ✓') ?? false).toBe(push);
    expect(engine.cliStatuses.dots.version?.includes('SSE') ?? false).toBe((st.dotsSseClientsCount ?? 0) > 0);
  });

  it('invokes the bridge without renderer-supplied credentials, then refreshes the snapshot', async () => {
    const response = { ok: true, status: 201, message: 'fixture' };
    const calls: string[] = [];
    const engine = Object.assign(Object.create(OrchestratorEngine.prototype), {
      dotsBridge: { testDuetWebhook: vi.fn(async () => { calls.push('test'); return response; }) },
      syncDotsStatusIntoAgentMaps() { calls.push('status'); }, emitSnapshot() { calls.push('snapshot'); },
    });
    expect(await engine.testDuetWebhook()).toBe(response);
    expect(engine.dotsBridge.testDuetWebhook).toHaveBeenCalledExactlyOnceWith();
    expect(calls).toEqual(['test', 'status', 'snapshot']);
  });
});
