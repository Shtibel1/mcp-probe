import { stripVTControlCharacters } from 'node:util';
import type { ExpectationResult } from './contracts.js';
import type { CatalogChange, SnapshotDiff, TokenDelta } from './diff.js';
import { LINT_RULES, type LintFinding, type LintReport, type RuleId, type Severity } from './lint.js';
import type { ProbeReport } from './probe.js';
import type { TokenReport } from './tokens.js';

export const REPORT_FORMATS = ['pretty', 'json', 'markdown', 'junit'] as const;
export type ReportFormat = (typeof REPORT_FORMATS)[number];

export interface FormatOptions {
  /** ANSI colors, `pretty` only. Default false. */
  color?: boolean;
}

const TOP_TOOLS = 10;

export function formatReport(report: ProbeReport, format: ReportFormat = 'pretty', options: FormatOptions = {}): string {
  switch (format) {
    case 'pretty':
      return formatPretty(report, options.color ?? false);
    case 'json':
      return `${JSON.stringify(report, null, 2)}\n`;
    case 'markdown':
      return formatMarkdown(report);
    case 'junit':
      return formatJunit(report);
  }
}

export function formatDiff(diff: SnapshotDiff, format: ReportFormat = 'pretty', options: FormatOptions = {}): string {
  switch (format) {
    case 'pretty':
      return formatDiffText(diff, options);
    case 'json':
      return formatDiffJson(diff);
    case 'markdown':
      return formatDiffMarkdown(diff);
    case 'junit':
      return formatDiffJunit(diff);
  }
}

// --- pretty ---------------------------------------------------------------

const ANSI = { bold: 1, dim: 2, red: 31, green: 32, yellow: 33, cyan: 36 } as const;
type Style = keyof typeof ANSI;

function painter(color: boolean): (style: Style, text: string) => string {
  return (style, text) => (color ? `\u001b[${ANSI[style]}m${text}\u001b[0m` : text);
}

function formatPretty(report: ProbeReport, color: boolean): string {
  const paint = painter(color);
  const mark = (passed: boolean) => (passed ? paint('green', '✔') : paint('red', '✖'));
  const { server, lint, tokens, contracts } = report;

  const lines = [
    `${paint('bold', `mcp-probe ${report.command}`)}  ${plain(server.name)} ${plain(server.version)}`,
    paint('dim', plain(report.target)),
    paint('dim', inventory(report)),
  ];

  if (tokens) {
    lines.push('', paint('bold', 'Tokens (estimated)'));
    lines.push(`  ${number(tokens.total)} total · ${windows(tokens)} · budget ${budgetText(tokens)}`);
    lines.push(`  ${breakdown(tokens)}`);
    const width = Math.max(0, ...topTools(tokens).map((tool) => plain(tool.name).length));
    for (const tool of topTools(tokens)) {
      const count = number(tool.tokens).padStart(8);
      lines.push(`  ${plain(tool.name).padEnd(width)} ${count}  ${paint('dim', `${tool.percentOfCatalog}%`)}`);
    }
    if (tokens.tools.length > TOP_TOOLS) lines.push(paint('dim', `  ... ${plural(tokens.tools.length - TOP_TOOLS, 'more tool')}`));
  }

  if (lint) {
    const colors: Record<Severity, Style> = { error: 'red', warning: 'yellow', info: 'cyan' };
    lines.push('', `${paint('bold', 'Lint')}  ${lintSummary(lint)}`);
    for (const group of groupFindings(lint.findings)) {
      const [first] = group;
      const sameMessage = group.every(({ message }) => message === first.message);
      const sameSuggestion = group.every(({ suggestion }) => suggestion === first.suggestion);
      lines.push(`  ${paint(colors[first.severity], first.severity.padEnd(7))} ${first.id}`);
      if (sameMessage) {
        lines.push(`          ${plain(first.message)}`, `          ${plain(group.map(({ target }) => target).join(', '))}`);
      } else {
        for (const { target, message } of group) lines.push(`          ${plain(target)}: ${plain(message)}`);
      }
      for (const { suggestion } of sameSuggestion ? [first] : group) {
        lines.push(paint('dim', `          → ${plain(suggestion)}`));
      }
    }
  }

  if (contracts) {
    const passed = contracts.total - contracts.failed;
    lines.push('', `${paint('bold', 'Contracts')}  ${passed}/${contracts.total} passed`);
    for (const item of contracts.expectations) lines.push(`  ${mark(item.passed)} ${plain(expectationTitle(item))}`);
    for (const item of contracts.cases) {
      lines.push(`  ${mark(item.passed)} ${plain(item.title)}  ${paint('dim', `${item.latencyMs} ms`)}`);
      for (const failure of item.failures) lines.push(`      ${plain(failure)}`);
    }
  }

  lines.push('', report.passed ? paint('green', 'PASS') : paint('red', 'FAIL'), '');
  return lines.join('\n');
}

