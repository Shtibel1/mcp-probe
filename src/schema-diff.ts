import { asObject, isObject, type Json, resolveRef } from './lint.js';
import { canonical } from './snapshot.js';

/** Changes to an input schema, seen from the caller. True means calls that used to be valid can fail. */
export const SCHEMA_CHANGE_KINDS = {
  'required-property-added': true,
  'property-now-required': true,
  'property-removed': true,
  'property-type-changed': true,
  'enum-narrowed': true,
  'optional-property-added': false,
  'property-now-optional': false,
  'property-type-widened': false,
  'enum-widened': false,
  'input-schema-changed': false,
} as const satisfies Record<string, boolean>;

export type SchemaChangeKind = keyof typeof SCHEMA_CHANGE_KINDS;

export interface SchemaChange {
  kind: SchemaChangeKind;
  message: string;
}

/** A change located relative to the schema node that was compared. */
interface Located {
  kind: SchemaChangeKind;
  path: string;
  describe: (subject: string) => string;
}

/** Type names a schema accepts; undefined means anything. */
type Types = ReadonlySet<string> | undefined;

/** One alternative of a schema, with $ref, allOf and const already resolved. */
interface Shape {
  node: Json;
  types: Types;
  /** The types were read off enum values, which cannot tell integer from number. */
  inferred: boolean;
  values?: unknown[];
}

/** Keywords compared on their own; any other keyword that differs is an `input-schema-changed`. */
const COMPARED = new Set([
  'type', 'nullable', 'enum', 'const', 'properties', 'required', 'anyOf', 'oneOf', 'allOf', '$defs', 'definitions',
]);

/** Compares two tool input schemas. MCP requires an object at the root, so a missing root type is read as one. */
export function diffInputSchemas(baseline: unknown, target: unknown): SchemaChange[] {
  if (canonical(baseline) === canonical(target)) return [];
  const before = { type: 'object', ...asObject(baseline) };
  const after = { type: 'object', ...asObject(target) };
  const changes = new SchemaComparison(before, after).compare(before, after);
  return changes.map(({ kind, path, describe }) => ({ kind, message: describe(path === '' ? 'the input' : `"${path}"`) }));
}

class SchemaComparison {
  readonly #before: Json;
  readonly #after: Json;
  /** Results per pair of nodes. Ends recursion through cyclic $refs and keeps shared definitions cheap. */
  readonly #done = new Map<unknown, Map<unknown, Located[]>>();

  constructor(before: Json, after: Json) {
    this.#before = before;
    this.#after = after;
  }

  compare(before: unknown, after: unknown): Located[] {
    const results = this.#done.get(before) ?? new Map<unknown, Located[]>();
    this.#done.set(before, results);
    const known = results.get(after);
    if (known) return known;
    results.set(after, []);
    const changes = this.#compareNodes(before, after);
    results.set(after, changes);
    return changes;
  }

