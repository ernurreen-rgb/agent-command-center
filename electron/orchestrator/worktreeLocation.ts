import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

/** The exact managed location shared by creation and optional read-only permission inheritance. */
export function missionWorktreeLocation(project: string, missionId: string, home = os.homedir()) {
  const shortId = missionId
    .replace(/[^a-zA-Z0-9]/g, '')
    .slice(0, 8)
    .toLowerCase();
  const repoName = path.basename(project).replace(/[^a-zA-Z0-9_-]/g, '_');
  const root = path.join(home, '.agent-command-center', 'worktrees');
  const folder = 'mission-' + shortId;
  const repoHash = createHash('sha1').update(path.resolve(project).toLowerCase()).digest('hex').slice(0, 6);
  return {
    managed: path.join(root, repoName + '-' + repoHash, folder),
    legacy: path.join(root, repoName, folder),
    branch: 'cc/' + folder,
  };
}