/** The `pretty` format of a diff. */
export function formatDiffText(diff: SnapshotDiff, options: FormatOptions = {}): string {
  const paint = painter(options.color ?? false);
  const { tokens } = diff;
  const lines = [`${paint('bold', 'mcp-probe diff')}  ${plain(versions(diff))}`, paint('dim', diffSummary(diff))];

  const section = (title: string, style: Style, changes: CatalogChange[]) => {
    if (changes.length === 0) return;
    lines.push('', paint('bold', title));
    const width = Math.max(...changes.map(({ kind }) => kind.length));
    let previous: string | undefined;
    for (const { kind, target, message } of changes) {
      if (target !== previous) lines.push(`  ${plain(target)}`);
      previous = target;
      lines.push(`    ${paint(style, kind.padEnd(width))}  ${plain(message)}`);
    }
  };
  section(`Breaking${diff.allowBreaking ? ' (allowed)' : ''}`, diff.allowBreaking ? 'yellow' : 'red', diff.breaking);
  section('Non-breaking', 'cyan', diff.nonBreaking);

  lines.push('', paint('bold', 'Tokens (estimated)'), `  ${tokenChange(tokens)}${deltaLimit(diff)}`);
  if (tokens.tools.length > 0 || tokens.delta !== 0) {
    lines.push(`  ${Object.entries(tokens.categories).map(([name, { delta }]) => `${name} ${signed(delta)}`).join(' · ')}`);
  }
  const top = tokens.tools.slice(0, TOP_TOOLS);
  const width = Math.max(0, ...top.map((tool) => plain(tool.name).length));
  for (const tool of top) {
    const change = `${number(tool.baseline)} → ${number(tool.target)}`;
    lines.push(`  ${plain(tool.name).padEnd(width)} ${signed(tool.delta).padStart(8)}  ${paint('dim', change)}`);
  }
  if (tokens.tools.length > TOP_TOOLS) lines.push(paint('dim', `  ... ${plural(tokens.tools.length - TOP_TOOLS, 'more tool')}`));

  lines.push('', diff.passed ? paint('green', 'PASS') : paint('red', 'FAIL'), '');
  return lines.join('\n');
}

/** Findings of the same rule and severity, printed together. */
function groupFindings(findings: LintFinding[]): Array<[LintFinding, ...LintFinding[]]> {
  const groups = new Map<string, [LintFinding, ...LintFinding[]]>();
  for (const finding of findings) {
    const key = `${finding.severity} ${finding.id}`;
    const group = groups.get(key);
    if (group) group.push(finding);
    else groups.set(key, [finding]);
  }
  return [...groups.values()];
}

/** Server-supplied text must not be able to move the cursor or fake output lines. */
function plain(text: string): string {
  return stripVTControlCharacters(text).replace(/\s+/g, ' ').replace(/\p{Cc}/gu, '');
}

// --- json -----------------------------------------------------------------

export function formatDiffJson(diff: SnapshotDiff): string {
  return `${JSON.stringify(diff, null, 2)}\n`;
}

