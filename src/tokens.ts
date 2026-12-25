import type { PromptInfo, ResourceInfo, ResourceTemplateInfo, ServerSnapshot, ToolInfo } from './client.js';

export const CONTEXT_WINDOWS = [128_000, 200_000] as const;
export const DEFAULT_WARN_TOKENS = 4_000;
export const DEFAULT_MAX_TOKENS = 12_000;

/*
 * Splits text roughly where BPE tokenizers do. Alternatives, in order:
 *   1. a run of Latin letters, already cut at camelCase boundaries
 *      ("getHTTPServer" -> get, HTTP, Server); "_" and "-" fall to rule 5
 *   2. digits
 *   3. whitespace
 *   4. a run of letters and marks from any other script
 *   5. a run of ASCII punctuation
 *   6. any other single code point (emoji, symbols)
 */
const SEGMENTS =
  /(\p{Lu}+(?!\p{Ll})|\p{Lu}?\p{Ll}+|\p{Lu})|(\p{Nd}+)|(\s+)|([\p{L}\p{M}]+)|([!-/:-@[-`{-~]+)|(.)/gsu;
const DENSE_SCRIPTS = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u;

/**
 * Estimates how many tokens a language model spends on `text`.
 *
 * Deterministic and dependency-free. This is a heuristic, not a tokenizer: it
 * models how byte-pair encoders segment text, with weights calibrated against
 * o200k_base (see the README for measured error). Use it for budgets and comparisons, not for billing.
 */
export function estimateTokens(text: string): number {
  let total = 0;
  let previousEnd = -1;
  for (const match of text.matchAll(SEGMENTS)) {
    const [segment, word, digits, space, letters, punctuation] = match;
    if (word !== undefined) total += wordCost(word);
    else if (digits !== undefined) total += Math.ceil(digits.length / 3);
    else if (space !== undefined) total += spaceCost(space);
    else if (letters !== undefined) total += foreignCost(letters);
    else if (punctuation !== undefined) total += Math.ceil(punctuation.length / 4);
    else total += segment.length;
    previousEnd = match.index + segment.length;
  }
  return previousEnd < 0 ? 0 : Math.max(1, Math.ceil(total));
}

/** Common words are one token; long or unusual ones split into pieces. */
function wordCost(word: string): number {
  const isAcronym = word.length > 1 && word === word.toUpperCase();
  if (isAcronym) return Math.ceil(word.length / 4);
  return word.length <= 12 ? 1 : Math.ceil(word.length / 6);
}

/** A single space merges into the next word; line breaks and indentation cost one token per run. */
function spaceCost(space: string): number {
  return space === ' ' ? 0 : 1;
}

/** Hebrew, Arabic, Cyrillic, ...: about two letters per token. CJK and Thai: about one. */
function foreignCost(letters: string): number {
  let cost = 0;
  for (const char of letters) {
    if (DENSE_SCRIPTS.test(char) || /\p{M}/u.test(char)) cost += 1;
    else cost += 0.45;
  }
  return Math.max(1, cost);
}

export type BudgetStatus = 'ok' | 'warning' | 'exceeded';

export interface TokenBudget {
  warnTokens: number;
  maxTokens: number;
  status: BudgetStatus;
}

export interface TokenCost {
  name: string;
  tokens: number;
}

export interface ToolTokenCost extends TokenCost {
  descriptionTokens: number;
  schemaTokens: number;
  /** Share of the whole catalog, 0-100. */
  percentOfCatalog: number;
}

export interface TokenReport {
  /** Whole catalog: instructions, tools, resources, resource templates and prompts. */
  total: number;
  instructions: number;
  toolsTotal: number;
  resourcesTotal: number;
  promptsTotal: number;
  /** Heaviest first. */
  tools: ToolTokenCost[];
  /** Resources and resource templates, heaviest first. */
  resources: TokenCost[];
  /** Heaviest first. */
  prompts: TokenCost[];
  contextWindows: Array<{ size: number; percent: number }>;
  budget: TokenBudget;
}

export interface BudgetOptions {
  /** Catalog size that triggers a warning. Default 4000. */
  warnTokens?: number;
  /** Catalog size that fails the audit. Default 12000. */
  maxTokens?: number;
}

export function analyzeTokens(snapshot: ServerSnapshot, options: BudgetOptions = {}): TokenReport {
  const instructions = estimateTokens(snapshot.instructions ?? '');
  const tools = snapshot.tools.map(toolCost).sort(heaviestFirst);
  const resources = [...snapshot.resources, ...snapshot.resourceTemplates].map(resourceCost).sort(heaviestFirst);
  const prompts = snapshot.prompts.map(promptCost).sort(heaviestFirst);

  const toolsTotal = sum(tools);
  const resourcesTotal = sum(resources);
  const promptsTotal = sum(prompts);
  const total = instructions + toolsTotal + resourcesTotal + promptsTotal;

  return {
    total,
    instructions,
    toolsTotal,
    resourcesTotal,
    promptsTotal,
    tools: tools.map((tool) => ({ ...tool, percentOfCatalog: percent(tool.tokens, total) })),
    resources,
    prompts,
    contextWindows: CONTEXT_WINDOWS.map((size) => ({ size, percent: percent(total, size) })),
    budget: evaluateBudget(total, options),
  };
}

export function evaluateBudget(total: number, options: BudgetOptions = {}): TokenBudget {
  const maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;
  const warnTokens = Math.min(options.warnTokens ?? DEFAULT_WARN_TOKENS, maxTokens);
  const status = total > maxTokens ? 'exceeded' : total > warnTokens ? 'warning' : 'ok';
  return { warnTokens, maxTokens, status };
}

function toolCost(tool: ToolInfo): Omit<ToolTokenCost, 'percentOfCatalog'> {
  const { name, description, inputSchema } = tool;
  return {
    name,
    tokens: estimateJson({ name, description, inputSchema }),
    descriptionTokens: estimateTokens(description ?? ''),
    schemaTokens: inputSchema === undefined ? 0 : estimateJson(inputSchema),
  };
}

function resourceCost(resource: ResourceInfo | ResourceTemplateInfo): TokenCost {
  const uri = String('uriTemplate' in resource ? resource.uriTemplate : resource.uri);
  const { name, description, mimeType } = resource;
  return { name: uri, tokens: estimateJson({ uri, name, description, mimeType }) };
}

function promptCost(prompt: PromptInfo): TokenCost {
  const { name, description } = prompt;
  return { name, tokens: estimateJson({ name, description, arguments: prompt.arguments }) };
}

function estimateJson(value: unknown): number {
  return estimateTokens(JSON.stringify(value));
}

function heaviestFirst(a: TokenCost, b: TokenCost): number {
  return b.tokens - a.tokens || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

function sum(costs: TokenCost[]): number {
  return costs.reduce((total, cost) => total + cost.tokens, 0);
}

function percent(part: number, whole: number): number {
  return whole === 0 ? 0 : Math.round((part / whole) * 10_000) / 100;
}
