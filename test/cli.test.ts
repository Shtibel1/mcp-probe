import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { stdioTarget } from './helpers.js';

// The built CLI; `npm test` builds it first.
const CLI = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const example = fileURLToPath(new URL('../examples/contracts.example.yaml', import.meta.url));

const command = (kind: 'clean' | 'flawed') => {
  const { command: node, args = [] } = stdioTarget(kind);
  return [node, ...args].map((part) => `"${part}"`).join(' ');
};

function run(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [CLI, ...args], (_error, stdout, stderr) =>
      resolve({ code: child.exitCode ?? -1, stdout, stderr }),
    );
  });
}

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mcp-probe-'));
});
afterAll(() => rm(dir, { recursive: true }));

describe('mcp-probe', () => {
  it('prints version and help', async () => {
    expect(await run('--version')).toMatchObject({ code: 0, stdout: '0.1.0\n' });
    expect((await run('--help')).stdout).toContain('Exit codes:');
  });

  it('audit exits 0 for the clean server', async () => {
    const { code, stdout, stderr } = await run('audit', '--stdio', command('clean'), '--strict');
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
    expect(stdout).toContain('clean-fixture 1.2.3');
    expect(stdout).toContain('PASS');
  });

  it('audit exits 1 for the flawed server', async () => {
    const { code, stdout } = await run('audit', '--stdio', command('flawed'), '--format', 'json');
    expect(code).toBe(1);
    expect(JSON.parse(stdout)).toMatchObject({ passed: false, server: { name: 'flawed-fixture' } });
  });

  it('test runs the example contract', async () => {
    const { code, stdout } = await run('test', '--stdio', command('clean'), '--contracts', example, '--format', 'junit');
    expect(stdout).toContain('failures="0"');
    expect(code).toBe(0);
  });

  it('test exits 1 when a case fails', async () => {
    const path = join(dir, 'failing.json');
    await writeFile(path, JSON.stringify({ cases: [{ name: 'get_user', args: { id: 1 }, contains: ['nobody'] }] }));
    const { code, stdout } = await run('test', '--stdio', command('clean'), '--contracts', path);
    expect(code).toBe(1);
    expect(stdout).toContain('to contain "nobody"');
  });

  it('tokens enforces the budget', async () => {
    const args = ['tokens', '--stdio', command('clean')];
    expect((await run(...args)).code).toBe(0);
    expect((await run(...args, '--max-tokens', '10')).code).toBe(1);
    expect((await run(...args, '--warn-tokens', '10')).code).toBe(0);
    expect((await run(...args, '--warn-tokens', '10', '--strict')).code).toBe(1);
  });

  it('writes the report to a file', async () => {
    const path = join(dir, 'report.md');
    const { code, stdout } = await run('audit', '--stdio', command('clean'), '--format', 'markdown', '--out', path);
    expect({ code, stdout }).toEqual({ code: 0, stdout: '' });
    expect(await readFile(path, 'utf8')).toContain('## ✅ mcp-probe audit: clean-fixture 1.2.3');
  });

  it.each([
    ['a usage error', ['audit'], /exactly one of/],
    ['a missing contract file', ['test', '--stdio', 'node', '--contracts', 'nope.yaml'], /ENOENT/],
    ['an unreachable server', ['audit', '--url', 'http://127.0.0.1:1/mcp'], /Could not connect/],
  ])('exits 2 on %s', async (_label, args, message) => {
    const { code, stdout, stderr } = await run(...args);
    expect({ code, stdout }).toEqual({ code: 2, stdout: '' });
    expect(stderr).toMatch(message);
  });
});
