/** scripts/check-repo.sh committed-binary detection, in a throwaway git repository. */
import { execFileSync, spawnSync } from 'child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

function repo(files: Record<string, Buffer | string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'oct-check-repo-'));
  dirs.push(dir);
  mkdirSync(join(dir, 'scripts'));
  copyFileSync(join(__dirname, '..', 'check-repo.sh'), join(dir, 'scripts', 'check-repo.sh'));
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['add', '.'], { cwd: dir });
  return dir;
}

const run = (dir: string, mode?: string) => {
  const r = spawnSync('bash', ['scripts/check-repo.sh'], { cwd: dir, encoding: 'utf8', env: { ...process.env, CHECK_REPO_SECURITY: mode ?? '' } });
  return { code: r.status, out: r.stdout + r.stderr };
};

describe('check-repo.sh committed binaries', () => {
  it('passes a repository without binaries', () => {
    const r = run(repo({ 'README.md': 'hello\n', 'small.bin': Buffer.alloc(1024) }));
    expect(r.out).not.toContain('committed binaries');
    expect(r.code).toBe(0);
  });

  it('flags ELF, Mach-O and PE executables and large files: a warning by default, an error with CHECK_REPO_SECURITY=error', () => {
    const dir = repo({
      server: Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]),
      macos: Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 7, 0, 0, 1]),
      'tool.exe': Buffer.from('MZ\x90\x00'),
      'big.tar': Buffer.alloc(6 * 1024 * 1024),
      'README.md': 'hello\n',
    });
    const warn = run(dir);
    expect(warn.out).toContain('security warning: committed binaries');
    for (const f of ['server (executable)', 'macos (executable)', 'tool.exe (executable)', 'big.tar (6 MB)']) expect(warn.out).toContain(f);
    expect(warn.out).not.toContain('README.md');
    expect(warn.code).toBe(0);

    const error = run(dir, 'error');
    expect(error.out).toContain('check-repo: security: committed binaries');
    expect(error.code).toBe(1);
  });
});