// --- markdown -------------------------------------------------------------

function formatMarkdown(report: ProbeReport): string {
  const { server, lint, tokens, contracts } = report;
  const lines = [
    `## ${report.passed ? '✅' : '❌'} mcp-probe ${report.command}: ${md(server.name)} ${md(server.version)}`,
    '',
    inventory(report),
  ];

  if (tokens) {
    lines.push('', '### Token budget', '');
    lines.push(`**${number(tokens.total)} tokens** (estimated) · ${windows(tokens)} · budget ${budgetText(tokens)}`);
    if (tokens.tools.length > 0) {
      lines.push('', '| Tool | Tokens | Description | Schema | Share |', '| --- | ---: | ---: | ---: | ---: |');
      for (const tool of topTools(tokens)) {
        const cells = [number(tool.tokens), number(tool.descriptionTokens), number(tool.schemaTokens)];
        lines.push(`| ${md(tool.name)} | ${cells.join(' | ')} | ${tool.percentOfCatalog}% |`);
      }
      if (tokens.tools.length > TOP_TOOLS) lines.push('', `_${plural(tokens.tools.length - TOP_TOOLS, 'more tool')} not shown._`);
    }
  }

  if (lint) {
    lines.push('', '### Lint', '', lintSummary(lint));
    if (lint.findings.length > 0) {
      lines.push('', '| Severity | Rule | Target | Finding |', '| --- | --- | --- | --- |');
      for (const { severity, id, target, message, suggestion } of lint.findings) {
        lines.push(`| ${severity} | ${id} | ${md(target)} | ${md(message)} ${md(suggestion)} |`);
      }
    }
  }

  if (contracts) {
    lines.push('', '### Contracts', '', `${contracts.total - contracts.failed}/${contracts.total} passed`, '');
    lines.push('| Result | Case | Latency | Details |', '| --- | --- | ---: | --- |');
    for (const item of contracts.expectations) {
      lines.push(`| ${item.passed ? '✅' : '❌'} | ${md(expectationTitle(item))} | | |`);
    }
    for (const item of contracts.cases) {
      const details = item.failures.map(md).join('<br>');
      lines.push(`| ${item.passed ? '✅' : '❌'} | ${md(item.title)} | ${item.latencyMs} ms | ${details} |`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export function formatDiffMarkdown(diff: SnapshotDiff): string {
  const { tokens } = diff;
  const lines = [`## ${diff.passed ? '✅' : '❌'} mcp-probe diff: ${md(versions(diff))}`, '', diffSummary(diff)];

  const section = (title: string, changes: CatalogChange[]) => {
    if (changes.length === 0) return;
    lines.push('', `### ${title}`, '', '| Target | Change | Details |', '| --- | --- | --- |');
    for (const { kind, target, message } of changes) lines.push(`| ${md(target)} | ${kind} | ${md(message)} |`);
  };
  section(`Breaking changes${diff.allowBreaking ? ' (allowed)' : ''}`, diff.breaking);
  section('Non-breaking changes', diff.nonBreaking);

  lines.push('', '### Token change', '', `**${tokenChange(tokens)}** (estimated)${deltaLimit(diff)}`);
  if (tokens.tools.length > 0 || tokens.delta !== 0) {
    const row = (name: string, { baseline, target, delta }: TokenDelta) =>
      `| ${name} | ${number(baseline)} | ${number(target)} | ${signed(delta)} |`;
    lines.push('', '| Part | Baseline | Target | Change |', '| --- | ---: | ---: | ---: |');
    for (const [name, delta] of Object.entries(tokens.categories)) lines.push(row(`**${name}**`, delta));
    for (const tool of tokens.tools.slice(0, TOP_TOOLS)) lines.push(row(md(tool.name), tool));
    if (tokens.tools.length > TOP_TOOLS) lines.push('', `_${plural(tokens.tools.length - TOP_TOOLS, 'more tool')} not shown._`);
  }
  return `${lines.join('\n')}\n`;
}

/** Escapes text for a table cell, including HTML and Markdown syntax from the server. */
function md(text: string): string {
  return plain(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replace(/[\\`*_[\]|~#@]/g, (char) => (char === '@' ? '&#64;' : `\\${char}`));
}

// --- junit ----------------------------------------------------------------

interface JunitCase {
  name: string;
  time?: number;
  failures?: string[];
  output?: string[];
}

interface JunitSuite {
  name: string;
  cases: JunitCase[];
}

function formatJunit(report: ProbeReport): string {
  const suites: JunitSuite[] = [];
  if (report.lint) suites.push({ name: 'lint', cases: lintCases(report.lint) });
  if (report.tokens && report.command === 'tokens') suites.push({ name: 'tokens', cases: [tokenCase(report)] });
  if (report.contracts) {
    suites.push({
      name: 'contracts',
      cases: [
        ...report.contracts.expectations.map(expectationCase),
        ...report.contracts.cases.map((item) => ({
          name: item.title,
          time: item.latencyMs / 1000,
          failures: item.failures,
        })),
      ],
    });
  }
  return junitDocument(report.server.name, suites);
}

/** One suite with two cases: compatibility and token growth. */
export function formatDiffJunit(diff: SnapshotDiff): string {
  const { breaking, nonBreaking, allowBreaking, tokens } = diff;
  const line = (prefix: string) => ({ target, kind, message }: CatalogChange) => `[${prefix}] ${target}: ${message} (${kind})`;
  const broken = breaking.map(line('breaking'));
  const summary = `${tokenChange(tokens)}${deltaLimit(diff)}`;
  const cases: JunitCase[] = [
    {
      name: 'no breaking changes',
      failures: allowBreaking ? [] : broken,
      output: [...(allowBreaking ? broken : []), ...nonBreaking.map(line('non-breaking'))],
    },
    { name: 'token delta', failures: tokens.exceeded ? [summary] : [], output: tokens.exceeded ? [] : [summary] },
  ];
  return junitDocument(diff.target.name, [{ name: 'diff', cases }]);
}

function junitDocument(server: string, suites: JunitSuite[]): string {
  const count = (cases: JunitCase[]) => `tests="${cases.length}" failures="${cases.filter(isFailed).length}" errors="0"`;
  const lines = ['<?xml version="1.0" encoding="UTF-8"?>'];
  lines.push(`<testsuites name="mcp-probe" ${count(suites.flatMap((suite) => suite.cases))}>`);
  for (const { name, cases } of suites) {
    const time = cases.reduce((total, item) => total + (item.time ?? 0), 0);
    lines.push(`  <testsuite name="${xml(`${server}.${name}`)}" ${count(cases)} time="${time.toFixed(3)}">`);
    for (const item of cases) lines.push(...junitCase(item, name));
    lines.push('  </testsuite>');
  }
  lines.push('</testsuites>', '');
  return lines.join('\n');
}

function junitCase(item: JunitCase, suite: string): string[] {
  const attributes = `classname="mcp-probe.${suite}" name="${xml(item.name)}" time="${(item.time ?? 0).toFixed(3)}"`;
  const children: string[] = [];
  if (item.failures?.length) {
    const [first = ''] = item.failures;
    children.push(`      <failure message="${xml(first)}">${xml(item.failures.join('\n'))}</failure>`);
  }
  if (item.output?.length) children.push(`      <system-out>${xml(item.output.join('\n'))}</system-out>`);
  if (children.length === 0) return [`    <testcase ${attributes}/>`];
  return [`    <testcase ${attributes}>`, ...children, '    </testcase>'];
}

function isFailed(item: JunitCase): boolean {
  return (item.failures?.length ?? 0) > 0;
}

/** One test case per enabled rule, so CI dashboards show which rules passed. */
function lintCases(lint: LintReport): JunitCase[] {
  const rules = (Object.keys(LINT_RULES) as RuleId[]).filter((id) => !lint.disabledRules.includes(id));
  return rules.map((id) => {
    const findings = lint.findings.filter((finding) => finding.id === id);
    const fails = ({ severity }: LintFinding) => severity === 'error' || (lint.strict && severity === 'warning');
    const line = ({ severity, target, message }: LintFinding) => `[${severity}] ${target}: ${message}`;
    return {
      name: id,
      failures: findings.filter(fails).map(line),
      output: findings.filter((finding) => !fails(finding)).map(line),
    };
  });
}

function tokenCase({ tokens, passed }: ProbeReport): JunitCase {
  const summary = tokens ? `${number(tokens.total)} tokens, budget ${budgetText(tokens)}` : '';
  return { name: 'token budget', failures: passed ? [] : [summary], output: passed ? [summary] : [] };
}

function expectationCase(item: ExpectationResult): JunitCase {
  return { name: expectationTitle(item), failures: item.passed ? [] : [`Server does not list this ${item.kind}`] };
}

/** Escapes markup and drops characters XML 1.0 cannot represent, even as entities. */
export function xml(text: string): string {
  return stripVTControlCharacters(text)
    .replace(/[^\t\n\r\u{20}-\u{D7FF}\u{E000}-\u{FFFD}\u{10000}-\u{10FFFF}]/gu, '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
    .replaceAll('\n', '&#10;');
}

// --- shared ---------------------------------------------------------------

function inventory({ server }: ProbeReport): string {
  const parts = [plural(server.tools, 'tool'), plural(server.resources, 'resource')];
  if (server.resourceTemplates > 0) parts.push(plural(server.resourceTemplates, 'resource template'));
  parts.push(plural(server.prompts, 'prompt'));
  return parts.join(' · ');
}

function lintSummary({ counts, strict }: LintReport): string {
  const parts = [plural(counts.error, 'error'), plural(counts.warning, 'warning'), `${counts.info} info`];
  return parts.join(', ') + (strict ? ' (strict)' : '');
}

function windows(tokens: TokenReport): string {
  return tokens.contextWindows.map(({ size, percent }) => `${percent}% of ${size / 1000}k`).join(' · ');
}

function budgetText({ budget }: TokenReport): string {
  return `${budget.status} (warn ${number(budget.warnTokens)}, max ${number(budget.maxTokens)})`;
}

function breakdown(tokens: TokenReport): string {
  const parts = [
    `tools ${number(tokens.toolsTotal)}`,
    `resources ${number(tokens.resourcesTotal)}`,
    `prompts ${number(tokens.promptsTotal)}`,
    `instructions ${number(tokens.instructions)}`,
  ];
  return parts.join(' · ');
}

function topTools(tokens: TokenReport): TokenReport['tools'] {
  return tokens.tools.slice(0, TOP_TOOLS);
}

function expectationTitle({ kind, name }: ExpectationResult): string {
  return `lists ${kind} ${name}`;
}

function versions({ baseline, target }: SnapshotDiff): string {
  const to = baseline.name === target.name ? target.version : `${target.name} ${target.version}`;
  return `${baseline.name} ${baseline.version} → ${to}`;
}

function diffSummary({ breaking, nonBreaking }: SnapshotDiff): string {
  if (breaking.length + nonBreaking.length === 0) return 'no changes';
  return `${breaking.length} breaking · ${nonBreaking.length} non-breaking`;
}

function tokenChange({ baseline, target, delta, percent }: TokenDelta): string {
  const relative = percent === null || delta === 0 ? '' : `, ${percent > 0 ? '+' : ''}${percent}%`;
  return `${number(baseline)} → ${number(target)} tokens (${signed(delta)}${relative})`;
}

function deltaLimit({ tokens: { maxDelta, exceeded } }: SnapshotDiff): string {
  if (maxDelta === undefined) return '';
  return ` · limit ${signed(maxDelta)} ${exceeded ? 'exceeded' : 'ok'}`;
}

function signed(value: number): string {
  return (value > 0 ? '+' : '') + number(value);
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function number(value: number): string {
  return value.toLocaleString('en-US');
}
