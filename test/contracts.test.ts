import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, it } from 'vitest';
import { type ContractClient, type ContractInput, parseContract, runContracts } from '../src/index.js';
import { checkJson, lookupPath } from '../src/contracts.js';
import { snapshot, tool } from './helpers.js';

type Case = NonNullable<ContractInput['cases']>[number];

const text = (value: string) => ({ type: 'text' as const, text: value });

function stub(overrides: Partial<ContractClient> = {}): ContractClient {
  return {
    discover: async () =>
      snapshot({
        tools: [tool({ name: 'echo' })],
        resources: [{ uri: 'a://b' }],
        resourceTemplates: [{ uriTemplate: 'a://{id}' }],
        prompts: [{ name: 'greet' }],
      }),
    callTool: async () => ({ content: [text('{"ok":true,"items":[{"id":1}]}')] }),
    readResource: async (uri) => ({ contents: [{ uri, text: 'resource body' }] }),
    getPrompt: async (name, args) => ({
      messages: [{ role: 'user', content: text(`${name} ${JSON.stringify(args)}`) }],
    }),
    ...overrides,
  };
}

async function runOne(testCase: Case, client = stub()) {
  const report = await runContracts(client, { cases: [testCase] });
  const [result] = report.cases;
  if (!result) throw new Error('no result');
  return result;
}

describe('parseContract', () => {
  it('reads YAML and fills defaults', () => {
    const contract = parseContract('expect:\n  tools: [echo]\ncases:\n  - name: echo\n    args: { text: hi }\n');
    expect(contract.expect.tools).toEqual(['echo']);
    expect(contract.cases[0]).toMatchObject({ kind: 'tool', name: 'echo', args: { text: 'hi' }, expectError: false });
  });

  it('reads JSON', () => {
    expect(parseContract('{"cases":[{"kind":"resource","uri":"a://b"}]}').cases[0]?.uri).toBe('a://b');
  });

  it.each([
    ['broken YAML', 'cases: [', /not valid YAML or JSON/],
    ['an empty file', '', /Invalid contract/],
    ['a contract without checks', 'cases: []', /checks nothing/],
    ['a tool case without a name', 'cases: [{ args: {} }]', /cases\.0\.name: A tool case needs "name"/],
    ['a resource case without a uri', 'cases: [{ kind: resource, name: x }]', /needs "uri"/],
    ['a misspelled key', 'cases: [{ name: x, contain: [y] }]', /contain/],
    ['an invalid regex', 'cases: [{ name: x, matches: ["("] }]', /cases\.0\.matches\.0/],
    ['an unknown JSON type', 'cases: [{ name: x, json: [{ path: a, type: date }] }]', /cases\.0\.json\.0\.type/],
  ])('rejects %s', (_label, source, message) => {
    expect(() => parseContract(source)).toThrow(message);
  });
});

describe('expect', () => {
  it('finds tools, resources, templates and prompts', async () => {
    const report = await runContracts(stub(), {
      expect: { tools: ['echo'], resources: ['a://b', 'a://{id}'], prompts: ['greet'] },
    });
    expect(report).toMatchObject({ passed: true, total: 4, failed: 0 });
  });

  it('fails for anything missing', async () => {
    const report = await runContracts(stub(), { expect: { tools: ['echo', 'gone'] } });
    expect(report).toMatchObject({ passed: false, total: 2, failed: 1 });
    expect(report.expectations[1]).toEqual({ kind: 'tool', name: 'gone', passed: false });
  });
});

