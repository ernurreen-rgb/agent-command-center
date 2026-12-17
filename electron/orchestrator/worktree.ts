import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { WorktreeDiffInfo } from './types';

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync('git', args, {
    cwd,
    timeout: 20000,
    maxBuffer: 10 * 1024 * 1024,
    windowsHide: true,
  });
}

export async function isGitRepository(dir: string): Promise<boolean> {
  if (!dir || !fs.existsSync(dir)) return false;
  try {
    const { stdout } = await runGit(dir, ['rev-parse', '--is-inside-work-tree']);
    return stdout.trim() === 'true';
  } catch {
    return false;
  }
}

export async function getCurrentBranch(dir: string): Promise<string> {
  try {
    const { stdout } = await runGit(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
    return stdout.trim() || 'HEAD';
  } catch {
    return 'HEAD';
  }
}

export async function createMissionWorktree(
  projectPath: string,
  missionId: string
): Promise<{ worktreePath: string; branch: string; fallbackDirect?: boolean; reason?: string }> {
  const isRepo = await isGitRepository(projectPath);
  if (!isRepo) {
    return {
      worktreePath: projectPath,
      branch: '',
      fallbackDirect: true,
      reason: 'Selected folder is not a Git repository; running directly in project folder.',
    };
  }

  const shortId = missionId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8).toLowerCase();
  const branch = `cc/mission-${shortId}`;
  const repoName = path.basename(projectPath).replace(/[^a-zA-Z0-9_-]/g, '_');
  const worktreesRoot = path.join(os.homedir(), '.agent-command-center', 'worktrees', repoName);
  fs.mkdirSync(worktreesRoot, { recursive: true });

  const worktreePath = path.join(worktreesRoot, `mission-${shortId}`);

  if (fs.existsSync(worktreePath)) {
    return { worktreePath, branch };
  }

  try {
    await runGit(projectPath, ['worktree', 'add', '-b', branch, worktreePath, 'HEAD']);
    return { worktreePath, branch };
  } catch (err) {
    // Branch might already exist — try attaching it
    try {
      await runGit(projectPath, ['worktree', 'add', worktreePath, branch]);
      return { worktreePath, branch };
    } catch {
      return {
        worktreePath: projectPath,
        branch: '',
        fallbackDirect: true,
        reason: `Could not create worktree (${err instanceof Error ? err.message : String(err)}); falling back to direct folder.`,
      };
    }
  }
}

export async function getWorktreeDiff(
  projectPath: string,
  targetPath: string,
  worktreeBranch?: string
): Promise<WorktreeDiffInfo> {
  const cwd = targetPath && fs.existsSync(targetPath) ? targetPath : projectPath;
  const isRepo = await isGitRepository(cwd);
  if (!isRepo) {
    return {
      isGitRepo: false,
      worktreePath: cwd,
      changedFiles: [],
      diff: '',
      canMerge: false,
    };
  }

  const branch = await getCurrentBranch(cwd);
  const baseBranch = await getCurrentBranch(projectPath);

  let statusLines: string[] = [];
  try {
    const { stdout } = await runGit(cwd, ['status', '--porcelain']);
    statusLines = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => l.slice(3).trim());
  } catch {
    statusLines = [];
  }

  // Also check committed files relative to main project HEAD if inside a worktree
  let committedFiles: string[] = [];
  let diffText = '';
  try {
    if (worktreeBranch && path.resolve(cwd) !== path.resolve(projectPath)) {
      const { stdout: baseShaOut } = await runGit(projectPath, ['rev-parse', 'HEAD']);
      const baseSha = baseShaOut.trim();
      const { stdout: namesOut } = await runGit(cwd, ['diff', '--name-only', baseSha]);
      committedFiles = namesOut
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const { stdout: diffOut } = await runGit(cwd, ['diff', baseSha]);
      diffText = diffOut;
    } else {
      const { stdout: diffOut } = await runGit(cwd, ['diff', 'HEAD']);
      diffText = diffOut;
    }
  } catch {
    try {
      const { stdout: diffOut } = await runGit(cwd, ['diff']);
      diffText = diffOut;
    } catch {
      diffText = '';
    }
  }

  // Include untracked files preview if any
  const changedFiles = Array.from(new Set([...committedFiles, ...statusLines]));
  if (changedFiles.length > 0 && !diffText.trim()) {
    diffText = `Untracked / pending files:\n${changedFiles.map((f) => `+ ${f}`).join('\n')}`;
  }

  // Cap diff at 80KB for UI snappiness
  if (diffText.length > 80_000) {
    diffText = `${diffText.slice(0, 80_000)}\n\n... [Diff truncated at 80KB]`;
  }

  const isSeparateWorktree =
    Boolean(worktreeBranch) && path.resolve(cwd) !== path.resolve(projectPath);

  return {
    isGitRepo: true,
    branch,
    baseBranch,
    worktreePath: cwd,
    changedFiles,
    diff: diffText,
    canMerge: isSeparateWorktree && changedFiles.length > 0,
  };
}

export async function mergeWorktreeToProject(
  projectPath: string,
  worktreePath: string,
  worktreeBranch: string,
  commitMessage: string
): Promise<{ ok: boolean; message: string }> {
  if (!fs.existsSync(worktreePath)) {
    return { ok: false, message: 'Worktree folder no longer exists.' };
  }

  try {
    // Stage & commit uncommitted changes inside the worktree first
    const { stdout: status } = await runGit(worktreePath, ['status', '--porcelain']);
    if (status.trim()) {
      await runGit(worktreePath, ['add', '-A']);
      await runGit(worktreePath, ['commit', '-m', commitMessage || `Agent Command Center: ${worktreeBranch}`]);
    }

    // Merge worktree branch into main repo's current branch
    const { stdout: mergeOut } = await runGit(projectPath, [
      'merge',
      '--no-ff',
      worktreeBranch,
      '-m',
      `Merge ${worktreeBranch} via Agent Command Center`,
    ]);

    return {
      ok: true,
      message: mergeOut.trim() || `Merged ${worktreeBranch} successfully.`,
    };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function removeMissionWorktree(
  projectPath: string,
  worktreePath?: string,
  worktreeBranch?: string
): Promise<{ ok: boolean; message: string }> {
  if (!worktreePath || path.resolve(worktreePath) === path.resolve(projectPath)) {
    return { ok: true, message: 'No separate worktree to remove.' };
  }

  try {
    await runGit(projectPath, ['worktree', 'remove', '--force', worktreePath]);
  } catch {
    try {
      fs.rmSync(worktreePath, { recursive: true, force: true });
      await runGit(projectPath, ['worktree', 'prune']);
    } catch {
      // Best effort cleanup
    }
  }

  if (worktreeBranch) {
    try {
      await runGit(projectPath, ['branch', '-D', worktreeBranch]);
    } catch {
      // Branch may already be merged or absent
    }
  }

  return { ok: true, message: 'Worktree removed.' };
}
