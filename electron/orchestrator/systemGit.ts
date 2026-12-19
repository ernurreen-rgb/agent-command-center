import path from 'node:path';
import os from 'node:os';
import { isAbsoluteLocalSyntax } from './localVolume';
import { inside, localPath, reject, type ProjectRoot } from './projectReadonlyPaths';

export function gitCandidates(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  excluded: readonly string[] = []
) {
  if (platform !== 'win32')
    return ['/usr/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git'].filter(
      (p) => !excluded.some((d) => d && (p === d || p.startsWith(d + '/')))
    );
  const w = path.win32;
  const get = (name: string) =>
    Object.entries(env).find(([n]) => n.toLowerCase() === name.toLowerCase())?.[1];
  const fixed = [
    get('ProgramW6432'),
    get('ProgramFiles'),
    get('ProgramFiles(x86)'),
    'C:\\Program Files',
  ].filter((p): p is string => !!p && isAbsoluteLocalSyntax(p, 'win32'));
  const local = get('LocalAppData');
  const candidates = fixed.map((p) => w.join(p, 'Git', 'cmd', 'git.exe'));
  if (local && isAbsoluteLocalSyntax(local, 'win32'))
    candidates.push(w.join(local, 'Programs', 'Git', 'cmd', 'git.exe'));
  // Use the desktop process PATH only. Do not ask "where" to search the current working directory.
  for (const entry of (get('PATH') ?? '').split(';').slice(0, 128)) {
    const d = entry.trim().replace(/^"([^"]+)"$/, '$1');
    if (isAbsoluteLocalSyntax(d, 'win32') && !d.split(/[\\/]/).includes('..'))
      candidates.push(w.join(d, 'git.exe'));
  }
  const seen = new Set<string>();
  return candidates.filter((p) => {
    const k = w.resolve(p).toLowerCase();
    if (
      seen.has(k) ||
      !isAbsoluteLocalSyntax(p, 'win32') ||
      /[\\/](?:node_modules|temp|tmp|downloads|\.git)[\\/]/i.test(p)
    )
      return false;
    if (
      excluded.some((d) => {
        if (!isAbsoluteLocalSyntax(d, 'win32')) return false;
        const relative = w.relative(w.resolve(d).toLowerCase(), k);
        return (
          relative === '' || (!w.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..\\'))
        );
      })
    )
      return false;
    seen.add(k);
    return true;
  });
}
// `alsoExcluded` takes verified spellings (e.g. the long form of an 8.3 %TEMP%) of scratch dirs.
export async function systemGit(root: ProjectRoot, alsoExcluded: readonly string[] = []) {
  const cwd = process.cwd();
  const excluded = [
    root.dir,
    ...root.approved,
    os.tmpdir(),
    ...alsoExcluded,
    ...(cwd === path.parse(cwd).root ? [] : [cwd]),
  ];
  for (const p of gitCandidates(process.platform, process.env, excluded)) {
    try {
      const target = await localPath(p);
      if (target.stat.isFile() && !excluded.some((d) => inside(path.resolve(d), target.path)))
        return target.path;
    } catch {
      /* absent, unsafe path, or unverified drive */
    }
  }
  reject('A supported local Git installation is required (system locations or Windows desktop PATH).');
}
