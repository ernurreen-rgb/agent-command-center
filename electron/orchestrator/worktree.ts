import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { WorktreeDiffInfo, WorktreeMergeResult, WorktreePrResult } from './types';

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync('git', args, {
    cwd,
    timeout: 20000,
    maxBuffer: 10 * 1024 * 1024,
    windowsHide: true,
  });
}

async function runGh(cwd: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync('gh', args, {
    cwd,
    timeout: 30000,
    maxBuffer: 4 * 1024 * 1024,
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

/** Deterministic slot ACC reserved when creating a mission's worktree; not the current branch. */
export function missionWorktreeLocation(projectPath:string,missionId:string) {
  const shortId=missionId.replace(/[^a-zA-Z0-9]/g,'').slice(0,8).toLowerCase();
  const repoName=path.basename(projectPath).replace(/[^a-zA-Z0-9_-]/g,'_');
  const root=path.join(os.homedir(),'.agent-command-center','worktrees');
  const tag=crypto.createHash('sha1').update(path.resolve(projectPath).toLowerCase()).digest('hex').slice(0,6);
  return {branch:'cc/mission-'+shortId,legacyPath:path.join(root,repoName,'mission-'+shortId),
    worktreePath:path.join(root,repoName+'-'+tag,'mission-'+shortId)};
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

  const {branch,legacyPath,worktreePath}=missionWorktreeLocation(projectPath,missionId);
  if (fs.existsSync(legacyPath)) throw new Error('Existing legacy worktree path; refusing to adopt it.');
  fs.mkdirSync(path.dirname(worktreePath), {recursive:true});

  if (fs.existsSync(worktreePath)) {
    throw new Error('Existing worktree path; refusing to adopt it.');
  }
  // A successful -b creates both objects. Never adopt a pre-existing branch
  // or silently switch to the project checkout on a name collision.
  await runGit(projectPath, ['worktree', 'add', '-b', branch, worktreePath, 'HEAD']);
  return { worktreePath, branch };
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
    // -z preserves leading spaces in status codes and unusual characters in file names.
    const { stdout } = await runGit(cwd, ['status', '--porcelain', '-z', '--no-renames']);
    statusLines = stdout.split('\0').filter(Boolean).map((entry) => entry.slice(3));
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
      // Compare our working tree (including staged/unstaged edits) with its fork point,
      // not with unrelated changes subsequently committed in the project checkout.
      let comparison = baseSha;
      try {
        comparison = (await runGit(cwd, ['merge-base', baseSha, 'HEAD'])).stdout.trim() || baseSha;
      } catch {
        // Unrelated histories have no merge base; preserve the previous comparison.
      }
      const { stdout: namesOut } = await runGit(cwd, ['diff', '--name-only', '-z', comparison]);
      committedFiles = namesOut.split('\0').filter(Boolean);
      const { stdout: diffOut } = await runGit(cwd, ['diff', comparison]);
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

  let hasOriginRemote = false;
  if (isSeparateWorktree) {
    try {
      const { stdout: remoteOut } = await runGit(projectPath, ['remote', 'get-url', 'origin']);
      hasOriginRemote = remoteOut.trim().length > 0;
    } catch {
      hasOriginRemote = false;
    }
  }

  return {
    isGitRepo: true,
    branch,
    baseBranch,
    worktreePath: cwd,
    changedFiles,
    diff: diffText,
    canMerge: isSeparateWorktree && changedFiles.length > 0,
    canCreatePr: isSeparateWorktree && changedFiles.length > 0 && hasOriginRemote,
  };
}

export async function mergeWorktreeToProject(
  projectPath: string,
  worktreePath: string,
  worktreeBranch: string,
  commitMessage: string
): Promise<WorktreeMergeResult> {
  if (!fs.existsSync(worktreePath)) {
    return { ok: false, message: 'Папка worktree больше не существует.' };
  }

  try {
    // Safety check: refuse to merge into a dirty main working tree (protects uncommitted work)
    const { stdout: mainStatus } = await runGit(projectPath, ['status', '--porcelain']);
    const dirtyFiles = mainStatus
      .split(/\r?\n/)
      .map((l) => l.trimEnd())
      .filter(Boolean)
      .map((l) => l.slice(3).trim());
    if (dirtyFiles.length > 0) {
      return {
        ok: false,
        message: `В основной папке проекта есть незакоммиченные изменения (${dirtyFiles.length}). Закоммитьте или уберите их перед слиянием.`,
        dirtyFiles,
      };
    }

    const targetBranch = await getCurrentBranch(projectPath);
    if (targetBranch === 'HEAD') {
      return {
        ok: false,
        message: 'Основной репозиторий находится в состоянии detached HEAD — переключитесь на ветку перед слиянием.',
      };
    }

    // Stage & commit uncommitted changes inside the worktree first
    const { stdout: status } = await runGit(worktreePath, ['status', '--porcelain']);
    if (status.trim()) {
      await runGit(worktreePath, ['add', '-A']);
      await runGit(worktreePath, [
        'commit',
        '-m',
        commitMessage || `Agent Command Center: ${worktreeBranch}`,
      ]);
    }

    // Merge worktree branch into main repo's current branch
    try {
      const { stdout: mergeOut } = await runGit(projectPath, [
        'merge',
        '--no-ff',
        worktreeBranch,
        '-m',
        `Merge ${worktreeBranch} via Agent Command Center`,
      ]);

      return {
        ok: true,
        targetBranch,
        message: mergeOut.trim() || `Ветка ${worktreeBranch} успешно влита в ${targetBranch}.`,
      };
    } catch (mergeErr) {
      let conflictFiles: string[] = [];
      try {
        const { stdout: cfOut } = await runGit(projectPath, [
          'diff',
          '--name-only',
          '--diff-filter=U',
        ]);
        conflictFiles = cfOut
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
      } catch {
        // ignore
      }

      // Always abort failed merge so the main repository never stays stuck in MERGING state
      try {
        await runGit(projectPath, ['merge', '--abort']);
      } catch {
        // ignore if merge hadn't started
      }

      if (conflictFiles.length > 0) {
        return {
          ok: false,
          targetBranch,
          conflictFiles,
          message: `Конфликт слияния с веткой ${targetBranch} (${conflictFiles.length} файл(ов)). Слияние автоматически отменено (git merge --abort), репозиторий не повреждён.`,
        };
      }

      return {
        ok: false,
        targetBranch,
        message: mergeErr instanceof Error ? mergeErr.message : String(mergeErr),
      };
    }
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function createWorktreePullRequest(
  projectPath: string,
  worktreePath: string,
  worktreeBranch: string,
  title: string,
  body?: string
): Promise<WorktreePrResult> {
  if (!fs.existsSync(worktreePath)) {
    return { ok: false, message: 'Папка worktree больше не существует.' };
  }

  try {
    const baseBranch = await getCurrentBranch(projectPath);
    const { stdout: status } = await runGit(worktreePath, ['status', '--porcelain']);
    if (status.trim()) {
      await runGit(worktreePath, ['add', '-A']);
      await runGit(worktreePath, ['commit', '-m', title || `Agent Command Center: ${worktreeBranch}`]);
    }

    await runGit(worktreePath, ['push', '-u', 'origin', worktreeBranch]);

    const prArgs = [
      'pr',
      'create',
      '--head',
      worktreeBranch,
      '--title',
      title || `Command Center: ${worktreeBranch}`,
      '--body',
      body || `Создано автоматически из Agent Command Center (ветка \`${worktreeBranch}\`).`,
    ];
    if (baseBranch && baseBranch !== 'HEAD' && baseBranch !== worktreeBranch) {
      prArgs.push('--base', baseBranch);
    }

    const { stdout: ghOut } = await runGh(worktreePath, prArgs);
    const urlMatch = ghOut.match(/https:\/\/github\.com\/\S+/i);
    const prUrl = urlMatch ? urlMatch[0].trim() : undefined;
    return {
      ok: true,
      url: prUrl,
      message: prUrl ? `Pull Request создан: ${prUrl}` : ghOut.trim() || 'Pull Request создан.',
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('ENOENT')) {
      return {
        ok: false,
        message: 'GitHub CLI (gh) не установлен. Установите gh и выполните gh auth login.',
      };
    }
    return { ok: false, message: msg };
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

  if (!worktreeBranch || !/^cc\/mission-[a-z0-9]+$/.test(worktreeBranch)) {
    return { ok: false, message: 'Cannot verify the mission branch; worktree retained.' };
  }
  try {
    // Validate registration and current branch; never recursively delete a
    // replacement directory, force removal, or prune unrelated worktrees.
    const entries = (await runGit(projectPath, ['worktree', 'list', '--porcelain', '-z'])).stdout.split('\0\0');
    const sameDirectory = (a: string, b: string) => {
      try {
        // Git for Windows can report a long mixed-case path for an 8.3 TEMP
        // directory. Compare actual directory identities, not printed spellings.
        if (path.relative(fs.realpathSync.native(a), fs.realpathSync.native(b)) === '') return true;
        const x = fs.statSync(a, {bigint:true}), y = fs.statSync(b, {bigint:true});
        return x.isDirectory() && y.isDirectory() && x.ino > 0n && x.ino === y.ino && x.dev === y.dev;
      } catch { return false; }
    };
    const registered = entries.map(entry => entry.split('\0')).find(([dir, ...fields]) =>
      dir.startsWith('worktree ') && fields.includes('branch refs/heads/' + worktreeBranch) &&
      sameDirectory(dir.slice(9), worktreePath))?.[0].slice(9);
    if (!registered || sameDirectory(projectPath, worktreePath)) {
      return { ok: false, message: 'Worktree registration changed; nothing removed.' };
    }
    // Even non-forced removal may drop ignored files. Retain these too.
    if ((await runGit(worktreePath, ['status', '--porcelain', '--ignored', '--untracked-files=all'])).stdout) {
      return { ok: false, message: 'Worktree has local files or changes; nothing removed.' };
    }
    await runGit(projectPath, ['worktree', 'remove', registered]);
    try {
      await runGit(projectPath, ['branch', '-d', worktreeBranch]);
    } catch {
      return { ok: true, message: 'Worktree removed; Git retained the branch.' };
    }
    return { ok: true, message: 'Worktree removed.' };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}
