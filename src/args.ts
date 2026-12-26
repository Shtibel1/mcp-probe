import { parseArgs } from 'node:util';
import { DEFAULT_TIMEOUT_MS, type ProbeTarget } from './client.js';
import { isRuleId, LINT_RULES, type RuleId } from './lint.js';
import type { ProbeCommand } from './probe.js';
import { REPORT_FORMATS, type ReportFormat } from './reporters.js';
import { DEFAULT_MAX_TOKENS, DEFAULT_WARN_TOKENS } from './tokens.js';

export const HELP = `mcp-probe - audit Model Context Protocol servers

Usage:
  mcp-probe audit    (--stdio <cmd> | --url <url>) [--contracts <path>] [options]
  mcp-probe test     (--stdio <cmd> | --url <url>) --contracts <path> [options]
  mcp-probe tokens   (--stdio <cmd> | --url <url>) [options]
  mcp-probe snapshot (--stdio <cmd> | --url <url>) [--output <file>]
  mcp-probe diff     (--stdio <cmd> | --url <url> | --target <file>)
                     --baseline <file> [options]

Commands:
  audit     Lint the catalog, check its token budget and run contracts if given
  test      Run a contract file only
  tokens    Show what each tool costs in context
  snapshot  Save the catalog as stable JSON
  diff      Compare the catalog with a snapshot and fail on breaking changes

Options:
  --stdio <cmd>       Start a server and talk to it over stdio
  --url <url>         Connect to a Streamable HTTP server
  --header "K: V"     HTTP header, repeatable
  --env K[=V]         Environment variable for --stdio, repeatable;
                      without a value it is passed through from this shell
  --contracts <path>  YAML or JSON contract file
  --format <name>     ${REPORT_FORMATS.join(' | ')} (default pretty)
  -o, --output <file> Write to a file instead of stdout (--out also works)
  --strict            Fail on warnings
  --disable <rule>    Turn off a lint rule, repeatable
  --warn-tokens <n>   Token budget warning threshold (default ${DEFAULT_WARN_TOKENS})
  --max-tokens <n>    Token budget limit (default ${DEFAULT_MAX_TOKENS})
  --baseline <file>   Snapshot to compare with (diff)
  --target <file>     Compare another snapshot instead of a live server (diff)
  --allow-breaking    Report breaking changes without failing (diff)
  --max-token-delta <n>
                      Fail when the catalog grows by more than n tokens (diff)
  --timeout <ms>      Per-request timeout (default ${DEFAULT_TIMEOUT_MS})
  --version           Print the version
  --help              Print this help

Exit codes:
  0  all checks passed
  1  a check failed
  2  usage, contract file, snapshot file or connection error
`;

export class UsageError extends Error {
  override name = 'UsageError';
}

export interface ProbeCliOptions {
  command: ProbeCommand;
  target: ProbeTarget;
  contractsPath?: string;
  format: ReportFormat;
  out?: string;
  strict: boolean;
  disabledRules: RuleId[];
  warnTokens?: number;
  maxTokens?: number;
  timeoutMs?: number;
}

export interface SnapshotCliOptions {
  command: 'snapshot';
  target: ProbeTarget;
  out?: string;
  timeoutMs?: number;
}

export interface DiffCliOptions {
  command: 'diff';
  baselinePath: string;
  /** A live server, or the path of another snapshot. */
  target: ProbeTarget | { type: 'file'; path: string };
  format: ReportFormat;
  out?: string;
  allowBreaking: boolean;
  maxTokenDelta?: number;
  timeoutMs?: number;
}

export type CliOptions = ProbeCliOptions | SnapshotCliOptions | DiffCliOptions;

const COMMANDS = ['audit', 'test', 'tokens', 'snapshot', 'diff'] as const;
type Command = (typeof COMMANDS)[number];

