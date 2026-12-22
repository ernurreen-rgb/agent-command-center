// With jsdom@26.1.0 installed outside the checkout, set NODE_PATH to that node_modules and run:
// npx vitest run --config tests/duetWebhookSettings.smoke.config.mjs
import { createRequire } from 'node:module';
import { expect, it, vi } from 'vitest';
import React, { act } from 'react';
import { getDefaultSettings } from '../electron/orchestrator/store';

it('uses the actual Settings → Ключ / Webhook controls; only the desktop IPC is simulated', async () => {
  const { JSDOM } = createRequire(import.meta.url)('jsdom');
  const dom = new JSDOM('<div id="root"></div>', { url: 'https://desktop.example/' });
  const win = dom.window;
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', win.document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const { createRoot } = await import('react-dom/client');
  const { SettingsModal } = await import('../src/components/SettingsModal');
  const root = createRoot(win.document.querySelector('#root')!);
  let answer!: (v: { ok: boolean; message: string; status?: number; sessionUrl?: string }) => void;
  const test = vi.fn(() => new Promise(resolve => { answer = resolve; }));
  const open = vi.fn(async () => ({ ok: true }));
  win.commandCenter = { testDuetWebhook: test, openExternalUrl: open };
  const settings = getDefaultSettings();
  settings.dotsBridge.enabled = true;
  const updates = vi.fn();
  const props = { settings, cliStatuses: Object.fromEntries(Object.keys(settings.agents).map(id => [id, { id, name: id, installed: false }])),
    availableModels: Object.fromEntries(Object.keys(settings.agents).map(id => [id, []])),
    onUpdateSettings: updates, bridgePort: 0, agyMcpConnected: false, onClose() {}, onOpenMergeQueue() {},
    onRefreshClis: async () => {}, onToggleAgyMcp: async () => ({ ok: true, message: '' }) } as React.ComponentProps<typeof SettingsModal>;
  const render = () => act(async () => { root.render(React.createElement(SettingsModal, props)); });
  const button = (label: string) => [...win.document.querySelectorAll('button')].find((b: HTMLButtonElement) => b.textContent?.trim() === label) as HTMLButtonElement | undefined;
  const click = (label: string) => act(async () => { const b = button(label); expect(b).toBeDefined(); b!.click(); });
  const edit = (label: string, value: string) => act(async () => {
    const el = win.document.querySelector('input[aria-label="' + label + '"]');
    Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new win.Event('input', { bubbles: true }));
  });
  const ack = async () => { settings.dotsBridge = updates.mock.lastCall![0].dotsBridge; await render(); };
  const urlLabel = 'URL webhook Duet', tokenLabel = 'Токен webhook Duet', testLabel = 'Тест webhook';
  const session = 'https://claude.ai/code/synthetic-session', result = 'Принято (HTTP 201)';
  try {
    await render();
    await click('Ключ / Webhook');
    expect(button(testLabel)?.disabled).toBe(true);
    expect(win.document.body.textContent).toContain('Уведомлять о завершении миссии');
    await click('Создать Routine ↗');
    expect(open).toHaveBeenCalledExactlyOnceWith('https://claude.ai/code/routines');
    await edit(urlLabel, 'https://receiver.example/fixture');
    expect(button(testLabel)?.disabled).toBe(true);
    await ack();
    expect(button(testLabel)?.disabled).toBe(false);
    await click(testLabel);
    expect(button('Проверка…')?.disabled).toBe(true);
    await click('Проверка…');
    expect(test).toHaveBeenCalledExactlyOnceWith();
    await edit(tokenLabel, 'fixture-new-token');
    await ack();
    await act(async () => answer({ ok: true, message: 'STALE-TOKEN', sessionUrl: session }));
    expect(win.document.body.textContent).not.toContain('STALE-TOKEN');
    expect(button('Открыть сессию ↗')).toBeUndefined();
    await click(testLabel);
    await edit(urlLabel, 'https://receiver.example/replacement');
    await ack();
    await act(async () => answer({ ok: true, message: 'STALE-URL', sessionUrl: session }));
    expect(win.document.body.textContent).not.toContain('STALE-URL');
    await click(testLabel);
    await act(async () => answer({ ok: true, status: 201, message: result, sessionUrl: session }));
    expect(win.document.body.textContent).toContain(result);
    expect(open).toHaveBeenCalledTimes(1); // no automatic navigation
    await click('Открыть сессию ↗');
    expect(open).toHaveBeenLastCalledWith(session);
    // A config refresh not initiated by the input also invalidates old feedback.
    settings.dotsBridge = { ...settings.dotsBridge, duetWebhookToken: 'fixture-external' };
    await render();
    expect(win.document.body.textContent).not.toContain(result);
    expect(button('Открыть сессию ↗')).toBeUndefined();
    await click(testLabel);
    await act(async () => answer({ ok: true, message: 'Accepted', sessionUrl: 'file:///synthetic/session' }));
    expect(button('Открыть сессию ↗')).toBeUndefined();
    await click(testLabel);
    await act(async () => answer({ ok: false, message: 'Ошибка HTTP 401', sessionUrl: session }));
    expect(win.document.body.textContent).toContain('Ошибка HTTP 401');
    expect(button('Открыть сессию ↗')).toBeUndefined();
    expect(open).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    vi.unstubAllGlobals();
  }
});
