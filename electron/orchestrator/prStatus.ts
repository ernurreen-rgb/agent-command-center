import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { redactSecrets } from './driveSync';
import { shortPublic } from './missionNotice';

const exec = promisify(execFile);
const OWNER = 'ernurreen-rgb';
const PR = 'query($name:String!,$number:Int!){repository(owner:"ernurreen-rgb",name:$name){nameWithOwner pullRequest(number:$number){headRefOid mergeable reviewDecision}}}';
const FIELDS = '{total_count,check_runs:[.check_runs[]|{id,name,status,conclusion}]}';
const MAX_PAGES = 3;
type Reader = (argv: string[]) => Promise<unknown>;

// gh uses the desktop's existing github.com session. Neither the MCP caller nor ACC
// needs to obtain a token. No login, scope upgrades, user-provided queries, or shell.
export const readWithGh: Reader = async (argv) => {
  const { stdout } = await exec('gh', ['api', '--hostname', 'github.com', ...argv], {
    shell: false, windowsHide: true, timeout: 10_000, maxBuffer: 512 * 1024,
    env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_DEBUG: '', GH_NO_UPDATE_NOTIFIER: '1' },
  });
  return JSON.parse(stdout);
};

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error();
  return value as Record<string, unknown>;
}
function enumString(v: unknown, values: readonly string[]): string {
  if (typeof v !== 'string' || !values.includes(v)) throw Error();
  return v;
}
const states = ['queued', 'in_progress', 'completed', 'waiting', 'requested', 'pending'];
const conclusions = ['success', 'failure', 'neutral', 'cancelled', 'skipped', 'timed_out', 'action_required', 'stale', 'startup_failure'];

export const prStatusTool = {
  name: 'get_pr_status',
  description: 'Read head SHA, mergeability, review decision and latest check runs for a GitHub PR. Only ernurreen-rgb repositories.',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: { type: 'object', additionalProperties: false, required: ['repo', 'pr_number'],
    properties: { repo: { type: 'string', description: 'ernurreen-rgb/repository' }, pr_number: { type: 'integer', minimum: 1, maximum: 2147483647 } } },
};

export function createPrStatusReader(read: Reader = readWithGh, clean = redactSecrets) {
  let active = 0;
  return async (args: Record<string, unknown>) => {
    const repo = typeof args?.repo === 'string' ? args.repo : '';
    const number = args?.pr_number;
    const parts = repo.split('/');
    if (parts.length !== 2 || parts[0].toLowerCase() !== OWNER || !parts[1] || parts[1].length > 100 ||
        /[^a-zA-Z0-9_.-]/.test(parts[1]) || /^\.{1,2}$/.test(parts[1]) ||
        typeof number !== 'number' || !Number.isInteger(number) || number <= 0 || number > 2147483647 ||
        Object.keys(args).some(k => k !== 'repo' && k !== 'pr_number')) {
      return { ok: false, error: 'Expected an ernurreen-rgb/repository and a positive integer PR number.' };
    }
    if (active >= 2) return { ok: false, error: 'PR status lookup is busy. Try again shortly.' };
    active++;
    try {
      const response = record(await read(['graphql', '-f', 'query=' + PR, '-f', 'name=' + parts[1], '-F', 'number=' + number]));
      if (response.errors) throw Error();
      const repository = record(record(response.data).repository);
      // A repository transfer or rename must not expand the owner allowlist.
      if (typeof repository.nameWithOwner !== 'string' || repository.nameWithOwner.toLowerCase() !== repo.toLowerCase()) throw Error();
      const pr = record(repository.pullRequest), head = pr.headRefOid;
      if (typeof head !== 'string' || head.length !== 40 || /[^0-9a-f]/i.test(head)) throw Error();
      const mergeable = enumString(pr.mergeable, ['MERGEABLE', 'CONFLICTING', 'UNKNOWN']);
      const review = pr.reviewDecision === null ? null : enumString(pr.reviewDecision, ['APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED']);
      const check_runs = [];
      let truncated = false;
      for (let page = 1; page <= MAX_PAGES; page++) {
        const batch = record(await read(['--method', 'GET', 'repos/' + repo + '/commits/' + head + '/check-runs?filter=latest&per_page=100&page=' + page, '--jq', FIELDS]));
        if (!Number.isSafeInteger(batch.total_count) || Number(batch.total_count) < 0 || !Array.isArray(batch.check_runs) || batch.check_runs.length > 100) throw Error();
        for (const item of batch.check_runs) {
          const run = record(item);
          if (!Number.isSafeInteger(run.id) || Number(run.id) <= 0 || typeof run.name !== 'string') throw Error();
          check_runs.push({ name: shortPublic(run.name, 160, clean), status: enumString(run.status, states),
            conclusion: run.conclusion === null ? null : enumString(run.conclusion, conclusions),
            url: 'https://github.com/' + repo + '/runs/' + run.id });
        }
        truncated = check_runs.length < Number(batch.total_count);
        if (!truncated || batch.check_runs.length < 100) break;
      }
      return { ok: true, repo, pr_number: number, head_sha: head, mergeable, review_state: review, check_runs, truncated };
    } catch {
      // CLI exceptions may include argv, stdout/stderr or credential diagnostics.
      return { ok: false, error: 'PR status unavailable. Verify the PR and existing github.com read access on the PC.' };
    } finally { active--; }
  };
}
