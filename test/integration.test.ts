import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  captureSnapshot,
  diffSnapshots,
  LINT_RULES,
  ProbeClient,
  ProbeConnectionError,
  type ProbeTarget,
  parseContract,
  parseSnapshot,
  probeServer,
  serializeSnapshot,
} from '../src/index.js';
import { createCleanServer } from './fixtures/clean-server.js';
import { createFlawedServer } from './fixtures/flawed-server.js';
import { type HttpFixture, startHttp } from './fixtures/http.js';
import { stdioTarget } from './helpers.js';

const CONTRACT = parseContract(`
expect:
  tools: [get_user, sum_numbers]
  resources: [config://app, "users://{id}"]
  prompts: [greet]
cases:
  - name: get_user
    args: { id: 7 }
    contains: [דנה]
    json:
      - { path: id, equals: 7 }
      - { path: tags, equals: [admin, ops] }
      - { path: manager, type: "null" }
  - title: unknown user is an error
    name: get_user
    args: { id: 101 }
    expectError: true
    contains: [not found]
  - title: wrong argument type is an error
    name: get_user
    args: { id: seven }
    expectError: true
  - name: sum_numbers
    args: { values: [1, 2, 3] }
    json: [{ path: total, equals: 6 }]
  - { kind: resource, uri: config://app, json: [{ path: env, equals: test }] }
  - { kind: resource, uri: "users://42", contains: [user 42] }
  - { kind: prompt, name: greet, args: { name: Nadav }, matches: ["hello to Nadav$"] }
`);

let clean: HttpFixture;
let flawed: HttpFixture;
let guarded: HttpFixture;

beforeAll(async () => {
  [clean, flawed, guarded] = await Promise.all([
    startHttp(createCleanServer),
    startHttp(createFlawedServer),
    startHttp(createCleanServer, 'let-me-in'),
  ]);
});
afterAll(() => Promise.all([clean.close(), flawed.close(), guarded.close()]));

describe.each<[string, (kind: 'clean' | 'flawed') => ProbeTarget]>([
  ['stdio', stdioTarget],
  ['Streamable HTTP', (kind) => ({ type: 'http', url: (kind === 'clean' ? clean : flawed).url })],
])('over %s', (_transport, target) => {
  it('passes the clean server in strict mode with contracts', async () => {
    const report = await probeServer(target('clean'), { strict: true, contracts: CONTRACT });
    expect(report.lint?.findings).toEqual([]);
    expect([...(report.contracts?.expectations ?? []), ...(report.contracts?.cases ?? [])].filter((r) => !r.passed)).toEqual([]);
    expect(report).toMatchObject({
      passed: true,
      server: { name: 'clean-fixture', version: '1.2.3', tools: 4, resources: 1, resourceTemplates: 1, prompts: 1 },
      contracts: { total: 12, failed: 0 },
    });
    expect(report.tokens?.instructions).toBeGreaterThan(0);
  });

  it('finds every kind of flaw across all pages of the flawed server', async () => {
    const report = await probeServer(target('flawed'), { maxTokens: 100 });
    expect(report.passed).toBe(false);
    expect(report.server).toMatchObject({ tools: 5, resources: 1, resourceTemplates: 0, prompts: 1 });
    const found = new Set(report.lint?.findings.map(({ id }) => id));
    // The two budget rules are mutually exclusive.
    expect([...found].sort()).toEqual(Object.keys(LINT_RULES).filter((id) => id !== 'token-budget-warning').sort());
  });

  it('fails a contract case on a server exception', async () => {
    const report = await probeServer(target('flawed'), { command: 'test', contracts: { cases: [{ name: 'lookup' }] } });
    expect(report.lint).toBeUndefined();
    expect(report.contracts?.cases[0]?.failures[0]).toContain('lookup exploded');
  });

  it('captures a snapshot that survives a round trip and shows no changes', async () => {
    for (const kind of ['clean', 'flawed'] as const) {
      const baseline = parseSnapshot(serializeSnapshot(await captureSnapshot(target(kind))));
      expect(diffSnapshots(baseline, await captureSnapshot(target(kind)), { maxTokenDelta: 0 })).toMatchObject({
        passed: true,
        breaking: [],
        nonBreaking: [],
      });
    }
  });

  it('times out slow calls without hanging', async () => {
    const report = await probeServer(target('clean'), {
      command: 'test',
      timeoutMs: 3000,
      contracts: { cases: [{ name: 'sleep', args: { ms: 60_000 }, expectError: true }] },
    });
    expect(report.contracts?.cases[0]?.failures[0]).toMatch(/Request failed: .*timed out/i);
  });
});

describe('connections', () => {
  it('passes env to a stdio server', async () => {
    const client = await ProbeClient.connect({ ...stdioTarget('clean'), env: { PROBE_FIXTURE: 'from-test' } });
    try {
      expect((await client.callTool('read_env')).content).toEqual([{ type: 'text', text: 'from-test' }]);
    } finally {
      await client.close();
    }
  });

  it('sends headers over HTTP', async () => {
    const headers = { Authorization: 'Bearer let-me-in' };
    expect((await probeServer({ type: 'http', url: guarded.url, headers })).passed).toBe(true);
    await expect(probeServer({ type: 'http', url: guarded.url })).rejects.toThrow(ProbeConnectionError);
  });

  it('captures the same snapshot over both transports', async () => {
    const [stdio, http] = await Promise.all([captureSnapshot(stdioTarget('clean')), captureSnapshot({ type: 'http', url: clean.url })]);
    expect(serializeSnapshot(http)).toBe(serializeSnapshot(stdio));
    expect(clean.openSessions()).toBe(0);
  });

  it('terminates its HTTP session', async () => {
    const before = clean.openSessions();
    const client = await ProbeClient.connect({ type: 'http', url: clean.url });
    expect(clean.openSessions()).toBe(before + 1);
    await client.close();
    expect(clean.openSessions()).toBe(before);
  });

  it('keeps URL credentials and query strings out of the report', async () => {
    const report = await probeServer({ type: 'http', url: `${clean.url}?key=secret` });
    expect(report.target).toBe(clean.url);
  });

  it('includes server stderr when a stdio server dies', async () => {
    const script = 'console.error("missing API_KEY"); process.exit(1)';
    await expect(probeServer({ type: 'stdio', command: process.execPath, args: ['-e', script] })).rejects.toThrow(
      /missing API_KEY/,
    );
  });

  it('reports a missing executable', async () => {
    await expect(probeServer({ type: 'stdio', command: 'no-such-command-mcp' })).rejects.toThrow(/ENOENT/);
  });
});
