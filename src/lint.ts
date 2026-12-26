import type { ServerSnapshot, ToolInfo } from './client.js';
import { analyzeTokens, type BudgetOptions } from './tokens.js';

export type Severity = 'error' | 'warning' | 'info';

/** Every rule with its usual severity. `tool-name-format` can also report warnings. */
export const LINT_RULES = {
  'duplicate-tool-name': 'error',
  'tool-name-format': 'error',
  'tool-description-missing': 'error',
  'tool-description-short': 'warning',
  'tool-description-long': 'warning',
  'input-schema-type': 'error',
  'required-property-undefined': 'error',
  'property-description-missing': 'warning',
  'array-items-missing': 'warning',
  'tool-annotations-missing': 'info',
  'resource-description-missing': 'info',
  'prompt-description-missing': 'info',
  'token-budget-warning': 'warning',
  'token-budget-exceeded': 'error',
} as const satisfies Record<string, Severity>;

export type RuleId = keyof typeof LINT_RULES;

export interface LintFinding {
  id: RuleId;
  severity: Severity;
  /** What the finding is about, e.g. `tool:get_user` or `resource:config://app`. */
  target: string;
  message: string;
  suggestion: string;
}

export interface LintOptions extends BudgetOptions {
  disabledRules?: readonly RuleId[];
  /** Treat warnings as failures. */
  strict?: boolean;
}

export interface LintReport {
  passed: boolean;
  strict: boolean;
  counts: Record<Severity, number>;
  /** Errors first, then warnings, then info. */
  findings: LintFinding[];
  disabledRules: RuleId[];
}

const MIN_DESCRIPTION = 15;
const MAX_DESCRIPTION = 600;
const PORTABLE_NAME = /^[a-zA-Z0-9_-]{1,64}$/;
const SPEC_NAME = /^[a-zA-Z0-9_.-]{1,128}$/;
const HINTS = ['readOnlyHint', 'destructiveHint', 'idempotentHint'];
const SEVERITY_ORDER: Record<Severity, number> = { error: 0, warning: 1, info: 2 };

type Report = (id: RuleId, target: string, message: string, suggestion: string, severity?: Severity) => void;
export type Json = Record<string, unknown>;

export function isRuleId(value: string): value is RuleId {
  return Object.hasOwn(LINT_RULES, value);
}

export function lintSnapshot(snapshot: ServerSnapshot, options: LintOptions = {}): LintReport {
  const disabled = new Set<RuleId>(options.disabledRules);
  const strict = options.strict ?? false;
  const findings: LintFinding[] = [];
  const report: Report = (id, target, message, suggestion, severity = LINT_RULES[id]) => {
    if (!disabled.has(id)) findings.push({ id, severity, target, message, suggestion });
  };

  lintDuplicateNames(snapshot.tools, report);
  for (const tool of snapshot.tools) lintTool(tool, report);
  lintResources(snapshot, report);
  lintPrompts(snapshot, report);
  lintBudget(snapshot, options, report);

  findings.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  const counts = { error: 0, warning: 0, info: 0 };
  for (const finding of findings) counts[finding.severity] += 1;

  return {
    passed: counts.error === 0 && (!strict || counts.warning === 0),
    strict,
    counts,
    findings,
    disabledRules: [...disabled],
  };
}

function lintDuplicateNames(tools: ToolInfo[], report: Report): void {
  const seen = new Map<string, number>();
  for (const { name } of tools) seen.set(name, (seen.get(name) ?? 0) + 1);
  for (const [name, count] of seen) {
    if (count > 1) {
      report(
        'duplicate-tool-name',
        `tool:${name}`,
        `${count} tools share the name "${name}".`,
        'Give every tool a unique name; clients can only reach one of them.',
      );
    }
  }
}

function lintTool(tool: ToolInfo, report: Report): void {
  const target = `tool:${tool.name}`;

  if (!PORTABLE_NAME.test(tool.name)) {
    const allowedBySpec = SPEC_NAME.test(tool.name);
    report(
      'tool-name-format',
      target,
      allowedBySpec
        ? 'Name is valid MCP, but several model APIs reject dots and names over 64 characters.'
        : 'Name must be 1-64 characters from a-z, A-Z, 0-9, "_" and "-".',
      'Use a short snake_case name such as "get_user".',
      allowedBySpec ? 'warning' : 'error',
    );
  }

  const description = tool.description?.trim() ?? '';
  if (description === '') {
    report(
      'tool-description-missing',
      target,
      'Tool has no description.',
      'Say what the tool does and when to use it; models choose tools by description.',
    );
  } else if (description.length < MIN_DESCRIPTION) {
    report(
      'tool-description-short',
      target,
      `Description is only ${description.length} characters.`,
      'Add what the tool returns and when to use it.',
    );
  } else if (description.length > MAX_DESCRIPTION) {
    report(
      'tool-description-long',
      target,
      `Description is ${description.length} characters (limit ${MAX_DESCRIPTION}).`,
      'Every session pays for this text; move details to parameter descriptions or a resource.',
    );
  }

  if (!HINTS.some((hint) => typeof tool.annotations?.[hint] === 'boolean')) {
    report(
      'tool-annotations-missing',
      target,
      'Tool declares no readOnlyHint, destructiveHint or idempotentHint.',
      'Add annotations so clients can decide when to ask the user for confirmation.',
    );
  }

  const schema = tool.inputSchema;
  if (!isObject(schema) || schema.type !== 'object') {
    const found = isObject(schema) ? (JSON.stringify(schema.type) ?? 'no type') : 'no schema object';
    report(
      'input-schema-type',
      target,
      `inputSchema root must have type "object" (found ${found}).`,
      'Wrap the parameters in { "type": "object", "properties": { ... } }.',
    );
  }
  if (isObject(schema)) lintSchema(schema, schema, '', new Set(), target, report);
}

