import { constants, type Stats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isAbsoluteLocalSyntax, onLocalVolume } from './localVolume';

export function safeId(raw: string) {
  const s = raw.replace(/[^A-Za-z0-9._-]/g, '_');
  if (!s || s.length > 140 || /\.$/.test(s) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s))
    throw new Error('Некорректный идентификатор журнала.');
  return s;
}
export const isUnlinkedRegular = (s: { isFile(): boolean; nlink: number }) =>
  s.isFile() && Number.isSafeInteger(s.nlink) && s.nlink >= 0 && s.nlink <= 1;
export async function ensureLocalDir(dir: string, create = true) {
  if (!isAbsoluteLocalSyntax(dir) || dir.split(/[\\/]/).includes('..'))
    throw new Error('Нужна локальная папка журнала.');
  if (!(await onLocalVolume(dir, 'audit'))) throw new Error('Не удалось подтвердить локальный том журнала.');
  let current = path.parse(dir).root;
  for (const part of dir.slice(current.length).split(path.sep).filter(Boolean)) {
    if (/[:\x00-\x1f]/.test(part)) throw new Error('Недопустимый путь журнала.');
    current = path.join(current, part);
    let st;
    if (!(await onLocalVolume(current, 'audit')))
      throw new Error('Не удалось подтвердить локальный том журнала.');
    try {
      st = await fs.lstat(current);
    } catch (e) {
      if (!create || (e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      try {
        await fs.mkdir(current, { mode: 0o700 });
      } catch (race) {
        if ((race as NodeJS.ErrnoException).code !== 'EEXIST') throw race;
      }
      st = await fs.lstat(current);
    }
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('Папка журнала не может быть ссылкой.');
  }
}
export async function appendLocalAudit(dir: string, name: string, line: string, retry = true): Promise<void> {
  if (safeId(name) !== name) throw new Error('Invalid audit file.');
  await ensureLocalDir(dir);
  const dest = path.join(dir, name);
  let before: Stats | undefined;
  try {
    before = await fs.lstat(dest);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  if (before && !isUnlinkedRegular(before)) throw new Error('Invalid audit file.');
  const f = await fs
    .open(
      dest,
      (before ? 0 : constants.O_CREAT | constants.O_EXCL) |
        constants.O_WRONLY |
        constants.O_APPEND |
        (constants.O_NOFOLLOW || 0) |
        (constants.O_NONBLOCK || 0),
      0o600
    )
    .catch(async (e: NodeJS.ErrnoException) => {
      if (retry && !before && e.code === 'EEXIST') {
        await appendLocalAudit(dir, name, line, false);
        return undefined;
      }
      throw e;
    });
  if (!f) return;
  try {
    const st = await f.stat(),
      after = await fs.lstat(dest);
    if (
      !isUnlinkedRegular(st) ||
      !isUnlinkedRegular(after) ||
      after.ino !== st.ino ||
      after.dev !== st.dev ||
      (before && (before.dev !== st.dev || before.ino !== st.ino))
    )
      throw new Error('Invalid audit file.');
    await ensureLocalDir(dir, false);
    await f.appendFile(line + '\n', 'utf8');
  } finally {
    await f.close();
  }
}