  #compareNodes(before: unknown, after: unknown): Located[] {
    const old = expand(before, this.#before);
    const next = expand(after, this.#after);
    const [oldShape, ...oldRest] = old;
    const [nextShape, ...nextRest] = next;
    if (oldShape && nextShape && oldRest.length === 0 && nextRest.length === 0) {
      return this.#compareShapes(oldShape, nextShape);
    }

    // A real union on either side: every old alternative must still fit into a new one.
    const candidates = next.flatMap(perType);
    const fits = (shape: Shape) =>
      candidates.some((candidate) => !this.#compareShapes(shape, candidate).some(({ kind }) => SCHEMA_CHANGE_KINDS[kind]));
    const [from, to] = [label(old), label(next)];
    const compatible = old.flatMap(perType).every(fits);

    // When only details of the alternatives differ, comparing them in order says more than "the union changed".
    if (from === to && old.length === next.length) {
      const changes = old.flatMap((shape, i) => this.#compareShapes(shape, next[i] ?? shape));
      if (compatible !== changes.some(({ kind }) => SCHEMA_CHANGE_KINDS[kind])) return unique(changes);
    }
    if (!compatible) {
      return [
        change('property-type-changed', (subject) =>
          from === to
            ? `One of the alternatives of ${subject} (${from}) no longer accepts the same values`
            : `Type of ${subject} changed from ${from} to ${to}`,
        ),
      ];
    }
    if (!covers(union(old), union(next))) {
      return [change('property-type-widened', (subject) => `Type of ${subject} widened from ${from} to ${to}`)];
    }
    if (canonical(old.map(({ node }) => node)) === canonical(next.map(({ node }) => node))) return [];
    return [change('input-schema-changed', (subject) => `Changed the alternatives of ${subject}`)];
  }

  #compareShapes(before: Shape, after: Shape): Located[] {
    const loose = before.inferred || after.inferred;
    const [oldTypes, newTypes] = loose ? [integerAsNumber(before.types), integerAsNumber(after.types)] : [before.types, after.types];
    const [from, to] = [label([before]), label([after])];
    if (!covers(newTypes, oldTypes)) {
      return [change('property-type-changed', (subject) => `Type of ${subject} changed from ${from} to ${to}`)];
    }

    const changes = compareValues(before.values, after.values);
    if (!covers(oldTypes, newTypes)) {
      changes.push(change('property-type-widened', (subject) => `Type of ${subject} widened from ${from} to ${to}`));
    }
    if (accepts(before, 'object') && accepts(after, 'object')) changes.push(...this.#compareProperties(before.node, after.node));
    if (accepts(before, 'array') && accepts(after, 'array') && (isObject(before.node.items) || isObject(after.node.items))) {
      changes.push(...at('[]', this.compare(before.node.items ?? {}, after.node.items ?? {})));
    }
    const keywords = changedKeywords(before.node, after.node);
    if (keywords.length > 0) {
      changes.push(change('input-schema-changed', (subject) => `Changed ${keywords.join(', ')} of ${subject}`));
    }
    return changes;
  }

  #compareProperties(before: Json, after: Json): Located[] {
    const [old, next] = [asObject(before.properties), asObject(after.properties)];
    const [wasRequired, isRequired] = [requiredNames(before), requiredNames(after)];
    const changes: Located[] = [];

    for (const name of Object.keys(old)) {
      if (!Object.hasOwn(next, name)) {
        changes.push(...at(name, [change('property-removed', (subject) => `Removed property ${subject}`)]));
        continue;
      }
      if (isRequired.has(name) && !wasRequired.has(name)) {
        changes.push(...at(name, [change('property-now-required', (subject) => `Property ${subject} is now required`)]));
      } else if (wasRequired.has(name) && !isRequired.has(name)) {
        changes.push(...at(name, [change('property-now-optional', (subject) => `Property ${subject} is now optional`)]));
      }
      changes.push(...at(name, this.compare(old[name], next[name])));
    }

    // `required` can also name properties that are not declared.
    for (const name of new Set([...Object.keys(next), ...isRequired])) {
      if (Object.hasOwn(old, name)) continue;
      if (isRequired.has(name) && !wasRequired.has(name)) {
        changes.push(...at(name, [change('required-property-added', (subject) => `Added required property ${subject}`)]));
      } else if (Object.hasOwn(next, name)) {
        changes.push(...at(name, [change('optional-property-added', (subject) => `Added optional property ${subject}`)]));
      }
    }

    if (isObject(before.additionalProperties) && isObject(after.additionalProperties)) {
      changes.push(...at('*', this.compare(before.additionalProperties, after.additionalProperties)));
    }
    return changes;
  }
}

function change(kind: SchemaChangeKind, describe: Located['describe']): Located {
  return { kind, path: '', describe };
}

function unique(changes: Located[]): Located[] {
  return [...new Map(changes.map((item) => [`${item.kind} ${item.path} ${item.describe('')}`, item])).values()];
}

/** Moves changes below a property name, `[]` for array items or `*` for additional properties. */
function at(segment: string, changes: Located[]): Located[] {
  return changes.map((item) => {
    const separator = item.path === '' || item.path.startsWith('[]') ? '' : '.';
    return { ...item, path: segment + separator + item.path };
  });
}

function compareValues(before: unknown[] | undefined, after: unknown[] | undefined): Located[] {
  if (!before && !after) return [];
  if (!before) return [change('enum-narrowed', (subject) => `Restricted ${subject} to ${list(after ?? [])}`)];
  if (!after) return [change('enum-widened', (subject) => `Lifted the restriction of ${subject} to ${list(before)}`)];
  const missing = (from: unknown[], values: unknown[]) => {
    const present = new Set(values.map(canonical));
    return from.filter((value) => !present.has(canonical(value)));
  };
  const [removed, added] = [missing(before, after), missing(after, before)];
  const changes: Located[] = [];
  if (removed.length > 0) changes.push(change('enum-narrowed', (subject) => `Removed ${list(removed)} from the values of ${subject}`));
  if (added.length > 0) changes.push(change('enum-widened', (subject) => `Added ${list(added)} to the values of ${subject}`));
  return changes;
}

function changedKeywords(before: Json, after: Json): string[] {
  const relevant = (key: string) => {
    if (COMPARED.has(key)) return false;
    const pair = [before[key], after[key]];
    if (key === 'items') return !pair.every((value) => value === undefined || isObject(value));
    if (key === 'additionalProperties') return !pair.every(isObject);
    return true;
  };
  // Leaving additionalProperties out means the same as true.
  const value = (node: Json, key: string) => (key === 'additionalProperties' ? (node[key] ?? true) : node[key]);
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((key) => relevant(key) && canonical(value(before, key)) !== canonical(value(after, key)))
    .sort();
}

// --- schema normalization -------------------------------------------------

/**
 * The alternatives a schema offers. Spellings of the same thing end up equal:
 * null is folded into the types of the other alternatives, and a union of
 * literals becomes a single enum.
 */
function expand(schema: unknown, root: Json): Shape[] {
  const all = alternatives(schema, root).map(toShape);
  const nullable = all.some(({ types }) => types?.has('null'));
  const shapes = all
    .map((shape) => ({ ...shape, types: shape.types && new Set([...shape.types].filter((type) => type !== 'null')) }))
    .filter(({ types }) => types?.size !== 0);
  const withNull = (types: Types) => (nullable && types ? new Set([...types, 'null']) : types);

  if (shapes.length === 0) {
    return [{ node: flatten(schema, root), types: new Set(nullable ? ['null'] : []), inferred: false }];
  }
  if (shapes.length > 1 && shapes.every(({ values }) => values)) {
    return [
      {
        node: flatten(schema, root),
        types: withNull(union(shapes)),
        inferred: shapes.some(({ inferred }) => inferred),
        values: shapes.flatMap(({ values }) => values ?? []),
      },
    ];
  }
  return shapes.map((shape) => ({ ...shape, types: withNull(shape.types) }));
}

function alternatives(schema: unknown, root: Json, seen: ReadonlySet<unknown> = new Set()): Json[] {
  if (isObject(schema) && seen.has(schema)) return [];
  const { anyOf, ...node } = flatten(schema, root);
  const { oneOf, ...own } = node;
  const branches = Array.isArray(anyOf) ? anyOf : oneOf;
  if (!Array.isArray(branches) || branches.length === 0) return [node];
  const inner = new Set(seen).add(schema);
  return branches.flatMap((branch) => alternatives(branch, root, inner).map((item) => merge(item, own)));
}

/** Resolves local $refs and merges allOf into a single node. */
function flatten(schema: unknown, root: Json, seen: ReadonlySet<unknown> = new Set()): Json {
  if (schema === false) return { type: [] };
  if (!isObject(schema) || seen.has(schema)) return {};
  const inner = new Set(seen).add(schema);
  let node = schema;
  const referenced = resolveRef(node, root);
  if (referenced) {
    const { $ref, ...own } = node;
    node = merge(flatten(referenced, root, inner), own);
  }
  if (Array.isArray(node.allOf)) {
    const { allOf, ...own } = node;
    node = merge(node.allOf.map((part) => flatten(part, root, inner)).reduce(merge, {}), own);
  }
  return node;
}

/** Combines two nodes that both apply. `own` wins where they overlap. */
function merge(base: Json, own: Json): Json {
  const merged = { ...base, ...own };
  if (isObject(base.properties) && isObject(own.properties)) merged.properties = { ...base.properties, ...own.properties };
  if (Array.isArray(base.required) && Array.isArray(own.required)) merged.required = [...base.required, ...own.required];
  return merged;
}

function toShape(node: Json): Shape {
  const values = Array.isArray(node.enum) ? node.enum : Object.hasOwn(node, 'const') ? [node.const] : undefined;
  const declared = typeof node.type === 'string' ? [node.type] : Array.isArray(node.type) ? node.type.filter(isString) : undefined;
  const types = declared ?? values?.map(typeOf);
  return {
    node,
    types: types && new Set(node.nullable === true ? [...types, 'null'] : types),
    inferred: declared === undefined && values !== undefined,
    // Whether null is allowed is tracked in `types`.
    values: values?.filter((value) => value !== null),
  };
}

function typeOf(value: unknown): string {
  if (value === null) return 'null';
  return Array.isArray(value) ? 'array' : typeof value;
}

function perType(shape: Shape): Shape[] {
  if (!shape.types || shape.types.size < 2) return [shape];
  return [...shape.types].map((type) => ({ ...shape, types: new Set([type]), values: type === 'null' ? undefined : shape.values }));
}

function union(shapes: Shape[]): Types {
  const types = new Set<string>();
  for (const shape of shapes) {
    if (!shape.types) return undefined;
    for (const type of shape.types) types.add(type);
  }
  return types;
}

/** Whether everything of type `inner` is also of type `outer`. */
function covers(outer: Types, inner: Types): boolean {
  if (!outer) return true;
  if (!inner) return false;
  return [...inner].every((type) => outer.has(type) || (type === 'integer' && outer.has('number')));
}

function accepts({ types }: Shape, type: string): boolean {
  return !types || types.has(type);
}

function integerAsNumber(types: Types): Types {
  return types && new Set([...types].map((type) => (type === 'integer' ? 'number' : type)));
}

function label(shapes: Shape[]): string {
  const types = union(shapes);
  if (!types) return 'any';
  return types.size === 0 ? 'never' : [...types].sort().join(' | ');
}

function requiredNames(node: Json): Set<string> {
  return new Set(Array.isArray(node.required) ? node.required.filter(isString) : []);
}

function list(values: unknown[]): string {
  return values.map((value) => JSON.stringify(value)).join(', ');
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}
