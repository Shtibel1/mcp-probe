import { describe, expect, it } from 'vitest';
import { CHANGE_KINDS, type ChangeKind, createSnapshot, type DiffOptions, diffSnapshots, type PromptInfo, type ServerSnapshot } from '../src/index.js';
import { snapshot, tool } from './helpers.js';

function diff(before: Partial<ServerSnapshot>, after: Partial<ServerSnapshot>, options?: DiffOptions) {
  return diffSnapshots(createSnapshot(snapshot(before)), createSnapshot(snapshot(after)), options);
}

/** Change kinds between two input schemas, and checks that each one landed in the right list. */
function schemaKinds(before: object, after: object): ChangeKind[] {
  const { breaking, nonBreaking, passed } = diff({ tools: [tool({ inputSchema: before })] }, { tools: [tool({ inputSchema: after })] });
  for (const { kind } of breaking) expect(CHANGE_KINDS[kind]).toBe(true);
  for (const { kind } of nonBreaking) expect(CHANGE_KINDS[kind]).toBe(false);
  expect(passed).toBe(breaking.length === 0);
  return [...breaking, ...nonBreaking].map(({ kind }) => kind);
}

const object = (properties: object, required: string[] = [], rest: object = {}) => ({ type: 'object', properties, required, ...rest });
const propertyKinds = (before: unknown, after: unknown) => schemaKinds(object({ p: before }), object({ p: after }));
const S = { type: 'string' };
const N = { type: 'number' };
const NULL = { type: 'null' };

describe('catalog entries', () => {
  const entries = {
    tool: { tools: [tool({ name: 'x' })] },
    resource: { resources: [{ uri: 'x' }] },
    'resource-template': { resourceTemplates: [{ uriTemplate: 'x' }] },
    prompt: { prompts: [{ name: 'x' }] },
  };

  it.each(Object.entries(entries))('a removed %s is breaking, an added one is not', (kind, catalog) => {
    expect(diff(catalog, {})).toMatchObject({
      passed: false,
      breaking: [{ kind: `${kind}-removed`, target: `${kind}:x` }],
      nonBreaking: [],
    });
    expect(diff({}, catalog)).toMatchObject({
      passed: true,
      breaking: [],
      nonBreaking: [{ kind: `${kind}-added`, target: `${kind}:x` }],
    });
  });

  it('finds nothing in equal catalogs', () => {
    const all = Object.assign({}, ...Object.values(entries));
    expect(diff(all, all)).toMatchObject({ passed: true, breaking: [], nonBreaking: [], tokens: { delta: 0, tools: [] } });
  });

  it.each<[string, Partial<ServerSnapshot>, Partial<ServerSnapshot>, string]>([
    ['tool', { tools: [tool()] }, { tools: [tool({ title: 'T', description: 'New.', annotations: {} })] }, 'Changed title, description, annotations'],
    ['resource', { resources: [{ uri: 'x', name: 'a' }] }, { resources: [{ uri: 'x', name: 'b', mimeType: 'text/plain' }] }, 'Changed name, mimeType'],
    ['template', { resourceTemplates: [{ uriTemplate: 'x' }] }, { resourceTemplates: [{ uriTemplate: 'x', title: 'T' }] }, 'Changed title'],
    ['prompt', { prompts: [{ name: 'x' }] }, { prompts: [{ name: 'x', description: 'New.' }] }, 'Changed description'],
  ])('%s metadata is not breaking', (_label, before, after, message) => {
    expect(diff(before, after)).toMatchObject({ passed: true, breaking: [], nonBreaking: [{ kind: 'metadata-changed', message }] });
  });

  it('reports instructions and output schemas as non-breaking', () => {
    const result = diff(
      { instructions: 'Old.', tools: [tool()] },
      { instructions: 'New.', tools: [tool({ outputSchema: { type: 'object' } })] },
    );
    expect(result.breaking).toEqual([]);
    expect(result.nonBreaking.map(({ kind }) => kind)).toEqual(['instructions-changed', 'output-schema-changed']);
  });

  it('ignores exact duplicates but not a lost variant', () => {
    const [first, second] = [tool(), tool({ description: 'A second tool under the same name.' })];
    expect(diff({ tools: [first, first] }, { tools: [first] }).breaking).toEqual([]);
    expect(diff({ tools: [first, second] }, { tools: [first] }).breaking).toMatchObject([{ kind: 'tool-removed' }]);
  });
});

