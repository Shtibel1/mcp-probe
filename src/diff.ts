import type { PromptInfo } from './client.js';
import { diffInputSchemas, SCHEMA_CHANGE_KINDS } from './schema-diff.js';
import { type CatalogSnapshot, canonical } from './snapshot.js';

/** Every kind of change a diff reports, and whether it breaks existing callers. */
export const CHANGE_KINDS = {
  'tool-removed': true,
  'resource-removed': true,
  'resource-template-removed': true,
  'prompt-removed': true,
  'argument-removed': true,
  'required-argument-added': true,
  'argument-now-required': true,
  'tool-added': false,
  'resource-added': false,
  'resource-template-added': false,
  'prompt-added': false,
  'optional-argument-added': false,
  'argument-now-optional': false,
  'output-schema-changed': false,
  'metadata-changed': false,
  'instructions-changed': false,
  ...SCHEMA_CHANGE_KINDS,
} as const satisfies Record<string, boolean>;

export type ChangeKind = keyof typeof CHANGE_KINDS;

export interface CatalogChange {
  kind: ChangeKind;
  /** What changed, e.g. `tool:get_user` or `resource:config://app`. */
  target: string;
  message: string;
}

export interface TokenDelta {
  baseline: number;
  target: number;
  /** Target minus baseline; negative when the catalog shrank. */
  delta: number;
  /** Change relative to the baseline, or null when the baseline is 0. */
  percent: number | null;
}

export interface ToolTokenDelta extends TokenDelta {
  name: string;
}

export interface TokenDiff extends TokenDelta {
  categories: Record<'instructions' | 'tools' | 'resources' | 'prompts', TokenDelta>;
  /** Tools whose cost changed, including added and removed ones. Largest change first. */
  tools: ToolTokenDelta[];
  /** The limit from `maxTokenDelta`, if one was set. */
  maxDelta?: number;
  /** Whether the total grew by more than `maxDelta`. */
  exceeded: boolean;
}

export interface DiffOptions {
  /** Report breaking changes without failing. */
  allowBreaking?: boolean;
  /** Fail when the total grows by more than this many tokens. */
  maxTokenDelta?: number;
}

export interface SnapshotDiff {
  passed: boolean;
  allowBreaking: boolean;
  baseline: CatalogSnapshot['server'];
  target: CatalogSnapshot['server'];
  breaking: CatalogChange[];
  nonBreaking: CatalogChange[];
  tokens: TokenDiff;
}

type Report = (kind: ChangeKind, target: string, message: string) => void;

/** Compares two snapshots and sorts the changes by whether they break existing callers. */
export function diffSnapshots(baseline: CatalogSnapshot, target: CatalogSnapshot, options: DiffOptions = {}): SnapshotDiff {
  const breaking: CatalogChange[] = [];
  const nonBreaking: CatalogChange[] = [];
  const report: Report = (kind, subject, message) => {
    (CHANGE_KINDS[kind] ? breaking : nonBreaking).push({ kind, target: subject, message });
  };

  if ((baseline.instructions ?? '') !== (target.instructions ?? '')) {
    report('instructions-changed', 'server', 'Changed the server instructions');
  }
  diffTools(baseline, target, report);
  diffResources(baseline, target, report);
  diffPrompts(baseline, target, report);

  const allowBreaking = options.allowBreaking ?? false;
  const tokens = diffTokens(baseline.tokens, target.tokens, options.maxTokenDelta);
  return {
    passed: (allowBreaking || breaking.length === 0) && !tokens.exceeded,
    allowBreaking,
    baseline: baseline.server,
    target: target.server,
    breaking,
    nonBreaking,
    tokens,
  };
}

function diffTools(baseline: CatalogSnapshot, target: CatalogSnapshot, report: Report): void {
  const { removed, kept, added } = match(baseline.tools, target.tools, ({ name }) => name);
  for (const { name } of removed) report('tool-removed', `tool:${name}`, 'Removed the tool');
  for (const [before, after] of kept) {
    const subject = `tool:${after.name}`;
    for (const { kind, message } of diffInputSchemas(before.inputSchema, after.inputSchema)) report(kind, subject, message);
    if (differs(before.outputSchema, after.outputSchema)) report('output-schema-changed', subject, 'Changed the output schema');
    diffMetadata(subject, before, after, ['title', 'description', 'annotations'], report);
  }
  for (const { name } of added) report('tool-added', `tool:${name}`, 'Added the tool');
}

function diffResources(baseline: CatalogSnapshot, target: CatalogSnapshot, report: Report): void {
  const fields = ['name', 'title', 'description', 'mimeType', 'annotations'] as const;

  const resources = match(baseline.resources, target.resources, ({ uri }) => uri);
  for (const { uri } of resources.removed) report('resource-removed', `resource:${uri}`, 'Removed the resource');
  for (const [before, after] of resources.kept) diffMetadata(`resource:${after.uri}`, before, after, fields, report);
  for (const { uri } of resources.added) report('resource-added', `resource:${uri}`, 'Added the resource');

  const templates = match(baseline.resourceTemplates, target.resourceTemplates, ({ uriTemplate }) => uriTemplate);
  const subject = (uriTemplate: string) => `resource-template:${uriTemplate}`;
  for (const { uriTemplate } of templates.removed) {
    report('resource-template-removed', subject(uriTemplate), 'Removed the resource template');
  }
  for (const [before, after] of templates.kept) diffMetadata(subject(after.uriTemplate), before, after, fields, report);
  for (const { uriTemplate } of templates.added) {
    report('resource-template-added', subject(uriTemplate), 'Added the resource template');
  }
}

