import { contextBridge, ipcRenderer } from 'electron';
import type {
  AgentId,
  AppSettings,
  AttachmentItem,
  OrchestratorSnapshot,
  StreamEvent,
  MissionMode,
  WorkspaceMode,
} from './orchestrator/types';

const api = {
  mergeQueueAction: (action:'enqueue'|'remove'|'start'|'stop'|'gate'|'approve',value?:number|boolean,head?:string) =>
    ipcRenderer.invoke('cc:merge-queue-action',action,value,head),
  getSnapshot: (): Promise<OrchestratorSnapshot> => ipcRenderer.invoke('cc:get-snapshot'),
  refreshClis: () => ipcRenderer.invoke('cc:refresh-clis'),
  refreshQuotas: () => ipcRenderer.invoke('cc:refresh-quotas'),
  approveReadonlyProject: (path: string) => ipcRenderer.invoke('cc:approve-readonly-project', path),
  updateSettings: (patch: Partial<AppSettings>) => ipcRenderer.invoke('cc:update-settings', patch),
  pickFolder: (): Promise<string | null> => ipcRenderer.invoke('cc:pick-folder'),
  createMission: (params?: {
    title?: string;
    projectPath?: string;
    chiefAgent?: AgentId;
    acceptanceCriteria?: string;
    maxReviewRounds?: number;
    missionMode?: MissionMode;
    workspaceMode?: WorkspaceMode;
  }) => ipcRenderer.invoke('cc:create-mission', params),
  updateMission: (
    missionId: string,
    patch: { title?: string; pinned?: boolean; archived?: boolean; missionMode?: MissionMode }
  ) => ipcRenderer.invoke('cc:update-mission', missionId, patch),
  deleteMission: (missionId: string, cleanupWorktree = true) =>
    ipcRenderer.invoke('cc:delete-mission', missionId, cleanupWorktree),
  sendDirective: (params: {
    missionId?: string;
    text: string;
    chiefAgent?: AgentId;
    acceptanceCriteria?: string;
    maxReviewRounds?: number;
    missionMode?: MissionMode;
    workspaceMode?: WorkspaceMode;
    projectPath?: string;
    attachments?: AttachmentItem[];
  }) => ipcRenderer.invoke('cc:send-directive', params),
  sendDirectMessage: (params: {
    missionId?: string;
    targetAgent: AgentId;
    text: string;
    workspaceMode?: WorkspaceMode;
    projectPath?: string;
    attachments?: AttachmentItem[];
  }) => ipcRenderer.invoke('cc:send-direct-message', params),
  enqueueMessage: (params: {
    missionId: string;
    text: string;
    target: 'chief' | AgentId;
    chiefAgent?: AgentId;
    attachments?: AttachmentItem[];
  }) => ipcRenderer.invoke('cc:enqueue-message', params),
  removeQueuedMessage: (missionId: string, queueId: string) =>
    ipcRenderer.invoke('cc:remove-queued-message', missionId, queueId),
  sendQueuedNow: (missionId: string, queueId: string) =>
    ipcRenderer.invoke('cc:send-queued-now', missionId, queueId),
  updateProjectContext: (
    projectPath: string,
    patch: { instructions?: string; memory?: string }
  ) => ipcRenderer.invoke('cc:update-project-context', projectPath, patch),
  importProjectInstructions: (projectPath: string) =>
    ipcRenderer.invoke('cc:import-project-instructions', projectPath),
  openProjectFile: (missionId: string | undefined, filePath: string) =>
    ipcRenderer.invoke('cc:open-project-file', missionId, filePath),
  preparePreview: (missionId?: string, filePath?: string) =>
    ipcRenderer.invoke('cc:prepare-preview', missionId, filePath),
  captureWebview: (webContentsId: number, label?: string) =>
    ipcRenderer.invoke('cc:capture-webview', webContentsId, label),
  openExternalUrl: (target: string) => ipcRenderer.invoke('cc:open-external-url', target),
  saveAttachment: (payload: {
    name: string;
    mimeType: string;
    base64Data: string;
  }) => ipcRenderer.invoke('cc:save-attachment', payload),
  pickImages: () => ipcRenderer.invoke('cc:pick-images'),
  readAttachmentDataUrl: (filePath: string) =>
    ipcRenderer.invoke('cc:read-attachment-data-url', filePath),
  abortMission: (missionId: string) => ipcRenderer.invoke('cc:abort-mission', missionId),
  abortRun: (runId: string) => ipcRenderer.invoke('cc:abort-run', runId),
  resolveApproval: (approvalId: string, selectedOption: string, comment?: string) =>
    ipcRenderer.invoke('cc:resolve-approval', approvalId, selectedOption, comment),
  getDiff: (missionId: string) => ipcRenderer.invoke('cc:get-diff', missionId),
  mergeWorktree: (missionId: string, commitMessage?: string) =>
    ipcRenderer.invoke('cc:merge-worktree', missionId, commitMessage),
  createPullRequest: (missionId: string, title?: string, body?: string) =>
    ipcRenderer.invoke('cc:create-pr', missionId, title, body),
  discardWorktree: (missionId: string) => ipcRenderer.invoke('cc:discard-worktree', missionId),
  toggleAgyMcp: (enable: boolean) => ipcRenderer.invoke('cc:toggle-agy-mcp', enable),
  openPath: (targetPath: string) => ipcRenderer.invoke('cc:open-path', targetPath),
  openCliLogin: (agent: AgentId) => ipcRenderer.invoke('cc:open-cli-login', agent),
  openRunInCli: (missionId: string, runId: string) =>
    ipcRenderer.invoke('cc:open-run-in-cli', missionId, runId),
  getMissionContext: (missionId: string) =>
    ipcRenderer.invoke('cc:get-mission-context', missionId),
  resetAgentContext: (missionId: string, agent: AgentId) =>
    ipcRenderer.invoke('cc:reset-agent-context', missionId, agent),
  startDotsTunnel: (provider?: 'ngrok' | 'cloudflared' | 'ssh') =>
    ipcRenderer.invoke('cc:start-dots-tunnel', provider),
  stopDotsTunnel: () => ipcRenderer.invoke('cc:stop-dots-tunnel'),
  configureNgrokToken: (token: string) => ipcRenderer.invoke('cc:configure-ngrok-token', token),
  revokeDotsConnections: (scope?: 'all' | 'dots' | 'duet') =>
    ipcRenderer.invoke('cc:revoke-dots-connections', scope),
  testDuetWebhook: () => ipcRenderer.invoke('cc:test-duet-webhook'),
  generateDuetApiKey: () => ipcRenderer.invoke('cc:generate-duet-api-key'),
  revokeDuetApiKey: () => ipcRenderer.invoke('cc:revoke-duet-api-key'),

  onSnapshot: (callback: (snapshot: OrchestratorSnapshot) => void) => {
    const handler = (_ev: Electron.IpcRendererEvent, snapshot: OrchestratorSnapshot) =>
      callback(snapshot);
    ipcRenderer.on('cc:snapshot', handler);
    return () => ipcRenderer.removeListener('cc:snapshot', handler);
  },

  onStream: (callback: (event: StreamEvent) => void) => {
    const handler = (_ev: Electron.IpcRendererEvent, event: StreamEvent) => callback(event);
    ipcRenderer.on('cc:stream', handler);
    return () => ipcRenderer.removeListener('cc:stream', handler);
  },

  onFocusMission: (callback: (missionId: string) => void) => {
    const handler = (_ev: Electron.IpcRendererEvent, missionId: string) => callback(missionId);
    ipcRenderer.on('cc:focus-mission', handler);
    return () => ipcRenderer.removeListener('cc:focus-mission', handler);
  },

  onZoomChanged: (callback: (zoom: number) => void) => {
    const handler = (_ev: Electron.IpcRendererEvent, zoom: number) => callback(zoom);
    ipcRenderer.on('cc:zoom-changed', handler);
    return () => ipcRenderer.removeListener('cc:zoom-changed', handler);
  },

  onPreviewFilesChanged: (callback: (changedFile: string) => void) => {
    const handler = (_ev: Electron.IpcRendererEvent, changedFile: string) => callback(changedFile);
    ipcRenderer.on('cc:preview-files-changed', handler);
    return () => ipcRenderer.removeListener('cc:preview-files-changed', handler);
  },

  onOpenPreview: (
    callback: (payload: {
      url: string;
      baseUrl: string;
      rootDir: string;
      htmlFiles: string[];
    }) => void
  ) => {
    const handler = (
      _ev: Electron.IpcRendererEvent,
      payload: { url: string; baseUrl: string; rootDir: string; htmlFiles: string[] }
    ) => callback(payload);
    ipcRenderer.on('cc:open-preview', handler);
    return () => ipcRenderer.removeListener('cc:open-preview', handler);
  },
};

contextBridge.exposeInMainWorld('commandCenter', api);