describe('prompt arguments', () => {
  const kinds = (before: PromptInfo['arguments'], after: PromptInfo['arguments']) => {
    const result = diff({ prompts: [{ name: 'x', arguments: before }] }, { prompts: [{ name: 'x', arguments: after }] });
    return { breaking: result.breaking.map(({ kind }) => kind), nonBreaking: result.nonBreaking.map(({ kind }) => kind) };
  };

  it.each<[string, PromptInfo['arguments'], PromptInfo['arguments'], ChangeKind]>([
    ['removed', [{ name: 'a' }], undefined, 'argument-removed'],
    ['added as required', undefined, [{ name: 'a', required: true }], 'required-argument-added'],
    ['made required', [{ name: 'a' }], [{ name: 'a', required: true }], 'argument-now-required'],
  ])('an argument %s is breaking', (_label, before, after, kind) => {
    expect(kinds(before, after)).toEqual({ breaking: [kind], nonBreaking: [] });
  });

  it.each<[string, PromptInfo['arguments'], PromptInfo['arguments'], ChangeKind[]]>([
    ['added as optional', [], [{ name: 'a' }], ['optional-argument-added']],
    ['made optional', [{ name: 'a', required: true }], [{ name: 'a', required: false }], ['argument-now-optional']],
    ['described', [{ name: 'a' }], [{ name: 'a', description: 'New.' }], ['metadata-changed']],
    ['moved', [{ name: 'a' }, { name: 'b' }], [{ name: 'b' }, { name: 'a' }], []],
  ])('an argument %s is not breaking', (_label, before, after, expected) => {
    expect(kinds(before, after)).toEqual({ breaking: [], nonBreaking: expected });
  });
});

describe('input schema properties', () => {
  it.each<[string, object, object, ChangeKind[]]>([
    ['new required property', object({}), object({ a: S }, ['a']), ['required-property-added']],
    ['new required name without a definition', object({}), object({}, ['a']), ['required-property-added']],
    ['optional property made required', object({ a: S }), object({ a: S }, ['a']), ['property-now-required']],
    ['removed property', object({ a: S }, ['a']), object({}), ['property-removed']],
    ['new optional property', object({}), object({ a: S }), ['optional-property-added']],
    ['required property made optional', object({ a: S }, ['a']), object({ a: S }), ['property-now-optional']],
    ['reordered required list', object({ a: S, b: S }, ['a', 'b']), object({ b: S, a: S }, ['b', 'a']), []],
    ['missing root type', { properties: {} }, object({}), []],
    ['closed root', object({}), object({}, [], { additionalProperties: false }), ['input-schema-changed']],
    ['additionalProperties spelled out', object({}), object({}, [], { additionalProperties: true }), []],
    ['tool that gained parameters', {}, object({ a: S, b: S }, ['a']), ['required-property-added', 'optional-property-added']],
  ])('%s', (_label, before, after, expected) => {
    expect(schemaKinds(before, after)).toEqual(expected);
  });
});