function diffPrompts(baseline: CatalogSnapshot, target: CatalogSnapshot, report: Report): void {
  const { removed, kept, added } = match(baseline.prompts, target.prompts, ({ name }) => name);
  for (const { name } of removed) report('prompt-removed', `prompt:${name}`, 'Removed the prompt');
  for (const [before, after] of kept) {
    diffArguments(`prompt:${after.name}`, before, after, report);
    diffMetadata(`prompt:${after.name}`, before, after, ['title', 'description'], report);
  }
  for (const { name } of added) report('prompt-added', `prompt:${name}`, 'Added the prompt');
}

function diffArguments(subject: string, before: PromptInfo, after: PromptInfo, report: Report): void {
  const { removed, kept, added } = match(before.arguments ?? [], after.arguments ?? [], ({ name }) => name);
  for (const { name } of removed) report('argument-removed', subject, `Removed argument "${name}"`);
  for (const [old, next] of kept) {
    if (next.required && !old.required) report('argument-now-required', subject, `Argument "${next.name}" is now required`);
    if (old.required && !next.required) report('argument-now-optional', subject, `Argument "${next.name}" is now optional`);
    diffMetadata(subject, old, next, ['title', 'description'], report, ` of argument "${next.name}"`);
  }
  for (const { name, required } of added) {
    if (required) report('required-argument-added', subject, `Added required argument "${name}"`);
    else report('optional-argument-added', subject, `Added optional argument "${name}"`);
  }
}

function diffMetadata<T extends object>(
  subject: string,
  before: T,
  after: T,
  fields: ReadonlyArray<keyof T & string>,
  report: Report,
  suffix = '',
): void {
  const changed = fields.filter((field) => differs(before[field], after[field]));
  if (changed.length > 0) report('metadata-changed', subject, `Changed ${changed.join(', ')}${suffix}`);
}

function differs(before: unknown, after: unknown): boolean {
  return canonical(before) !== canonical(after);
}

/**
 * Pairs entries by key. A faulty server can list a name twice: exact copies
 * count once, and different entries under one name are paired in order.
 */
function match<T>(before: T[], after: T[], key: (item: T) => string): { removed: T[]; kept: Array<[T, T]>; added: T[] } {
  const [old, next] = [index(before, key), index(after, key)];
  const kept: Array<[T, T]> = [];
  for (const [id, item] of old) {
    const other = next.get(id);
    if (other !== undefined) kept.push([item, other]);
  }
  return {
    removed: [...old].filter(([id]) => !next.has(id)).map(([, item]) => item),
    kept,
    added: [...next].filter(([id]) => !old.has(id)).map(([, item]) => item),
  };
}

function index<T>(items: T[], key: (item: T) => string): Map<string, T> {
  const entries = new Map<string, T>();
  const copies = new Set<string>();
  const counts = new Map<string, number>();
  for (const item of items) {
    const content = canonical(item);
    if (copies.has(content)) continue;
    copies.add(content);
    const name = key(item);
    const count = counts.get(name) ?? 0;
    counts.set(name, count + 1);
    entries.set(JSON.stringify([name, count]), item);
  }
  return entries;
}

function diffTokens(before: CatalogSnapshot['tokens'], after: CatalogSnapshot['tokens'], maxDelta?: number): TokenDiff {
  const total = tokenDelta(before.total, after.total);
  const [old, next] = [costByName(before), costByName(after)];
  const tools = [...new Set([...old.keys(), ...next.keys()])]
    .map((name) => ({ name, ...tokenDelta(old.get(name) ?? 0, next.get(name) ?? 0) }))
    .filter(({ delta }) => delta !== 0)
    .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta) || (a.name < b.name ? -1 : 1));

  return {
    ...total,
    categories: {
      instructions: tokenDelta(before.instructions, after.instructions),
      tools: tokenDelta(before.tools, after.tools),
      resources: tokenDelta(before.resources, after.resources),
      prompts: tokenDelta(before.prompts, after.prompts),
    },
    tools,
    ...(maxDelta !== undefined && { maxDelta }),
    exceeded: maxDelta !== undefined && total.delta > maxDelta,
  };
}

function costByName({ byTool }: CatalogSnapshot['tokens']): Map<string, number> {
  const costs = new Map<string, number>();
  for (const { name, tokens } of byTool) costs.set(name, (costs.get(name) ?? 0) + tokens);
  return costs;
}

function tokenDelta(baseline: number, target: number): TokenDelta {
  const delta = target - baseline;
  return { baseline, target, delta, percent: baseline === 0 ? null : Math.round((delta / baseline) * 10_000) / 100 };
}