const OPTIONS = {
  stdio: { type: 'string' },
  url: { type: 'string' },
  header: { type: 'string', multiple: true },
  env: { type: 'string', multiple: true },
  contracts: { type: 'string' },
  format: { type: 'string' },
  out: { type: 'string' },
  output: { type: 'string', short: 'o' },
  strict: { type: 'boolean' },
  disable: { type: 'string', multiple: true },
  'warn-tokens': { type: 'string' },
  'max-tokens': { type: 'string' },
  baseline: { type: 'string' },
  target: { type: 'string' },
  'allow-breaking': { type: 'boolean' },
  'max-token-delta': { type: 'string' },
  timeout: { type: 'string' },
  version: { type: 'boolean', short: 'v' },
  help: { type: 'boolean', short: 'h' },
} as const;

/** Options that only some commands act on. Ignoring one silently could hide a check that never ran. */
const AUDIT_OPTIONS = ['strict', 'disable', 'warn-tokens', 'max-tokens'] as const;
const DIFF_OPTIONS = ['baseline', 'target', 'allow-breaking', 'max-token-delta'] as const;

export function parseCliArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): CliOptions | 'help' | 'version' {
  const { values, positionals } = parse(argv);
  if (values.help) return 'help';
  if (values.version) return 'version';

  const [command, ...extra] = positionals;
  if (command === undefined) throw new UsageError(`Missing command: ${COMMANDS.join(', ')}`);
  if (!isCommand(command)) {
    throw new UsageError(`Unknown command "${command}": use ${COMMANDS.join(', ')}`);
  }
  if (extra.length > 0) {
    throw new UsageError(`Unexpected argument "${extra[0]}" (quote the whole --stdio command)`);
  }
  const isProbe = command === 'audit' || command === 'test' || command === 'tokens';
  for (const option of [...(command === 'diff' ? [] : DIFF_OPTIONS), ...(isProbe ? [] : AUDIT_OPTIONS)]) {
    if (values[option] !== undefined) throw new UsageError(`--${option} does not apply to the ${command} command`);
  }
  if (values.out !== undefined && values.output !== undefined) throw new UsageError('Pass --output or --out, not both');
  const out = values.output ?? values.out;
  const timeoutMs = positiveInteger('--timeout', values.timeout);

  if (command === 'test' && !values.contracts) throw new UsageError('The test command needs --contracts <path>');
  if (command !== 'audit' && command !== 'test' && values.contracts) {
    throw new UsageError(`The ${command} command does not run contracts`);
  }

  const format = values.format ?? 'pretty';
  if (!isFormat(format)) throw new UsageError(`Unknown format "${format}": use ${REPORT_FORMATS.join(', ')}`);

  if (command === 'snapshot') {
    if (values.format !== undefined && format !== 'json') throw new UsageError('The snapshot command always writes JSON');
    return { command, target: parseTarget(values, env), out, timeoutMs };
  }
  if (command === 'diff') {
    if (!values.baseline) throw new UsageError('The diff command needs --baseline <file>');
    return {
      command,
      baselinePath: values.baseline,
      target: parseDiffTarget(values, env),
      format,
      out,
      allowBreaking: values['allow-breaking'] ?? false,
      maxTokenDelta: integer('--max-token-delta', values['max-token-delta'], 0),
      timeoutMs,
    };
  }

  const disabledRules = (values.disable ?? []).map((rule) => {
    if (!isRuleId(rule)) {
      throw new UsageError(`Unknown rule "${rule}". Rules: ${Object.keys(LINT_RULES).join(', ')}`);
    }
    return rule;
  });

  return {
    command,
    target: parseTarget(values, env),
    contractsPath: values.contracts,
    format,
    out,
    strict: values.strict ?? false,
    disabledRules,
    warnTokens: positiveInteger('--warn-tokens', values['warn-tokens']),
    maxTokens: positiveInteger('--max-tokens', values['max-tokens']),
    timeoutMs,
  };
}

