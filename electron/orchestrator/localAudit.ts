import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { onLocalVolume } from './localVolume';
import { isNetworkPath } from './safeOpen';

export function safeId(raw: string) {
  const s = raw.replace(/[^A-Za-z0-9._-]/g, '_');
  if (!s || s.length > 140 || /\.$/.test(s) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s))
    throw new Error('Некорректный идентификатор журнала.');
  return s;
}
export async function ensureLocalDir(dir: string) {
  if (
    !path.isAbsolute(dir) ||
    /^[\\/]{2}/.test(dir) ||
    dir.includes('\0') ||
    dir.split(path.sep).includes('..')
  )
    throw new Error('Нужна локальная папка журнала.');
  let current = path.parse(dir).root;
  for (const part of dir.slice(current.length).split(path.sep).filter(Boolean)) {
    if (/[:\x00-\x1f]/.test(part)) throw new Error('Недопустимый путь журнала.');
    current = path.join(current, part);
    let st;
    if (!onLocalVolume(current)) throw new Error('Не удалось подтвердить локальный том журнала.');
    try {
      st = await fs.lstat(current);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      try {
        await fs.mkdir(current, { mode: 0o700 });
      } catch (race) {
        if ((race as NodeJS.ErrnoException).code !== 'EEXIST') throw race;
      }
      st = await fs.lstat(current);
    }
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('Папка журнала не может быть ссылкой.');
  }
  if (isNetworkPath(dir)) throw new Error('Сетевой путь журнала запрещён.');
}
export async function appendLocalAudit(dir: string, name: string, line: string) {
  if (safeId(name) !== name) throw new Error('Invalid audit file.');
  await ensureLocalDir(dir);
  const dest = path.join(dir, name);
  let before;
  try {
    before = await fs.lstat(dest);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  if (before && (!before.isFile() || before.nlink !== 1)) throw new Error('Invalid audit file.');
  const f = await fs.open(
    dest,
    constants.O_CREAT |
      constants.O_WRONLY |
      constants.O_APPEND |
      (constants.O_NOFOLLOW || 0) |
      (constants.O_NONBLOCK || 0),
    0o600
  );
  try {
    const st = await f.stat(),
      after = await fs.lstat(dest);
    if (
      !st.isFile() ||
      st.nlink !== 1 ||
      !after.isFile() ||
      after.ino !== st.ino ||
      after.dev !== st.dev ||
      (before && (before.dev !== st.dev || before.ino !== st.ino))
    )
      throw new Error('Invalid audit file.');
    await f.appendFile(line + '\n', 'utf8');
  } finally {
    await f.close();
  }
}
