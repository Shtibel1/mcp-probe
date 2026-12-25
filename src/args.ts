import { parseArgs } from 'node:util';
import { DEFAULT_TIMEOUT_MS, type ProbeTarget } from './client.js';
import { isRuleId, LINT_RULES, type RuleId } from './lint.js';
import type { ProbeCommand } from './probe.js';
import { REPORT_FORMATS, type ReportFormat } from './reporters.js';
import { DEFAULT_MAX_TOKENS, DEFAULT_WARN_TOKENS } from './tokens.js';

export const HELP = `mcp-probe - audit Model Context Protocol servers

Usage:
  mcp-probe audit  (--stdio <cmd> | --url <url>) [--contracts <path>] [options]
  mcp-probe test   (--stdio <cmd> | --url <url>) --contracts <path> [options]
  mcp-probe tokens (--stdio <cmd> | --url <url>) [options]

Commands:
  audit    Lint the catalog, check its token budget and run contracts if given
  test     Run a contract file only
  tokens   Show what each tool costs in context

Options:
  --stdio <cmd>       Start a server and talk to it over stdio
  --url <url>         Connect to a Streamable HTTP server
  --header "K: V"     HTTP header, repeatable
  --env K[=V]         Environment variable for --stdio, repeatable;
                      without a value it is passed through from this shell
  --contracts <path>  YAML or JSON contract file
  --format <name>     ${REPORT_FORMATS.join(' | ')} (default pretty)
  --out <file>        Write the report to a file instead of stdout
  --strict            Fail on warnings
  --disable <rule>    Turn off a lint rule, repeatable
  --warn-tokens <n>   Token budget warning threshold (default ${DEFAULT_WARN_TOKENS})
  --max-tokens <n>    Token budget limit (default ${DEFAULT_MAX_TOKENS})
  --timeout <ms>      Per-request timeout (default ${DEFAULT_TIMEOUT_MS})
  --version           Print the version
  --help              Print this help

Exit codes:
  0  all checks passed
  1  a check failed
  2  usage, contract file or connection error
`;

export class UsageError extends Error {
  override name = 'UsageError';
}

export interface CliOptions {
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

const OPTIONS = {
  stdio: { type: 'string' },
  url: { type: 'string' },
  header: { type: 'string', multiple: true },
  env: { type: 'string', multiple: true },
  contracts: { type: 'string' },
  format: { type: 'string' },
  out: { type: 'string' },
  strict: { type: 'boolean' },
  disable: { type: 'string', multiple: true },
  'warn-tokens': { type: 'string' },
  'max-tokens': { type: 'string' },
  timeout: { type: 'string' },
  version: { type: 'boolean', short: 'v' },
  help: { type: 'boolean', short: 'h' },
} as const;

export function parseCliArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): CliOptions | 'help' | 'version' {
  const { values, positionals } = parse(argv);
  if (values.help) return 'help';
  if (values.version) return 'version';

  const [command, ...extra] = positionals;
  if (command === undefined) throw new UsageError('Missing command: audit, test or tokens');
  if (command !== 'audit' && command !== 'test' && command !== 'tokens') {
    throw new UsageError(`Unknown command "${command}": use audit, test or tokens`);
  }
  if (extra.length > 0) {
    throw new UsageError(`Unexpected argument "${extra[0]}" (quote the whole --stdio command)`);
  }
  if (command === 'test' && !values.contracts) throw new UsageError('The test command needs --contracts <path>');
  if (command === 'tokens' && values.contracts) throw new UsageError('The tokens command does not run contracts');

  const format = values.format ?? 'pretty';
  if (!isFormat(format)) throw new UsageError(`Unknown format "${format}": use ${REPORT_FORMATS.join(', ')}`);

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
    out: values.out,
    strict: values.strict ?? false,
    disabledRules,
    warnTokens: positiveInteger('--warn-tokens', values['warn-tokens']),
    maxTokens: positiveInteger('--max-tokens', values['max-tokens']),
    timeoutMs: positiveInteger('--timeout', values.timeout),
  };
}

function parse(argv: string[]) {
  try {
    return parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
}

function parseTarget(
  values: { stdio?: string; url?: string; header?: string[]; env?: string[] },
  env: NodeJS.ProcessEnv,
): ProbeTarget {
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
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < 1) {
    throw new UsageError(`${flag} must be a positive integer, got "${value}"`);
  }
  return parsed;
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