describe('property types', () => {
  it.each<[string, unknown, unknown, ChangeKind[]]>([
    ['string to number', S, N, ['property-type-changed']],
    ['number to integer', N, { type: 'integer' }, ['property-type-changed']],
    ['integer to number', { type: 'integer' }, N, ['property-type-widened']],
    ['narrowed type list', { type: ['string', 'number'] }, S, ['property-type-changed']],
    ['widened type list', S, { type: ['string', 'number'] }, ['property-type-widened']],
    ['reordered type list', { type: ['string', 'null'] }, { type: ['null', 'string'] }, []],
    ['no type to a type', {}, S, ['property-type-changed']],
    ['a type to no type', S, {}, ['property-type-widened']],
    ['true to a type', true, S, ['property-type-changed']],
    ['anything to nothing', {}, false, ['property-type-changed']],
    ['null no longer allowed', { anyOf: [S, NULL] }, S, ['property-type-changed']],
    ['null now allowed', S, { anyOf: [S, NULL] }, ['property-type-widened']],
    ['two spellings of nullable', { anyOf: [S, NULL] }, { type: ['string', 'null'] }, []],
    ['OpenAPI nullable', { type: 'string', nullable: true }, { type: ['string', 'null'] }, []],
    ['only null', NULL, S, ['property-type-changed']],
    ['narrowed union', { anyOf: [S, N] }, { anyOf: [S, { type: 'boolean' }] }, ['property-type-changed']],
    ['widened union', { oneOf: [S, N] }, { oneOf: [S, N, { type: 'boolean' }] }, ['property-type-widened']],
    ['reordered union', { anyOf: [S, N] }, { anyOf: [N, S] }, ['input-schema-changed']],
    ['union to type list', { anyOf: [S, N] }, { type: ['string', 'number'] }, ['input-schema-changed']],
  ])('%s', (_label, before, after, expected) => {
    expect(propertyKinds(before, after)).toEqual(expected);
  });

  it('looks inside the alternatives of a union', () => {
    const kinds = (a: object, b: object) => propertyKinds({ anyOf: [S, a] }, { anyOf: [S, b] });
    expect(kinds(object({ x: S }), object({ x: S, y: S }))).toEqual(['optional-property-added']);
    expect(kinds(object({ x: S }), object({ x: S, y: S }, ['y']))).toEqual(['required-property-added']);
    expect(propertyKinds({ anyOf: [object({ x: S }), object({ y: S })] }, { anyOf: [object({ x: S }), S] })).toEqual(['property-type-changed']);
  });

  it('names the types in the message', () => {
    const { breaking } = diff(
      { tools: [tool({ inputSchema: object({ p: { type: ['string', 'number'] } }) })] },
      { tools: [tool({ inputSchema: object({ p: S }) })] },
    );
    expect(breaking).toEqual([
      { kind: 'property-type-changed', target: 'tool:get_item', message: 'Type of "p" changed from number | string to string' },
    ]);
  });
});

describe('enums', () => {
  const E = (...values: unknown[]) => ({ type: 'string', enum: values });

  it.each<[string, unknown, unknown, ChangeKind[]]>([
    ['removed value', E('a', 'b'), E('a'), ['enum-narrowed']],
    ['added value', E('a'), E('a', 'b'), ['enum-widened']],
    ['replaced value', E('a', 'b'), E('a', 'c'), ['enum-narrowed', 'enum-widened']],
    ['reordered values', E('a', 'b'), E('b', 'a'), []],
    ['new restriction', S, E('a'), ['enum-narrowed']],
    ['lifted restriction', E('a'), S, ['enum-widened']],
    ['const to enum', { const: 'a' }, { enum: ['a', 'b'] }, ['enum-widened']],
    ['union of literals to enum', { anyOf: [{ const: 'a' }, { const: 'b' }] }, E('a', 'b'), []],
    ['literal dropped from a union', { anyOf: [{ const: 'a' }, { const: 'b' }] }, { anyOf: [{ const: 'a' }] }, ['enum-narrowed']],
    ['value dropped from a nullable enum', { anyOf: [E('a', 'b'), NULL] }, { anyOf: [E('a'), NULL] }, ['enum-narrowed']],
    ['type added around number values', { enum: [1, 2] }, { type: 'integer', enum: [1, 2] }, []],
    ['values of another type', E('1'), { type: 'number', enum: [1] }, ['property-type-changed']],
  ])('%s', (_label, before, after, expected) => {
    expect(propertyKinds(before, after)).toEqual(expected);
  });
});

