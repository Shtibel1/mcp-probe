import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { HELP, parseCliArgs, splitCommand } from '../src/args.js';
import { CHANGE_KINDS, LINT_RULES, VERSION } from '../src/index.js';

describe('splitCommand', () => {
  it.each([
    ['node server.js --port 1', ['node', 'server.js', '--port', '1']],
    ['  node   a.js ', ['node', 'a.js']],
    [`node "my server.js" 'a "b"'`, ['node', 'my server.js', 'a "b"']],
    ['node my\\ server.js', ['node', 'my server.js']],
    ['C:\\tools\\server.exe', ['C:\\tools\\server.exe']],
    ['node --empty ""', ['node', '--empty', '']],
  ])('splits %j', (input, expected) => {
    expect(splitCommand(input)).toEqual(expected);
  });

  it('rejects an unclosed quote', () => {
    expect(() => splitCommand('node "x')).toThrow(/Unclosed/);
  });
});

describe('parseCliArgs', () => {
  it('parses an HTTP target with headers', () => {
    const options = parseCliArgs(['audit', '--url', 'http://x/mcp', '--header', 'Authorization: Bearer a:b', '--header', 'X-Id:1']);
    expect(options).toMatchObject({
      command: 'audit',
      format: 'pretty',
      strict: false,
      target: { type: 'http', url: 'http://x/mcp', headers: { Authorization: 'Bearer a:b', 'X-Id': '1' } },
    });
  });

  it('parses numbers, rules and environment variables', () => {
    const argv = ['tokens', '--stdio', 'srv', '--max-tokens', '9', '--timeout', '50', '--disable', 'tool-name-format'];
    expect(parseCliArgs([...argv, '--env', 'A=1=2', '--env', 'KEY'], { KEY: 'secret' })).toMatchObject({
      maxTokens: 9,
      timeoutMs: 50,
      disabledRules: ['tool-name-format'],
      target: { command: 'srv', args: [], env: { A: '1=2', KEY: 'secret' } },
    });
  });

  it('parses snapshot and diff', () => {
    expect(parseCliArgs(['snapshot', '--stdio', 'srv', '-o', 's.json', '--timeout', '50'])).toEqual({
      command: 'snapshot',
      target: { type: 'stdio', command: 'srv', args: [], env: {} },
      out: 's.json',
      timeoutMs: 50,
    });
    expect(parseCliArgs(['diff', '--baseline', 'a.json', '--target', 'b.json', '--max-token-delta', '0', '--allow-breaking'])).toEqual({
      command: 'diff',
      baselinePath: 'a.json',
      target: { type: 'file', path: 'b.json' },
      format: 'pretty',
      allowBreaking: true,
      maxTokenDelta: 0,
    });
    expect(parseCliArgs(['diff', '--baseline', 'a.json', '--url', 'http://x/mcp', '--header', 'A: b'])).toMatchObject({
      target: { type: 'http', url: 'http://x/mcp', headers: { A: 'b' } },
      allowBreaking: false,
    });
  });

  it('accepts --output as another name for --out', () => {
    expect(parseCliArgs(['audit', '--stdio', 'a', '--output', 'r.md'])).toMatchObject({ out: 'r.md' });
    expect(parseCliArgs(['audit', '--stdio', 'a', '--out', 'r.md'])).toMatchObject({ out: 'r.md' });
  });

  it.each([
    [[], /Missing command/],
    [['lint'], /Unknown command/],
    [['audit'], /exactly one of/],
    [['audit', '--stdio', 'a', '--url', 'http://x'], /exactly one of/],
    [['audit', '--stdio', 'node', 'server.js'], /quote the whole/],
    [['audit', '--stdio', ''], /needs a command/],
    [['audit', '--url', 'ftp://x'], /http\(s\) URL/],
    [['audit', '--url', 'http://x', '--header', 'nope'], /Name: value/],
    [['audit', '--stdio', 'a', '--header', 'a: b'], /only applies to --url/],
    [['audit', '--stdio', 'a', '--env', 'UNSET'], /not set/],
    [['audit', '--stdio', 'a', '--format', 'xml'], /Unknown format/],
    [['audit', '--stdio', 'a', '--disable', 'nope'], /Unknown rule/],
    [['audit', '--stdio', 'a', '--timeout', '-1'], /timeout/],
    [['audit', '--stdio', 'a', '--max-tokens', '1.5'], /positive integer/],
    [['audit', '--stdio', 'a', '--bogus'], /bogus/],
    [['test', '--stdio', 'a'], /needs --contracts/],
    [['audit', '--stdio', 'a', '--allow-breaking'], /--allow-breaking does not apply to the audit command/],
    [['audit', '--stdio', 'a', '--out', 'x', '-o', 'y'], /not both/],
    [['snapshot'], /exactly one of/],
    [['snapshot', '--stdio', 'a', '--format', 'markdown'], /always writes JSON/],
    [['snapshot', '--stdio', 'a', '--strict'], /--strict does not apply/],
    [['snapshot', '--stdio', 'a', '--contracts', 'c.yaml'], /does not run contracts/],
    [['diff', '--stdio', 'a'], /needs --baseline/],
    [['diff', '--baseline', 'b.json'], /--target <file>/],
    [['diff', '--baseline', 'b.json', '--target', 't.json', '--stdio', 'a'], /exactly one of/],
    [['diff', '--baseline', 'b.json', '--target', ''], /needs a file/],
    [['diff', '--baseline', 'b.json', '--target', 't.json', '--env', 'A=1'], /only applies to --stdio/],
    [['diff', '--baseline', 'b.json', '--target', 't.json', '--header', 'a: b'], /only applies to --url/],
    [['diff', '--baseline', 'b.json', '--stdio', 'a', '--max-tokens', '5'], /--max-tokens does not apply/],
    [['diff', '--baseline', 'b.json', '--stdio', 'a', '--max-token-delta', '1.5'], /non-negative integer/],
  ])('rejects %j', (argv, message) => {
    expect(() => parseCliArgs(argv, {})).toThrow(message);
  });
});

describe('docs stay in sync', () => {
  const file = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

  it('VERSION matches package.json', () => {
    expect(JSON.parse(file('package.json')).version).toBe(VERSION);
  });

  it('the README lists every rule, change kind and flag', () => {
    const readme = file('README.md');
    for (const rule of Object.keys(LINT_RULES)) expect(readme).toContain(`\`${rule}\``);
    for (const kind of Object.keys(CHANGE_KINDS)) expect(readme).toContain(`\`${kind}\``);
    for (const flag of HELP.match(/--[a-z-]+/g) ?? []) expect(readme).toContain(flag);
  });
});
