import { describe, expect, it } from 'vitest';
import { auditSnapshot, LINT_RULES, type LintOptions, lintSnapshot, type RuleId, type ServerSnapshot } from '../src/index.js';
import { snapshot, tool } from './helpers.js';

const lintTool = (overrides: Parameters<typeof tool>[0]) => lintSnapshot(snapshot({ tools: [tool(overrides)] }));
const schema = (properties: Record<string, unknown>, rest: Record<string, unknown> = {}) => ({
  inputSchema: { type: 'object', properties, ...rest },
});
const ids = (report: { findings: Array<{ id: RuleId }> }) => report.findings.map(({ id }) => id);

const TRIGGERS: Record<RuleId, { on: ServerSnapshot; options?: LintOptions }> = {
  'duplicate-tool-name': { on: snapshot({ tools: [tool(), tool()] }) },
  'tool-name-format': { on: snapshot({ tools: [tool({ name: 'get item' })] }) },
  'tool-description-missing': { on: snapshot({ tools: [tool({ description: '  ' })] }) },
  'tool-description-short': { on: snapshot({ tools: [tool({ description: 'x'.repeat(14) })] }) },
  'tool-description-long': { on: snapshot({ tools: [tool({ description: 'x'.repeat(601) })] }) },
  'input-schema-type': { on: snapshot({ tools: [tool({ inputSchema: { type: 'string' } })] }) },
  'required-property-undefined': { on: snapshot({ tools: [tool(schema({}, { required: ['ghost'] }))] }) },
  'property-description-missing': { on: snapshot({ tools: [tool(schema({ id: { type: 'string' } }))] }) },
  'array-items-missing': { on: snapshot({ tools: [tool(schema({ ids: { type: 'array', description: 'Ids' } }))] }) },
  'tool-annotations-missing': { on: snapshot({ tools: [tool({ annotations: { title: 'Get' } })] }) },
  'resource-description-missing': { on: snapshot({ resources: [{ uri: 'a://b' }] }) },
  'prompt-description-missing': { on: snapshot({ prompts: [{ name: 'greet' }] }) },
  'token-budget-warning': { on: snapshot({ tools: [tool()] }), options: { warnTokens: 5 } },
  'token-budget-exceeded': { on: snapshot({ tools: [tool()] }), options: { maxTokens: 5 } },
};

describe('every rule', () => {
  it('finds nothing in a clean catalog', () => {
    const report = lintSnapshot(
      snapshot({
        tools: [tool(), tool({ name: 'list_items' })],
        resources: [{ uri: 'a://b', description: 'A resource' }],
        resourceTemplates: [{ uriTemplate: 'a://{id}', description: 'By id' }],
        prompts: [{ name: 'greet', description: 'Greets' }],
      }),
      { strict: true },
    );
    expect(report).toMatchObject({ passed: true, findings: [], counts: { error: 0, warning: 0, info: 0 } });
  });

  it.each(Object.entries(TRIGGERS) as Array<[RuleId, (typeof TRIGGERS)[RuleId]]>)(
    '%s fires alone, at its severity, and can be disabled',
    (id, { on, options }) => {
      const report = lintSnapshot(on, options);
      expect(ids(report)).toEqual([id]);
      expect(report.findings[0]?.severity).toBe(LINT_RULES[id]);
      expect(report.passed).toBe(LINT_RULES[id] !== 'error');
      expect(lintSnapshot(on, { ...options, disabledRules: [id] }).findings).toEqual([]);
    },
  );
});