describe('text assertions', () => {
  it('passes when all hold', async () => {
    const result = await runOne({ name: 'echo', contains: ['"ok"'], notContains: ['nope'], matches: ['"id":\\d+'] });
    expect(result).toMatchObject({ title: 'tool echo', passed: true, failures: [] });
  });

  it.each<[string, Partial<Case>, RegExp]>([
    ['contains', { contains: ['missing'] }, /to contain "missing"/],
    ['notContains', { notContains: ['ok'] }, /not to contain "ok"/],
    ['matches', { matches: ['^nope$'] }, /to match \/\^nope\$\//],
  ])('reports a failing %s', async (_label, assertion, message) => {
    const result = await runOne({ name: 'echo', ...assertion });
    expect(result.passed).toBe(false);
    expect(result.failures).toEqual([expect.stringMatching(message)]);
  });

  it('collects every failure of a case', async () => {
    const result = await runOne({ name: 'echo', contains: ['a1', 'b2'], expectError: true });
    expect(result.failures).toHaveLength(3);
  });
});

describe('errors and latency', () => {
  const failing = stub({ callTool: async () => ({ isError: true, content: [text('boom')] }) });

  it('fails on an unexpected tool error', async () => {
    expect((await runOne({ name: 'echo' }, failing)).failures).toEqual(['Returned an error: "boom"']);
  });

  it('accepts an expected tool error and checks its text', async () => {
    expect((await runOne({ name: 'echo', expectError: true, contains: ['boom'] }, failing)).passed).toBe(true);
  });

  it('fails when an expected error does not happen', async () => {
    expect((await runOne({ name: 'echo', expectError: true })).failures[0]).toMatch(/the call succeeded/);
  });

  it('accepts a protocol error as the expected error', async () => {
    const client = stub({
      callTool: async () => {
        throw new McpError(ErrorCode.InvalidParams, 'bad id');
      },
    });
    expect((await runOne({ name: 'echo', expectError: true, contains: ['bad id'] }, client)).passed).toBe(true);
  });

  it.each([ErrorCode.RequestTimeout, ErrorCode.ConnectionClosed])(
    'does not accept transport error %i as the expected error',
    async (code) => {
      const client = stub({
        callTool: async () => {
          throw new McpError(code, 'transport');
        },
      });
      expect((await runOne({ name: 'echo', expectError: true }, client)).failures[0]).toMatch(/Request failed/);
    },
  );

  it('enforces maxLatencyMs', async () => {
    const slow = stub({
      callTool: async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
        return { content: [] };
      },
    });
    const result = await runOne({ name: 'echo', maxLatencyMs: 5 }, slow);
    expect(result.latencyMs).toBeGreaterThan(5);
    expect(result.failures).toEqual([expect.stringMatching(/limit 5 ms/)]);
    expect((await runOne({ name: 'echo', maxLatencyMs: 5000 }, slow)).passed).toBe(true);
  });

  it('keeps going after a failed case', async () => {
    const report = await runContracts(failing, { cases: [{ name: 'echo' }, { kind: 'resource', uri: 'a://b' }] });
    expect(report.cases.map(({ passed }) => passed)).toEqual([false, true]);
  });
});

describe('kinds', () => {
  it('reads resources', async () => {
    const result = await runOne({ kind: 'resource', uri: 'a://b', contains: ['resource body'] });
    expect(result).toMatchObject({ title: 'resource a://b', passed: true });
  });

  it('sends prompt arguments as strings', async () => {
    const result = await runOne({ kind: 'prompt', name: 'greet', args: { n: 3, s: 'x' }, contains: ['{"n":"3","s":"x"}'] });
    expect(result.passed).toBe(true);
  });
});

describe('json assertions', () => {
  it('checks tool output', async () => {
    const json = [{ path: 'ok', equals: true }, { path: 'items.0.id', type: 'integer' as const }, { path: 'x', exists: false }];
    expect((await runOne({ name: 'echo', json })).passed).toBe(true);
  });

  it('falls back to structuredContent', async () => {
    const client = stub({ callTool: async () => ({ content: [], structuredContent: { total: 6 } }) });
    expect((await runOne({ name: 'sum', json: [{ path: 'total', equals: 6 }] }, client)).passed).toBe(true);
  });

  it('finds the JSON block among several text blocks', async () => {
    const client = stub({ callTool: async () => ({ content: [text('Result:'), text('{"a":1}')] }) });
    expect((await runOne({ name: 'x', json: [{ path: 'a', equals: 1 }] }, client)).passed).toBe(true);
  });

  it('fails when the output is not JSON', async () => {
    const result = await runOne({ kind: 'resource', uri: 'a://b', json: [{ path: 'a' }] });
    expect(result.failures).toEqual([expect.stringMatching(/Expected JSON output/)]);
  });

  it.each([
    ['', { exists: true, value: { 'a.b': 1, list: [{ x: null }] } }],
    ['$', { exists: true, value: { 'a.b': 1, list: [{ x: null }] } }],
    ['list.0.x', { exists: true, value: null }],
    ['$.list[0].x', { exists: true, value: null }],
    ['a\\.b', { exists: true, value: 1 }],
    ['list.1', { exists: false }],
    ['list.length', { exists: false }],
    ['list.0.x.y', { exists: false }],
    ['toString', { exists: false }],
  ])('looks up %j', (path, expected) => {
    expect(lookupPath({ 'a.b': 1, list: [{ x: null }] }, path)).toEqual(expected);
  });

  it.each([
    ['equal objects', { path: 'o', equals: { b: [1] } }, 0],
    ['different objects', { path: 'o', equals: { b: [2] } }, 1],
    ['equals null', { path: 'nil', equals: null }, 0],
    ['null type', { path: 'nil', type: 'null' as const }, 0],
    ['array is not object', { path: 'list', type: 'object' as const }, 1],
    ['float is not integer', { path: 'f', type: 'integer' as const }, 1],
    ['missing path', { path: 'gone' }, 1],
    ['present but unwanted', { path: 'f', exists: false }, 1],
  ])('%s', (_label, assertion, failures) => {
    expect(checkJson({ o: { b: [1] }, nil: null, list: [], f: 1.5 }, assertion)).toHaveLength(failures);
  });
});
