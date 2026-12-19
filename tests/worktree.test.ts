import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createMissionWorktree,
  getWorktreeDiff,
  mergeWorktreeToProject,
  removeMissionWorktree,
} from '../electron/orchestrator/worktree';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

describe('Git worktree safe merge and conflict rollback', () => {
  let repoDir: string;
  let createdWorktreePath: string | undefined;
  let createdBranch: string | undefined;

  beforeEach(() => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-git-test-'));
    git(repoDir, ['init', '-b', 'main']);
    git(repoDir, ['config', 'user.email', 'test@acc.local']);
    git(repoDir, ['config', 'user.name', 'ACC Test']);
    fs.writeFileSync(path.join(repoDir, 'app.txt'), 'line 1\nline 2\n', 'utf8');
    git(repoDir, ['add', '-A']);
    git(repoDir, ['commit', '-m', 'init']);
  });

  afterEach(async () => {
    if (createdWorktreePath) {
      await removeMissionWorktree(repoDir, createdWorktreePath, createdBranch);
      createdWorktreePath = undefined;
      createdBranch = undefined;
    }
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it('excludes later main commits from both an untouched and a changed mission', async () => {
    const wt = await createMissionWorktree(repoDir, 'm_diffbase');
    createdWorktreePath = wt.worktreePath;
    createdBranch = wt.branch;
    expect(wt.fallbackDirect).toBeFalsy();
    fs.writeFileSync(path.join(repoDir, 'upstream.txt'), 'upstream only\n');
    fs.appendFileSync(path.join(repoDir, 'app.txt'), 'only on main\n');
    git(repoDir, ['add', '-A']);
    git(repoDir, ['commit', '-m', 'advance main']);
    const readDiff = () => getWorktreeDiff(repoDir, wt.worktreePath, wt.branch);
    expect(await readDiff()).toMatchObject({ changedFiles: [], diff: '', canMerge: false });

    fs.writeFileSync(path.join(wt.worktreePath, 'mission.txt'), 'committed here\n');
    git(wt.worktreePath, ['add', 'mission.txt']);
    git(wt.worktreePath, ['commit', '-m', 'mission change']);
    fs.appendFileSync(path.join(wt.worktreePath, 'app.txt'), 'unstaged here\n');
    const diff = await readDiff();
    expect(diff.changedFiles.sort()).toEqual(['app.txt', 'mission.txt']);
    expect(diff.canMerge).toBe(true);
    expect(diff.diff).toContain('+committed here');
    expect(diff.diff).toContain('+unstaged here');
    expect(diff.diff).not.toContain('upstream');
    expect(diff.diff).not.toContain('only on main');
  });

  it('blocks merge safely when main repo has uncommitted changes', async () => {
    const wt = await createMissionWorktree(repoDir, 'm_dirty1234');
    createdWorktreePath = wt.worktreePath;
    createdBranch = wt.branch;
    expect(wt.fallbackDirect).toBeFalsy();

    fs.writeFileSync(path.join(wt.worktreePath, 'feature.txt'), 'new feature\n', 'utf8');
    // Dirty the main repository
    fs.writeFileSync(path.join(repoDir, 'uncommitted.txt'), 'wip\n', 'utf8');

    const res = await mergeWorktreeToProject(repoDir, wt.worktreePath, wt.branch, 'Add feature');
    expect(res.ok).toBe(false);
    expect(res.dirtyFiles).toContain('uncommitted.txt');
  });

  it('merges cleanly into main branch when clean and computes diff beforehand', async () => {
    const wt = await createMissionWorktree(repoDir, 'm_clean5678');
    createdWorktreePath = wt.worktreePath;
    createdBranch = wt.branch;

    fs.writeFileSync(path.join(wt.worktreePath, 'hello.txt'), 'hello world\n', 'utf8');
    const diff = await getWorktreeDiff(repoDir, wt.worktreePath, wt.branch);
    expect(diff.isGitRepo).toBe(true);
    expect(diff.canMerge).toBe(true);
    expect(diff.changedFiles).toContain('hello.txt');

    const res = await mergeWorktreeToProject(repoDir, wt.worktreePath, wt.branch, 'Add hello');
    expect(res.ok).toBe(true);
    expect(
      fs.readFileSync(path.join(repoDir, 'hello.txt'), 'utf8').replace(/\r\n/g, '\n')
    ).toBe('hello world\n');
  });

  it('auto-aborts conflicting merges and reports conflictFiles without leaving MERGING state', async () => {
    const wt = await createMissionWorktree(repoDir, 'm_conflict99');
    createdWorktreePath = wt.worktreePath;
    createdBranch = wt.branch;

    // Conflicting edit in worktree
    fs.writeFileSync(path.join(wt.worktreePath, 'app.txt'), 'worktree change\nline 2\n', 'utf8');
    // Conflicting commit in main repo
    fs.writeFileSync(path.join(repoDir, 'app.txt'), 'main change\nline 2\n', 'utf8');
    git(repoDir, ['add', '-A']);
    git(repoDir, ['commit', '-m', 'main edit']);

    const res = await mergeWorktreeToProject(repoDir, wt.worktreePath, wt.branch, 'WT edit');
    expect(res.ok).toBe(false);
    expect(res.conflictFiles).toContain('app.txt');
    // Verify main repo was cleanly aborted and is NOT stuck in MERGING state
    expect(fs.existsSync(path.join(repoDir, '.git', 'MERGE_HEAD'))).toBe(false);
    expect(
      fs.readFileSync(path.join(repoDir, 'app.txt'), 'utf8').replace(/\r\n/g, '\n')
    ).toBe('main change\nline 2\n');
  });
});
