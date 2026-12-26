import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type FixtureKind, stdioTarget } from './helpers.js';

// The built CLI; `npm test` builds it first.
const CLI = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const example = fileURLToPath(new URL('../examples/contracts.example.yaml', import.meta.url));

const command = (kind: FixtureKind) => {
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
    expect(await run('--version')).toMatchObject({ code: 0, stdout: '0.2.0\n' });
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
    ['a missing baseline', ['diff', '--baseline', 'nope.json', '--stdio', 'node'], /ENOENT/],
    ['a file that is not a snapshot', ['diff', '--baseline', example, '--target', example], /example\.yaml: Snapshot is not valid JSON/],
    ['an unreachable server', ['audit', '--url', 'http://127.0.0.1:1/mcp'], /Could not connect/],
  ])('exits 2 on %s', async (_label, args, message) => {
    const { code, stdout, stderr } = await run(...args);
    expect({ code, stdout }).toEqual({ code: 2, stdout: '' });
    expect(stderr).toMatch(message);
  });
});

describe('snapshot and diff', () => {
  const file = (name: string) => join(dir, name);
  const diff = (...args: string[]) => run('diff', '--baseline', file('clean.json'), ...args);

  beforeAll(async () => {
    const results = await Promise.all([
      run('snapshot', '--stdio', command('clean'), '--output', file('clean.json')),
      run('snapshot', '--stdio', command('evolved'), '-o', file('evolved.json')),
    ]);
    for (const { code, stdout, stderr } of results) {
      expect({ code, stdout }).toEqual({ code: 0, stdout: '' });
      expect(stderr).toContain('Snapshot written to');
    }
  });

  it('snapshot prints the same JSON it writes', async () => {
    const { code, stdout, stderr } = await run('snapshot', '--stdio', command('clean'));
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
    expect(stdout).toBe(await readFile(file('clean.json'), 'utf8'));
    expect(JSON.parse(stdout)).toMatchObject({ schemaVersion: 1, server: { name: 'clean-fixture', version: '1.2.3' } });
  });

  it('diff exits 0 for an unchanged live server', async () => {
    const { code, stdout } = await diff('--stdio', command('clean'), '--max-token-delta', '0');
    expect(stdout).toContain('no changes');
    expect(code).toBe(0);
  });

  it('gives the same result live and offline', async () => {
    const [live, offline] = await Promise.all([diff('--stdio', command('evolved')), diff('--target', file('evolved.json'))]);
    expect(live.code).toBe(1);
    expect(live).toEqual(offline);
    expect(live.stdout).toContain('Type of "id" changed from integer to string');
  });

  it('applies --allow-breaking and --max-token-delta', async () => {
    const target = ['--target', file('evolved.json')];
    expect((await diff(...target, '--allow-breaking')).code).toBe(0);
    expect((await diff(...target, '--allow-breaking', '--max-token-delta', '1000')).code).toBe(0);
    const { code, stdout } = await diff(...target, '--allow-breaking', '--max-token-delta', '1');
    expect(code).toBe(1);
    expect(stdout).toContain('limit +1 exceeded');
  });

  it('writes every format', async () => {
    const target = ['--target', file('evolved.json')];
    const json = await diff(...target, '--format', 'json');
    expect(json.code).toBe(1);
    expect(JSON.parse(json.stdout).breaking.map(({ kind }: { kind: string }) => kind)).toEqual([
      'tool-removed',
      'property-type-changed',
      'required-argument-added',
    ]);
    expect((await diff(...target, '--format', 'junit')).stdout).toContain('<testsuite name="clean-fixture.diff" tests="2" failures="1"');
    const { stdout, stderr } = await diff(...target, '--format', 'markdown', '-o', file('diff.md'));
    expect(stdout).toBe('');
    expect(stderr).toContain('FAIL: report written to');
    expect(await readFile(file('diff.md'), 'utf8')).toContain('### Breaking changes');
  });
});
