import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExecFileOptions } from 'node:child_process';

const host = vi.hoisted(() => ({
  run: vi.fn<(exe: string, args: string[], options: ExecFileOptions) => Promise<{ stdout: string }>>(),
}));
vi.mock('node:child_process', async () => {
  const { promisify } = await import('node:util');
  // Match execFile's real promisified contract (stdout on success only). No system tool
  // is launched and not one of the synthetic filesystem paths is opened.
  return { execFile: Object.assign(() => { throw Error('not a callback fixture'); }, { [promisify.custom]: host.run }) };
});

describe('Windows volume discovery through the production onLocalVolume entry point', () => {
  let allowed: typeof import('../electron/orchestrator/localVolume').onLocalVolume;
  let elapsed: number;
  const inventory = (stdout: string) => ({ stdout });
  const timedOut = () => Object.assign(Error('fixture timeout'), { killed: true, code: null, signal: 'SIGTERM', stdout: 'C:\\|Fixed' });
  const denied = () => Object.assign(Error('fixture unavailable'), { code: 'ENOENT', stdout: 'C:\\|Fixed' });
  const target = 'C:\\synthetic-project';
  beforeEach(async () => {
    vi.resetModules(); host.run.mockReset();
    ({ onLocalVolume: allowed } = await import('../electron/orchestrator/localVolume'));
    vi.stubEnv('SystemRoot', 'C:\\Synthetic-Windows');
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }));
    elapsed = 100;
    vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  it('shares the cold discovery and its single timeout retry across concurrent callers', async () => {
    let reject!: (e: unknown) => void;
    host.run.mockImplementationOnce(() => new Promise((_, no) => { reject = no; }))
      .mockResolvedValueOnce(inventory('C:\\|Fixed\r\nD:\\|Network\r\n'));
    const results = Promise.all([allowed(target), allowed('D:\\fixture'), allowed(target)]);
    expect(host.run).toHaveBeenCalledTimes(1);
    elapsed += 15_250;
    reject(timedOut());
    expect(await results).toEqual([true, false, true]);
    expect(await allowed(target)).toBe(true);
    expect(host.run.mock.calls.map(c => c[2].timeout)).toEqual([15_000, 2_750]);
    for (const [exe, args, options] of host.run.mock.calls) {
      expect(exe).toBe('C:\\Synthetic-Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
      expect(args.slice(0, 4)).toEqual(['-NoLogo', '-NoProfile', '-NonInteractive', '-Command']);
      expect(args[4]).toContain('[IO.DriveInfo]::GetDrives()');
      expect(args.join(' ')).not.toContain(target);
      expect(options).toMatchObject({cwd:'C:\\Synthetic-Windows\\System32', windowsHide:true, maxBuffer:8192});
      expect(Object.keys(options.env!).sort()).toEqual(['PATH','SystemRoot','WINDIR']);
    }
  });

  it('discards partial stdout, bounds failures, and immediately reprobes for the next independent call', async () => {
    host.run.mockRejectedValueOnce(timedOut()).mockRejectedValueOnce(timedOut())
      .mockRejectedValueOnce(denied()).mockResolvedValueOnce(inventory('C:\\|Fixed'));
    expect(await allowed(target)).toBe(false);
    expect(host.run).toHaveBeenCalledTimes(2);
    expect(await allowed(target)).toBe(false); // permanent failures are not automatically retried
    expect(host.run).toHaveBeenCalledTimes(3);
    expect(await allowed(target)).toBe(true); // same clock tick; no cached empty table
    expect(host.run).toHaveBeenCalledTimes(4);
  });

  it('does not restart an expired deadline or accept a success delivered outside the lookup budget', async () => {
    host.run.mockImplementationOnce(async () => {elapsed += 18_001; throw timedOut();})
      .mockImplementationOnce(async () => {elapsed += 18_001; return inventory('C:\\|Fixed');});
    expect(await allowed(target)).toBe(false); expect(host.run).toHaveBeenCalledTimes(1);
    expect(await allowed(target)).toBe(false); expect(host.run).toHaveBeenCalledTimes(2);
  });

  it.each(['', 'unrecognized', 'C:\\|Fixed\r\nincomplete', 'C:\\|Fixed\r\nc:\\|Network'])(
    'rejects an empty, malformed or ambiguous inventory without retaining it: %j', async stdout => {
    host.run.mockResolvedValueOnce(inventory(stdout)).mockResolvedValueOnce(inventory('C:\\|Network'));
    expect(await allowed(target)).toBe(false); expect(await allowed(target)).toBe(false);
    expect(host.run).toHaveBeenCalledTimes(2);
  });

  it('never resurrects an expired positive result after failure or a changed drive classification', async () => {
    host.run.mockResolvedValueOnce(inventory('C:\\|Fixed')).mockRejectedValueOnce(denied())
      .mockResolvedValueOnce(inventory('C:\\|Network'));
    expect(await allowed(target)).toBe(true);
    elapsed += 15_001;
    expect(await allowed(target)).toBe(false);
    expect(await allowed(target)).toBe(false);
    expect(host.run).toHaveBeenCalledTimes(3);
  });

  it('preserves project/audit restrictions, denies unsupported syntax without probing, and denies missing drives', async () => {
    for (const p of ['relative', '\\\\fixture\\share', '\\\\?\\C:\\fixture', 'C:\\fixture:stream']) expect(await allowed(p)).toBe(false);
    expect(host.run).not.toHaveBeenCalled();
    host.run.mockResolvedValueOnce(inventory('C:\\|Ram\r\nD:\\|Removable\r\nE:\\|Unknown\r\nF:\\|Network\r\nG:\\|CDRom\r\nH:\\|NoRootDirectory'));
    expect(await allowed(target)).toBe(true);
    expect(await allowed('D:\\fixture')).toBe(false); expect(await allowed('D:\\fixture','audit')).toBe(true);
    for (const drive of ['E','F','G','H','Z']) {
      expect(await allowed(drive + ':\\fixture')).toBe(false);
      expect(await allowed(drive + ':\\fixture','audit')).toBe(false);
    }
    expect(host.run).toHaveBeenCalledTimes(1);
  });
});
