import { isDeepStrictEqual } from 'node:util';
import {
  type CallToolResult,
  ErrorCode,
  type GetPromptResult,
  McpError,
  type ReadResourceResult,
} from '@modelcontextprotocol/sdk/types.js';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { errorMessage, type ServerSnapshot } from './client.js';

const JSON_TYPES = ['string', 'number', 'integer', 'boolean', 'object', 'array', 'null'] as const;

const JsonAssertionSchema = z.strictObject({
  path: z.string(),
  equals: z.unknown().optional(),
  exists: z.boolean().optional(),
  type: z.enum(JSON_TYPES).optional(),
});

const RegexSchema = z.string().superRefine((pattern, context) => {
  try {
    new RegExp(pattern, 'u');
  } catch (error) {
    context.addIssue({ code: 'custom', message: errorMessage(error) });
  }
});

const CaseSchema = z
  .strictObject({
    title: z.string().optional(),
    kind: z.enum(['tool', 'resource', 'prompt']).default('tool'),
    name: z.string().min(1).optional(),
    uri: z.string().min(1).optional(),
    args: z.record(z.string(), z.unknown()).optional(),
    expectError: z.boolean().default(false),
    maxLatencyMs: z.number().positive().optional(),
    contains: z.array(z.string()).optional(),
    notContains: z.array(z.string()).optional(),
    matches: z.array(RegexSchema).optional(),
    json: z.array(JsonAssertionSchema).optional(),
  })
  .superRefine((value, context) => {
    const key = value.kind === 'resource' ? 'uri' : 'name';
    if (value[key] === undefined) {
      context.addIssue({ code: 'custom', path: [key], message: `A ${value.kind} case needs "${key}"` });
    }
  });

const ContractSchema = z
  .strictObject({
    expect: z
      .strictObject({
        tools: z.array(z.string()).optional(),
        resources: z.array(z.string()).optional(),
        prompts: z.array(z.string()).optional(),
      })
      .default({}),
    cases: z.array(CaseSchema).default([]),
  })
  .refine((value) => value.cases.length > 0 || Object.values(value.expect).some((names) => names.length > 0), {
    message: 'Contract checks nothing: add entries under "expect" or "cases"',
  });

export type Contract = z.output<typeof ContractSchema>;
export type ContractInput = z.input<typeof ContractSchema>;
export type ContractCase = z.output<typeof CaseSchema>;
export type JsonAssertion = z.output<typeof JsonAssertionSchema>;

export interface ExpectationResult {
  kind: 'tool' | 'resource' | 'prompt';
  name: string;
  passed: boolean;
}

export interface CaseResult {
  title: string;
  kind: ContractCase['kind'];
  passed: boolean;
  latencyMs: number;
  failures: string[];
}

export interface ContractReport {
  passed: boolean;
  total: number;
  failed: number;
  expectations: ExpectationResult[];
  cases: CaseResult[];
}

/** The part of `ProbeClient` contracts need. Implement it to run contracts against a stub. */
export interface ContractClient {
  discover(): Promise<ServerSnapshot>;
  callTool(name: string, args?: Record<string, unknown>): Promise<CallToolResult>;
  readResource(uri: string): Promise<ReadResourceResult>;
  getPrompt(name: string, args?: Record<string, string>): Promise<GetPromptResult>;
}

export class ContractParseError extends Error {
  override name = 'ContractParseError';
}

/** Parses a contract from YAML or JSON text (JSON is a subset of YAML). */
export function parseContract(source: string): Contract {
  let data: unknown;
  try {
    data = parseYaml(source);
  } catch (error) {
    throw new ContractParseError(`Contract is not valid YAML or JSON: ${errorMessage(error)}`);
  }
  return validateContract(data);
}

export function validateContract(data: unknown): Contract {
  const result = ContractSchema.safeParse(data);
  if (result.success) return result.data;
  const issues = result.error.issues.map((issue) => `  ${issue.path.join('.') || '(root)'}: ${issue.message}`);
  throw new ContractParseError(`Invalid contract:\n${issues.join('\n')}`);
}