describe('rule details', () => {
  it('accepts names of exactly 64 characters', () => {
    expect(ids(lintTool({ name: 'a'.repeat(64) }))).toEqual([]);
  });

  it.each(['files.read', 'a'.repeat(65)])('only warns about %s, which the MCP spec allows', (name) => {
    expect(lintTool({ name }).findings).toMatchObject([{ id: 'tool-name-format', severity: 'warning' }]);
  });

  it.each(['', 'a'.repeat(129), 'שלום'])('rejects the name %j', (name) => {
    expect(lintTool({ name }).findings).toMatchObject([{ id: 'tool-name-format', severity: 'error' }]);
  });

  it.each([15, 600])('accepts a description of %i characters', (length) => {
    expect(ids(lintTool({ description: 'x'.repeat(length) }))).toEqual([]);
  });

  it('reports a missing input schema', () => {
    const report = lintTool({ inputSchema: undefined });
    expect(ids(report)).toEqual(['input-schema-type']);
    expect(report.findings[0]?.message).toContain('no schema object');
  });

  it('reports a duplicated name once', () => {
    const report = lintSnapshot(snapshot({ tools: [tool(), tool(), tool()] }));
    expect(ids(report)).toEqual(['duplicate-tool-name']);
    expect(report.findings[0]?.message).toContain('3 tools');
  });

  it('checks nested objects, array items and additionalProperties', () => {
    const report = lintTool(
      schema({
        filter: { type: 'object', description: 'Filter', properties: { from: { type: 'string' } } },
        rows: {
          type: 'array',
          description: 'Rows',
          items: { type: 'object', properties: { cells: { type: 'array', description: 'Cells' } } },
        },
        extra: {
          type: 'object',
          description: 'Extra',
          additionalProperties: { type: 'object', properties: {}, required: ['x'] },
        },
      }),
    );
    expect(report.findings.map(({ message }) => message).join('\n')).toMatch(/"x" is required in "extra\.\*"/);
    expect(report.findings.map(({ message }) => message)).toEqual(
      expect.arrayContaining([
        'Parameter "filter.from" has no description.',
        'Array "rows[].cells" has no items schema.',
      ]),
    );
    expect(report.findings).toHaveLength(3);
  });

  it('accepts tuples and nullable arrays with items', () => {
    const report = lintTool(
      schema({
        pair: { type: 'array', description: 'Pair', prefixItems: [{ type: 'string' }] },
        list: { type: ['array', 'null'], description: 'List', items: { type: 'string' } },
      }),
    );
    expect(ids(report)).toEqual([]);
  });

  it('follows local $refs for descriptions and required properties', () => {
    const report = lintTool({
      inputSchema: {
        type: 'object',
        properties: { point: { $ref: '#/$defs/Point' } },
        allOf: [{ $ref: '#/$defs/Paging' }],
        required: ['point', 'page'],
        $defs: {
          Point: { type: 'object', description: 'A point', properties: {} },
          Paging: { type: 'object', properties: { page: { type: 'number', description: 'Page' } } },
        },
      },
    });
    expect(ids(report)).toEqual([]);
  });

  it('survives recursive schemas', () => {
    const report = lintTool({
      inputSchema: {
        type: 'object',
        $ref: '#/$defs/Node',
        $defs: { Node: { type: 'object', properties: { next: { $ref: '#/$defs/Node', description: 'Next' } } } },
      },
    });
    expect(ids(report)).toEqual([]);
  });

  it('lets anyOf branches require properties of the parent', () => {
    const properties = { id: { type: 'string', description: 'Id' }, email: { type: 'string', description: 'Email' } };
    expect(ids(lintTool(schema(properties, { anyOf: [{ required: ['id'] }, { required: ['email'] }] })))).toEqual([]);
  });

  it('names the heaviest tools when over budget', () => {
    const report = lintSnapshot(snapshot({ tools: [tool({ name: 'heavy' })] }), { maxTokens: 10 });
    expect(report.findings[0]?.suggestion).toContain('heavy');
  });
});

describe('results', () => {
  const warnsOnly = snapshot({ tools: [tool({ description: 'Too short' })] });

  it('passes with warnings unless strict', () => {
    expect(lintSnapshot(warnsOnly).passed).toBe(true);
    expect(lintSnapshot(warnsOnly, { strict: true }).passed).toBe(false);
  });

  it('never fails on info, even when strict', () => {
    expect(lintSnapshot(snapshot({ prompts: [{ name: 'greet' }] }), { strict: true }).passed).toBe(true);
  });

  it('orders findings by severity', () => {
    const messy = tool({ name: 'bad name', description: 'short', annotations: undefined });
    const report = lintSnapshot(snapshot({ prompts: [{ name: 'p' }], tools: [messy] }));
    expect(report.findings.map(({ severity }) => severity)).toEqual(['error', 'warning', 'info', 'info']);
  });

  it('auditSnapshot combines lint and tokens', () => {
    const audit = auditSnapshot(warnsOnly, { strict: true });
    expect(audit.passed).toBe(false);
    expect(audit.tokens.total).toBeGreaterThan(0);
  });
});