/** Checks one schema node, then everything nested in it. `inherited` holds property names declared by enclosing nodes. */
function lintSchema(
  node: Json,
  root: Json,
  path: string,
  inherited: ReadonlySet<string>,
  target: string,
  report: Report,
): void {
  const at = path === '' ? '' : ` in "${path}"`;
  const known = new Set([...inherited, ...declaredProperties(node, root)]);

  if (Array.isArray(node.required) && !isObject(node.patternProperties)) {
    for (const name of node.required) {
      if (typeof name === 'string' && !known.has(name)) {
        report(
          'required-property-undefined',
          target,
          `"${name}" is required${at} but not defined in properties.`,
          `Define "${name}" in properties or remove it from required.`,
        );
      }
    }
  }

  const isArray = node.type === 'array' || (Array.isArray(node.type) && node.type.includes('array'));
  if (isArray && node.items === undefined && node.prefixItems === undefined) {
    report(
      'array-items-missing',
      target,
      path === '' ? 'Root array schema has no items.' : `Array "${path}" has no items schema.`,
      'Declare items so the model knows what to put in the array.',
    );
  }

  for (const [name, property] of Object.entries(asObject(node.properties))) {
    const propertyPath = path === '' ? name : `${path}.${name}`;
    if (!hasDescription(property, root)) {
      report(
        'property-description-missing',
        target,
        `Parameter "${propertyPath}" has no description.`,
        'Describe the expected value, including format and units.',
      );
    }
    if (isObject(property)) lintSchema(property, root, propertyPath, new Set(), target, report);
  }

  if (isObject(node.items)) lintSchema(node.items, root, `${path}[]`, new Set(), target, report);
  if (isObject(node.additionalProperties)) {
    lintSchema(node.additionalProperties, root, `${path}.*`, new Set(), target, report);
  }
  for (const branch of branches(node)) lintSchema(branch, root, path, known, target, report);
  for (const key of ['$defs', 'definitions']) {
    for (const [name, definition] of Object.entries(asObject(node[key]))) {
      if (isObject(definition)) lintSchema(definition, root, `${key}.${name}`, new Set(), target, report);
    }
  }
}

/** Property names a node declares itself, through anyOf/oneOf/allOf, or through a local $ref. */
function declaredProperties(node: Json, root: Json, visited = new Set<Json>()): string[] {
  if (visited.has(node)) return [];
  visited.add(node);
  const referenced = resolveRef(node, root);
  return [
    ...Object.keys(asObject(node.properties)),
    ...branches(node).flatMap((branch) => declaredProperties(branch, root, visited)),
    ...(referenced ? declaredProperties(referenced, root, visited) : []),
  ];
}

function hasDescription(property: unknown, root: Json): boolean {
  if (!isObject(property)) return false;
  const described = (node: Json | undefined) =>
    typeof node?.description === 'string' && node.description.trim() !== '';
  return described(property) || described(resolveRef(property, root));
}

export function resolveRef(node: Json, root: Json): Json | undefined {
  if (typeof node.$ref !== 'string' || !node.$ref.startsWith('#')) return undefined;
  let current: unknown = root;
  for (const part of node.$ref.slice(1).split('/').filter(Boolean)) {
    const key = part.replaceAll('~1', '/').replaceAll('~0', '~');
    if (!isObject(current) || !Object.hasOwn(current, key)) return undefined;
    current = current[key];
  }
  return isObject(current) ? current : undefined;
}

function branches(node: Json): Json[] {
  return [node.anyOf, node.oneOf, node.allOf].flatMap((list) => (Array.isArray(list) ? list.filter(isObject) : []));
}

function lintResources({ resources, resourceTemplates }: ServerSnapshot, report: Report): void {
  const entries = [
    ...resources.map(({ uri, description }) => ({ uri, description })),
    ...resourceTemplates.map(({ uriTemplate, description }) => ({ uri: uriTemplate, description })),
  ];
  for (const { uri, description } of entries) {
    if (!description?.trim()) {
      report(
        'resource-description-missing',
        `resource:${uri}`,
        'Resource has no description.',
        'Describe the content so clients can decide whether to load it.',
      );
    }
  }
}

function lintPrompts({ prompts }: ServerSnapshot, report: Report): void {
  for (const { name, description } of prompts) {
    if (!description?.trim()) {
      report(
        'prompt-description-missing',
        `prompt:${name}`,
        'Prompt has no description.',
        'Describe what the prompt is for; clients show this text to users.',
      );
    }
  }
}

function lintBudget(snapshot: ServerSnapshot, options: BudgetOptions, report: Report): void {
  const { total, tools, budget } = analyzeTokens(snapshot, options);
  if (budget.status === 'ok') return;
  const exceeded = budget.status === 'exceeded';
  const heaviest = tools.slice(0, 3).map((tool) => tool.name).join(', ');
  report(
    exceeded ? 'token-budget-exceeded' : 'token-budget-warning',
    'catalog',
    `Catalog costs about ${total} tokens (${exceeded ? 'limit' : 'warning threshold'} ${
      exceeded ? budget.maxTokens : budget.warnTokens
    }).`,
    heaviest ? `Trim the heaviest tools first: ${heaviest}.` : 'Shorten the server instructions and descriptions.',
  );
}

export function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function asObject(value: unknown): Json {
  return isObject(value) ? value : {};
}
