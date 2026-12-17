import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { decideLocalOpen, isNetworkPath, isPathInside, isSafeToOpenDirectly } from '../electron/orchestrator/safeOpen';

describe('safeOpen security policy (F1)', () => {
  let tmpRoot: string;
  let outsideDir: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-safeopen-proj-'));
    outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-safeopen-out-'));
    fs.writeFileSync(path.join(tmpRoot, 'README.md'), '# hello', 'utf8');
    fs.writeFileSync(path.join(tmpRoot, 'index.html'), '<h1>hi</h1>', 'utf8');
    fs.writeFileSync(path.join(tmpRoot, 'app.ts'), 'export const x = 1;', 'utf8');
    fs.writeFileSync(path.join(tmpRoot, 'evil.bat'), '@echo pwn', 'utf8');
    fs.writeFileSync(path.join(tmpRoot, 'evil.ps1'), 'Write-Host pwn', 'utf8');
    fs.writeFileSync(path.join(tmpRoot, 'evil.exe'), 'MZ', 'utf8');
    fs.writeFileSync(path.join(tmpRoot, 'script.js'), 'alert(1)', 'utf8');
    fs.writeFileSync(path.join(outsideDir, 'notes.md'), 'outside', 'utf8');
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  it('allows opening safe documents and source files inside project root', () => {
    expect(decideLocalOpen(path.join(tmpRoot, 'README.md'), [tmpRoot]).action).toBe('open');
    expect(decideLocalOpen(path.join(tmpRoot, 'index.html'), [tmpRoot]).action).toBe('open');
    expect(decideLocalOpen(path.join(tmpRoot, 'app.ts'), [tmpRoot]).action).toBe('open');
    expect(decideLocalOpen(tmpRoot, [tmpRoot]).action).toBe('open');
  });

  it('never opens executables or scripts directly — forces reveal-only', () => {
    for (const file of ['evil.bat', 'evil.ps1', 'evil.exe', 'script.js']) {
      const dec = decideLocalOpen(path.join(tmpRoot, file), [tmpRoot]);
      expect(dec.action).toBe('reveal');
      if (dec.action === 'reveal') {
        expect(dec.reason).toBe('unsafe-type');
      }
      expect(isSafeToOpenDirectly(path.join(tmpRoot, file))).toBe(false);
    }
  });

  it('forces reveal-only for files outside allowed roots', () => {
    const dec = decideLocalOpen(path.join(outsideDir, 'notes.md'), [tmpRoot]);
    expect(dec.action).toBe('reveal');
    if (dec.action === 'reveal') {
      expect(dec.reason).toBe('outside-project');
    }
    expect(isPathInside(path.join(outsideDir, 'notes.md'), tmpRoot)).toBe(false);
  });

  it('denies UNC/device network paths before touching the filesystem', () => {
    expect(isNetworkPath('\\\\attacker.example\\share\\doc.md')).toBe(true);
    expect(isNetworkPath('//attacker.example/share/doc.md')).toBe(true);
    expect(decideLocalOpen('\\\\attacker.example\\share\\doc.md', [tmpRoot]).action).toBe('deny');
  });

  it('denies empty or missing files and Windows NTFS ADS streams', () => {
    expect(decideLocalOpen('', [tmpRoot]).action).toBe('deny');
    expect(decideLocalOpen(path.join(tmpRoot, 'missing.md'), [tmpRoot]).action).toBe('deny');
    if (process.platform === 'win32') {
      expect(decideLocalOpen(`${path.join(tmpRoot, 'README.md')}:hidden.bat`, [tmpRoot]).action).toBe('deny');
    }
  });
});