/** Runs every case in order, one at a time, so latencies are not skewed by each other. */
export async function runContracts(client: ContractClient, input: ContractInput): Promise<ContractReport> {
  const contract = validateContract(input);
  const expectations = await checkExpectations(client, contract.expect);
  const cases: CaseResult[] = [];
  for (const testCase of contract.cases) cases.push(await runCase(client, testCase));

  const results = [...expectations, ...cases];
  const failed = results.filter((result) => !result.passed).length;
  return { passed: failed === 0, total: results.length, failed, expectations, cases };
}

async function checkExpectations(client: ContractClient, expect: Contract['expect']): Promise<ExpectationResult[]> {
  const { tools = [], resources = [], prompts = [] } = expect;
  if (tools.length + resources.length + prompts.length === 0) return [];

  const snapshot = await client.discover();
  const available = {
    tool: new Set(snapshot.tools.map((tool) => tool.name)),
    resource: new Set([
      ...snapshot.resources.map((resource) => resource.uri),
      ...snapshot.resourceTemplates.map((template) => template.uriTemplate),
    ]),
    prompt: new Set(snapshot.prompts.map((prompt) => prompt.name)),
  };
  const check = (kind: ExpectationResult['kind'], names: string[]) =>
    names.map((name) => ({ kind, name, passed: available[kind].has(name) }));
  return [...check('tool', tools), ...check('resource', resources), ...check('prompt', prompts)];
}

interface Outcome {
  isError: boolean;
  text: string;
  /** Parsed output for `json` assertions; undefined when nothing parses. */
  json: () => unknown;
}

async function runCase(client: ContractClient, testCase: ContractCase): Promise<CaseResult> {
  const title = testCase.title ?? `${testCase.kind} ${testCase.name ?? testCase.uri}`;
  const started = performance.now();
  let outcome: Outcome | undefined;
  const failures: string[] = [];
  try {
    outcome = await execute(client, testCase);
  } catch (error) {
    if (isServerError(error)) {
      outcome = { isError: true, text: error.message, json: () => undefined };
    } else {
      // A timeout or dropped connection is never the error a contract expects.
      failures.push(`Request failed: ${errorMessage(error)}`);
    }
  }
  const latencyMs = Math.round((performance.now() - started) * 100) / 100;

  if (outcome) failures.push(...checkOutcome(testCase, outcome));
  if (testCase.maxLatencyMs !== undefined && latencyMs > testCase.maxLatencyMs) {
    failures.push(`Took ${latencyMs} ms (limit ${testCase.maxLatencyMs} ms)`);
  }
  return { title, kind: testCase.kind, passed: failures.length === 0, latencyMs, failures };
}

function isServerError(error: unknown): error is McpError {
  return (
    error instanceof McpError && error.code !== ErrorCode.RequestTimeout && error.code !== ErrorCode.ConnectionClosed
  );
}

async function execute(client: ContractClient, testCase: ContractCase): Promise<Outcome> {
  const { kind, name = '', uri = '', args } = testCase;
  if (kind === 'resource') {
    const { contents } = await client.readResource(uri);
    return fromTexts(contents.flatMap((item) => ('text' in item ? [item.text] : [])));
  }
  if (kind === 'prompt') {
    const { messages } = await client.getPrompt(name, stringifyArgs(args));
    return fromTexts(messages.flatMap(({ content }) => contentText(content)));
  }
  const result = await client.callTool(name, args);
  return fromTexts((result.content ?? []).flatMap(contentText), result.isError === true, result.structuredContent);
}

function contentText(content: CallToolResult['content'][number]): string[] {
  if (content.type === 'text') return [content.text];
  if (content.type === 'resource' && 'text' in content.resource) return [content.resource.text];
  return [];
}

