import { describe, expect, it } from 'vitest';
import { analyzeTokens, createSnapshot, parseSnapshot, type ServerSnapshot, SnapshotParseError, serializeSnapshot } from '../src/index.js';
import { snapshot, tool } from './helpers.js';

const CATALOG = snapshot({
  serverInfo: { name: 'demo', version: '1.0.0' },
  instructions: 'Use wisely.',
  tools: [
    tool({ name: 'b', title: 'B', outputSchema: { type: 'object' } }),
    tool({ name: 'a' }),
    tool({ name: 'B' }),
    tool({ name: 'a', description: 'Another tool with the same name.' }),
  ],
  resources: [
    { uri: 'x://2', name: 'two', mimeType: 'text/plain' },
    { uri: 'x://1', name: 'one' },
  ],
  resourceTemplates: [{ uriTemplate: 'x://{b}' }, { uriTemplate: 'x://{a}' }],
  prompts: [{ name: 'z', arguments: [{ name: 'q', required: true }] }, { name: 'y' }],
});

/** The same catalog with every list and every object key in reverse order. */
function reversed(catalog: ServerSnapshot): ServerSnapshot {
  const flip = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(flip);
    if (typeof value !== 'object' || value === null) return value;
    return Object.fromEntries(Object.entries(value).reverse().map(([key, item]) => [key, flip(item)]));
  };
  const list = <T>(items: T[]) => (flip(items) as T[]).reverse();
  return {
    ...catalog,
    tools: list(catalog.tools),
    resources: list(catalog.resources),
    resourceTemplates: list(catalog.resourceTemplates),
    prompts: list(catalog.prompts),
  };
}

describe('createSnapshot', () => {
  it('does not depend on the order the server uses', () => {
    expect(serializeSnapshot(createSnapshot(reversed(CATALOG)))).toBe(serializeSnapshot(createSnapshot(CATALOG)));
  });

  it('sorts by code unit, not by locale', () => {
    const result = createSnapshot(CATALOG);
    expect(result.tools.map(({ name }) => name)).toEqual(['B', 'a', 'a', 'b']);
    expect(result.resources.map(({ uri }) => uri)).toEqual(['x://1', 'x://2']);
    expect(result.resourceTemplates.map(({ uriTemplate }) => uriTemplate)).toEqual(['x://{a}', 'x://{b}']);
    expect(result.prompts.map(({ name }) => name)).toEqual(['y', 'z']);
  });

  it('keeps the order of arrays inside schemas', () => {
    const inputSchema = { type: 'object', properties: { size: { enum: ['s', 'm', 'l'] } } };
    expect(createSnapshot(snapshot({ tools: [tool({ inputSchema })] })).tools[0]?.inputSchema).toEqual(inputSchema);
  });

  it('leaves out fields that change without the interface changing', () => {
    const result = createSnapshot(
      snapshot({
        tools: [tool({ _meta: { build: 7 } })],
        resources: [{ uri: 'x://1', size: 10, annotations: { priority: 1, lastModified: '2026-01-01T00:00:00Z' } }],
      }),
    );
    expect(result.tools[0]).not.toHaveProperty('_meta');
    expect(result.resources).toEqual([{ uri: 'x://1', annotations: { priority: 1 } }]);
  });

  it('includes the token breakdown', () => {
    const { tokens } = createSnapshot(CATALOG);
    const report = analyzeTokens(CATALOG);
    expect(tokens.total).toBe(tokens.instructions + tokens.tools + tokens.resources + tokens.prompts);
    expect(tokens.instructions).toBe(report.instructions);
    expect(tokens.byTool.map(({ name }) => name)).toEqual(['B', 'a', 'a', 'b']);
    expect(tokens.byTool.reduce((sum, item) => sum + item.tokens, 0)).toBe(tokens.tools);
  });

  it('copes with a server that sends no name', () => {
    expect(createSnapshot(snapshot()).server).toEqual({ name: 'unknown', version: 'unknown' });
  });
});

describe('parseSnapshot', () => {
  const text = serializeSnapshot(createSnapshot(CATALOG));
  const broken = (changes: object) => JSON.stringify({ ...JSON.parse(text), ...changes });

  it('round-trips', () => {
    expect(text.endsWith('}\n')).toBe(true);
    expect(parseSnapshot(text)).toEqual(createSnapshot(CATALOG));
    expect(serializeSnapshot(parseSnapshot(text))).toBe(text);
  });

  it('accepts a byte order mark', () => {
    expect(parseSnapshot(`\uFEFF${text}`)).toEqual(createSnapshot(CATALOG));
  });

  it('recomputes token counts instead of trusting the file', () => {
    expect(parseSnapshot(broken({ tokens: { total: 1 } })).tokens).toEqual(createSnapshot(CATALOG).tokens);
  });

  it.each([
    ['not JSON', '{', /not valid JSON/],
    ['not an object', '[]', /Invalid snapshot:\n {2}\(root\)/],
    ['a missing version', broken({ schemaVersion: undefined }), /schemaVersion/],
    ['a newer version', broken({ schemaVersion: 2 }), /Unsupported snapshot schemaVersion 2: this version reads 1/],
    ['a missing list', broken({ prompts: undefined }), /prompts/],
    ['a tool without a name', broken({ tools: [{ description: 'x' }] }), /tools\.0\.name/],
    ['a server without a version', broken({ server: { name: 'x' } }), /server\.version/],
  ])('rejects %s', (_label, source, message) => {
    expect(() => parseSnapshot(source)).toThrow(SnapshotParseError);
    expect(() => parseSnapshot(source)).toThrow(message);
  });
});