function parse(argv: string[]) {
  try {
    return parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
}

interface TargetValues {
  stdio?: string;
  url?: string;
  header?: string[];
  env?: string[];
}

function parseDiffTarget(values: TargetValues & { target?: string }, env: NodeJS.ProcessEnv): DiffCliOptions['target'] {
  const given = [values.stdio, values.url, values.target].filter((value) => value !== undefined);
  if (given.length !== 1) throw new UsageError('Pass exactly one of --stdio <cmd>, --url <url> or --target <file>');
  if (values.target === undefined) return parseTarget(values, env);
  if (values.header) throw new UsageError('--header only applies to --url');
  if (values.env) throw new UsageError('--env only applies to --stdio');
  if (values.target === '') throw new UsageError('--target needs a file');
  return { type: 'file', path: values.target };
}

function parseTarget(values: TargetValues, env: NodeJS.ProcessEnv): ProbeTarget {
  if ((values.stdio === undefined) === (values.url === undefined)) {
    throw new UsageError('Pass exactly one of --stdio <cmd> or --url <url>');
  }
  if (values.url !== undefined) {
    if (values.env) throw new UsageError('--env only applies to --stdio');
    if (!URL.canParse(values.url) || !/^https?:$/.test(new URL(values.url).protocol)) {
      throw new UsageError(`--url must be an http(s) URL, got "${values.url}"`);
    }
    return { type: 'http', url: values.url, headers: Object.fromEntries((values.header ?? []).map(parseHeader)) };
  }
  if (values.header) throw new UsageError('--header only applies to --url');
  const [command, ...args] = splitCommand(values.stdio ?? '');
  if (!command) throw new UsageError('--stdio needs a command');
  return { type: 'stdio', command, args, env: Object.fromEntries((values.env ?? []).map((item) => parseEnv(item, env))) };
}

function parseHeader(header: string): [string, string] {
  const colon = header.indexOf(':');
  // The value may be a credential, so the message does not repeat it.
  if (colon < 1) throw new UsageError('--header must look like "Name: value"');
  return [header.slice(0, colon).trim(), header.slice(colon + 1).trim()];
}

function parseEnv(item: string, env: NodeJS.ProcessEnv): [string, string] {
  const equals = item.indexOf('=');
  if (equals > 0) return [item.slice(0, equals), item.slice(equals + 1)];
  const value = env[item];
  if (equals === 0 || value === undefined) throw new UsageError(`--env ${item}: not set in this environment`);
  return [item, value];
}

function positiveInteger(flag: string, value: string | undefined): number | undefined {
  return integer(flag, value, 1);
}

function integer(flag: string, value: string | undefined, min: 0 | 1): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < min) {
    throw new UsageError(`${flag} must be a ${min === 0 ? 'non-negative' : 'positive'} integer, got "${value}"`);
  }
  return parsed;
}

function isCommand(value: string): value is Command {
  return (COMMANDS as readonly string[]).includes(value);
}

function isFormat(value: string): value is ReportFormat {
  return (REPORT_FORMATS as readonly string[]).includes(value);
}

/**
 * Splits a command line into words without a shell. Supports single and double
 * quotes. A backslash escapes only quotes, spaces and backslashes, so Windows
 * paths such as C:\tools\server.exe survive.
 */
export function splitCommand(input: string): string[] {
  const words: string[] = [];
  let word = '';
  let inWord = false;
  let quote: string | undefined;

  for (let i = 0; i < input.length; i++) {
    const char = input.charAt(i);
    const next = input.charAt(i + 1);
    if (char === '\\' && quote !== "'" && /["'\\ ]/.test(next)) {
      word += next;
      inWord = true;
      i++;
    } else if (quote) {
      if (char === quote) quote = undefined;
      else word += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      inWord = true;
    } else if (/\s/.test(char)) {
      if (inWord) words.push(word);
      word = '';
      inWord = false;
    } else {
      word += char;
      inWord = true;
    }
  }
  if (quote) throw new UsageError(`Unclosed ${quote} in --stdio command`);
  if (inWord) words.push(word);
  return words;
}