function fromTexts(texts: string[], isError = false, structured?: unknown): Outcome {
  const text = texts.length === 0 && structured !== undefined ? JSON.stringify(structured) : texts.join('\n');
  return {
    isError,
    text,
    json: () => {
      for (const candidate of [text, ...texts]) {
        try {
          return JSON.parse(candidate);
        } catch {
          // Not JSON; try the next block.
        }
      }
      return structured;
    },
  };
}

/** Prompt arguments are strings on the wire. */
function stringifyArgs(args: Record<string, unknown> = {}): Record<string, string> {
  return Object.fromEntries(
    Object.entries(args).map(([key, value]) => [key, typeof value === 'string' ? value : JSON.stringify(value)]),
  );
}

function checkOutcome(testCase: ContractCase, outcome: Outcome): string[] {
  const { text, isError } = outcome;
  const failures: string[] = [];
  if (isError && !testCase.expectError) failures.push(`Returned an error: ${preview(text)}`);
  if (!isError && testCase.expectError) failures.push('Expected an error, but the call succeeded');

  for (const part of testCase.contains ?? []) {
    if (!text.includes(part)) failures.push(`Expected output to contain ${preview(part)}; got ${preview(text)}`);
  }
  for (const part of testCase.notContains ?? []) {
    if (text.includes(part)) failures.push(`Expected output not to contain ${preview(part)}`);
  }
  for (const pattern of testCase.matches ?? []) {
    if (!new RegExp(pattern, 'u').test(text)) {
      failures.push(`Expected output to match /${pattern}/; got ${preview(text)}`);
    }
  }
  if (testCase.json?.length) {
    const data = outcome.json();
    if (data === undefined) failures.push(`Expected JSON output; got ${preview(text)}`);
    else for (const assertion of testCase.json) failures.push(...checkJson(data, assertion));
  }
  return failures;
}

export function checkJson(data: unknown, assertion: JsonAssertion): string[] {
  const { path, type } = assertion;
  const label = path === '' ? 'JSON root' : `JSON path "${path}"`;
  const found = lookupPath(data, path);

  if (assertion.exists === false) return found.exists ? [`${label} should not exist`] : [];
  if (!found.exists) return [`${label} does not exist`];

  const failures: string[] = [];
  if (type !== undefined && !hasType(found.value, type)) {
    failures.push(`${label} should be ${type}, got ${typeName(found.value)}`);
  }
  if ('equals' in assertion && !isDeepStrictEqual(found.value, assertion.equals)) {
    failures.push(`${label} should equal ${preview(assertion.equals)}, got ${preview(found.value)}`);
  }
  return failures;
}

/** Resolves `user.tags.0` or `user.tags[0]`. An empty path or `$` is the root; `\.` is a literal dot. */
export function lookupPath(data: unknown, path: string): { exists: boolean; value?: unknown } {
  let current = data;
  for (const key of splitPath(path)) {
    if (typeof current !== 'object' || current === null || !Object.hasOwn(current, key)) return { exists: false };
    if (Array.isArray(current) && !/^\d+$/.test(key)) return { exists: false };
    current = (current as Record<string, unknown>)[key];
  }
  return { exists: true, value: current };
}

function splitPath(path: string): string[] {
  const relative = path.replace(/^\$(?=$|[.[])\.?/, '').replace(/\[(\d+)\]/g, '.$1').replace(/^\./, '');
  if (relative === '') return [];
  return relative.split(/(?<!\\)\./).map((key) => key.replaceAll('\\.', '.'));
}

function typeName(value: unknown): string {
  if (value === null) return 'null';
  return Array.isArray(value) ? 'array' : typeof value;
}

function hasType(value: unknown, type: (typeof JSON_TYPES)[number]): boolean {
  return type === 'integer' ? Number.isInteger(value) : typeName(value) === type;
}

function preview(value: unknown): string {
  const text = JSON.stringify(value) ?? String(value);
  return text.length > 200 ? `${text.slice(0, 200)}...` : text;
}