describe('nested schemas', () => {
  const messages = (before: object, after: object) => {
    const result = diff({ tools: [tool({ inputSchema: before })] }, { tools: [tool({ inputSchema: after })] });
    return [...result.breaking, ...result.nonBreaking].map(({ message }) => message);
  };

  it('reports paths through objects, arrays and maps', () => {
    const schema = (leaf: object) =>
      object({
        filter: object({ status: leaf }),
        rows: { type: 'array', items: object({ id: leaf }) },
        labels: { type: 'object', additionalProperties: leaf },
      });
    expect(messages(schema(S), schema(N))).toEqual([
      'Type of "filter.status" changed from string to number',
      'Type of "labels.*" changed from string to number',
      'Type of "rows[].id" changed from string to number',
    ]);
  });

  it('reports other keywords without calling them breaking', () => {
    const before = object({ q: { type: 'string', description: 'Old' } });
    const after = object({ q: { type: 'string', description: 'New', minLength: 2 } });
    expect(messages(before, after)).toEqual(['Changed description, minLength of "q"']);
    expect(schemaKinds(before, after)).toEqual(['input-schema-changed']);
  });

  it('follows local $refs and allOf', () => {
    const inline = object({ a: object({ x: S }, ['x']) });
    expect(schemaKinds(inline, object({ a: { $ref: '#/$defs/A' } }, [], { $defs: { A: object({ x: S }, ['x']) } }))).toEqual([]);
    expect(schemaKinds(inline, object({ a: { allOf: [object({ x: S }), { required: ['x'] }] } }))).toEqual([]);
    expect(schemaKinds(inline, object({ a: { $ref: '#/$defs/A' } }, [], { $defs: { A: object({ x: N }, ['x']) } }))).toEqual([
      'property-type-changed',
    ]);
  });

  it('reports a shared definition at every place it is used', () => {
    const schema = (leaf: object) => object({ from: { $ref: '#/$defs/P' }, to: { $ref: '#/$defs/P' } }, [], { $defs: { P: object({ x: leaf }) } });
    expect(messages(schema(S), schema(N))).toEqual([
      'Type of "from.x" changed from string to number',
      'Type of "to.x" changed from string to number',
    ]);
  });

  it('terminates on recursive schemas', () => {
    const tree = (leaf: object) => {
      const node = { type: 'object', properties: { value: leaf, children: { type: 'array', items: { anyOf: [{ $ref: '#/$defs/N' }, NULL, S] } } } };
      return object({ root: { $ref: '#/$defs/N' }, self: { $ref: '#' } }, [], { $defs: { N: node, Loop: { $ref: '#/$defs/Loop' } } });
    };
    expect(messages(tree(S), tree(N))).toContain('Type of "root.value" changed from string to number');
    const loop = (rest: object) => object({ a: { anyOf: [{ $ref: '#/$defs/L' }] }, ...rest }, [], { $defs: { L: { anyOf: [{ $ref: '#/$defs/L' }] } } });
    expect(schemaKinds(loop({}), loop({ b: S }))).toEqual(['optional-property-added']);
  });
});

describe('gates', () => {
  it('allowBreaking passes but still reports', () => {
    const result = diff({ tools: [tool()] }, {}, { allowBreaking: true });
    expect(result).toMatchObject({ passed: true, allowBreaking: true, breaking: [{ kind: 'tool-removed' }] });
  });

  it('maxTokenDelta fails only above the limit', () => {
    const [before, after] = [{}, { tools: [tool()] }];
    const { delta } = diff(before, after).tokens;
    expect(delta).toBeGreaterThan(0);
    expect(diff(before, after, { maxTokenDelta: delta })).toMatchObject({ passed: true, tokens: { maxDelta: delta, exceeded: false } });
    expect(diff(before, after, { maxTokenDelta: delta - 1 })).toMatchObject({ passed: false, tokens: { exceeded: true } });
    expect(diff(before, before, { maxTokenDelta: 0 }).passed).toBe(true);
    expect(diff(after, before, { maxTokenDelta: 0, allowBreaking: true }).passed).toBe(true);
  });

  it('allowBreaking does not lift the token limit', () => {
    expect(diff({}, { tools: [tool()] }, { maxTokenDelta: 0, allowBreaking: true }).passed).toBe(false);
  });
});

describe('token delta', () => {
  it('sums up by category and orders tools by absolute change', () => {
    const long = 'A much longer description that adds many more words to the catalog. '.repeat(3);
    const { tokens } = diff(
      { instructions: 'Short.', tools: [tool({ name: 'gone' }), tool({ name: 'same' }), tool({ name: 'grown' })] },
      { instructions: 'Short.', tools: [tool({ name: 'same' }), tool({ name: 'grown', description: long })], prompts: [{ name: 'p' }] },
    );
    const { instructions, tools, resources, prompts } = tokens.categories;
    expect(tokens.delta).toBe(tokens.target - tokens.baseline);
    expect(tokens.delta).toBe(instructions.delta + tools.delta + resources.delta + prompts.delta);
    expect(tokens.percent).toBeCloseTo((tokens.delta / tokens.baseline) * 100, 1);
    expect(instructions).toMatchObject({ delta: 0, percent: 0 });
    expect(prompts).toMatchObject({ baseline: 0, percent: null });
    expect(tokens.tools.map(({ name }) => name).sort()).toEqual(['gone', 'grown']);
    const sizes = tokens.tools.map(({ delta }) => Math.abs(delta));
    expect(sizes).toEqual([...sizes].sort((a, b) => b - a));
    expect(tokens.tools.find(({ name }) => name === 'gone')).toMatchObject({ target: 0, percent: -100 });
  });
});
