import { describe, expect, it } from 'vitest';
import {
  createSnapshot, type DiffOptions, diffSnapshots, formatDiff, formatDiffJson, formatDiffJunit, formatDiffMarkdown, formatDiffText,
  type ServerSnapshot,
} from '../src/index.js';
import { snapshot, tool } from './helpers.js';

const HOSTILE = '<b>x</b> | \u001b[31mred\u001b[0m\u0000';
const server = (version: string, name = 'demo') => ({ serverInfo: { name, version } });

function diff(before: Partial<ServerSnapshot>, after: Partial<ServerSnapshot>, options?: DiffOptions) {
  return diffSnapshots(createSnapshot(snapshot(before)), createSnapshot(snapshot(after)), options);
}

const changed = (options?: DiffOptions) =>
  diff(
    { ...server('1.0.0'), tools: [tool({ name: 'gone' }), tool({ name: HOSTILE })] },
    { ...server('1.1.0'), tools: [tool({ name: HOSTILE, description: 'A new description.' }), tool({ name: 'fresh' })] },
    options,
  );
const unchanged = diff({ ...server('1.0.0'), tools: [tool()] }, { ...server('1.0.0'), tools: [tool()] });

describe('text', () => {
  it('shows both groups, tokens and the verdict', () => {
    const output = formatDiffText(changed({ maxTokenDelta: 500 }));
    for (const part of ['demo 1.0.0 → 1.1.0', '1 breaking · 2 non-breaking', 'tool:gone', 'tool-removed', 'tool:fresh', 'limit +500 ok', 'FAIL']) {
      expect(output).toContain(part);
    }
    expect(output).not.toMatch(/[\u0000\u001b]/);
  });

  it('marks allowed changes and exceeded limits', () => {
    expect(formatDiffText(changed({ allowBreaking: true }))).toMatch(/Breaking \(allowed\)[^]*PASS\n$/);
    expect(formatDiffText(diff({}, { tools: [tool()] }, { maxTokenDelta: 3 }))).toMatch(/limit \+3 exceeded[^]*FAIL\n$/);
  });

  it('is short when nothing changed', () => {
    expect(formatDiffText(unchanged)).toMatch(/^mcp-probe diff {2}demo 1\.0\.0 → 1\.0\.0\nno changes\n\nTokens \(estimated\)\n.* tokens \(0\)\n\nPASS\n$/);
  });

  it('names both servers when they differ, and colors on request', () => {
    const output = formatDiffText(diff(server('1', 'a'), server('2', 'b')), { color: true });
    expect(output).toContain('a 1 → b 2');
    expect(output).toContain('\u001b[32mPASS\u001b[0m');
  });

  it('caps the list of tools', () => {
    const tools = Array.from({ length: 12 }, (_, i) => tool({ name: `t${i}` }));
    expect(formatDiffText(diff({}, { tools }))).toContain('... 2 more tools');
    expect(formatDiffMarkdown(diff({}, { tools }))).toContain('_2 more tools not shown._');
  });
});

describe('json', () => {
  it('round-trips the diff', () => {
    const result = changed();
    expect(JSON.parse(formatDiffJson(result))).toEqual(result);
  });
});

describe('markdown', () => {
  it('renders tables that server text cannot break', () => {
    const output = formatDiffMarkdown(changed());
    expect(output).toContain('## ❌ mcp-probe diff: demo 1.0.0 → 1.1.0');
    expect(output).toContain('| tool:gone | tool-removed | Removed the tool |');
    expect(output).toContain('| Part | Baseline | Target | Change |');
    expect(output).not.toContain('<b>');
    const row = output.split('\n').find((line) => line.includes('metadata-changed')) ?? '';
    expect(row.split(/(?<!\\)\|/)).toHaveLength(5);
  });

  it('leaves empty sections out', () => {
    const output = formatDiffMarkdown(unchanged);
    expect(output).toContain('## ✅');
    expect(output).not.toContain('|');
  });
});

describe('junit', () => {
  it('fails one case per broken gate', () => {
    expect(formatDiffJunit(changed())).toContain('<testsuite name="demo.diff" tests="2" failures="1"');
    expect(formatDiffJunit(changed())).toContain('[breaking] tool:gone: Removed the tool (tool-removed)');
    expect(formatDiffJunit(changed({ allowBreaking: true }))).toContain('failures="0"');
    expect(formatDiffJunit(diff({}, { tools: [tool()] }, { maxTokenDelta: 0 }))).toMatch(/<testcase [^>]*name="token delta"[^>]*>\n\s*<failure/);
  });
});

it('formatDiff dispatches on the format', () => {
  const result = changed();
  expect(formatDiff(result)).toBe(formatDiffText(result));
  expect(formatDiff(result, 'json')).toBe(formatDiffJson(result));
  expect(formatDiff(result, 'markdown')).toBe(formatDiffMarkdown(result));
  expect(formatDiff(result, 'junit')).toBe(formatDiffJunit(result));
});
