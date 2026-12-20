/** Durable single-task lease. Only opaque fingerprints, never bearer or webhook secrets. */
export const WORKER_SCOPE = 'acc:standalone-worker';
export const WORKER_TOOLS = ['get_connection_status', 'get_pending_tasks', 'report_task_progress', 'reply_to_task'];
export const CLAIM_MS = 5 * 60_000, WORK_MS = 60 * 60_000;
export const WAKE_DELAYS = [2_000, 10_000] as const; // initial hint + two bounded retries
export interface StandaloneLease {
  taskId: string;
  owner: string;
  worker: string;
  request: string;
  content: string;
  phase: 'pending' | 'claimed' | 'completed' | 'failed' | 'aborted';
  deadline: number;
  wakeAttempts: number;
  nextWake: number;
  receipt?: string;
  reason?: string;
}
export const activeLease = (s?: StandaloneLease) => s?.phase === 'pending' || s?.phase === 'claimed';
