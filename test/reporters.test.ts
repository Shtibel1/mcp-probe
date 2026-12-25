import { describe, expect, it } from 'vitest';
import { auditSnapshot, formatReport, type ProbeReport } from '../src/index.js';
import { xml } from '../src/reporters.js';
import { snapshot, tool } from './helpers.js';

const HOSTILE = '<b>"x" & \'y\'</b> | \u001b[31mred\u001b[0m\u0000';

function report(overrides: Partial<ProbeReport> = {}): ProbeReport {
  const audit = auditSnapshot(snapshot({ tools: [tool(), tool({ name: HOSTILE, description: 'Too short' })] }));
  return {
    probeVersion: '0.1.0',
    command: 'audit',
    target: 'node server.js',
    server: { name: 'demo', version: '1.0.0', tools: 2, resources: 1, resourceTemplates: 0, prompts: 0 },
    ...audit,
    contracts: {
      passed: false,
      total: 3,
      failed: 2,
      expectations: [{ kind: 'tool', name: 'gone', passed: false }],
      cases: [
        { title: 'works', kind: 'tool', passed: true, latencyMs: 12.5, failures: [] },
        { title: HOSTILE, kind: 'tool', passed: false, latencyMs: 3.5, failures: ['first <bad>', 'second'] },
      ],
    },
    passed: false,
    ...overrides,
  };
}

describe('pretty', () => {
  it('shows tokens, findings, contracts and the verdict', () => {
    const output = formatReport(report());
    for (const part of [
      'mcp-probe audit  demo 1.0.0',
      '2 tools · 1 resource · 0 prompts',
      '% of 128k',
      'tool-name-format',
      '1 error, 1 warning, 0 info',
      '1/3 passed',
      '✔ works  12.5 ms',
      '✖ lists tool gone',
      'second',
      'FAIL',
    ]) {
      expect(output).toContain(part);
    }
  });

  it('strips control sequences sent by the server', () => {
    expect(formatReport(report())).not.toMatch(/[\u0000\u001b]/);
  });

  it('adds color only on request', () => {
    expect(formatReport(report(), 'pretty', { color: true })).toContain('\u001b[31mFAIL\u001b[0m');
  });

  it('prints a passing report', () => {
    const output = formatReport(report({ lint: undefined, tokens: undefined, contracts: undefined, passed: true }));
    expect(output).toMatch(/PASS\n$/);
  });
});

describe('json', () => {
  it('round-trips the whole report', () => {
    const original = report();
    expect(JSON.parse(formatReport(original, 'json'))).toEqual(original);
  });
});

describe('markdown', () => {
  it('renders a table per section', () => {
    const output = formatReport(report(), 'markdown');
    expect(output).toContain('## ❌ mcp-probe audit: demo 1.0.0');
    expect(output).toContain('| Tool | Tokens | Description | Schema | Share |');
    expect(output).toContain('| Severity | Rule | Target | Finding |');
    expect(output).toContain('| ✅ | works | 12.5 ms |  |');
    expect(output).toContain('first &lt;bad><br>second');
  });

  it('escapes pipes and HTML so server text cannot break the table', () => {
    const output = formatReport(report(), 'markdown');
    expect(output).not.toContain('<b>');
    for (const row of output.split('\n').filter((line) => line.includes('works') || line.includes('&lt;b>'))) {
      const columns = row.split(/(?<!\\)\|/).length - 2;
      expect([4, 5]).toContain(columns);
    }
  });
});

describe('junit', () => {
  it('counts tests and failures', () => {
    const output = formatReport(report(), 'junit');
    expect(output).toMatch(/^<\?xml version="1.0" encoding="UTF-8"\?>\n<testsuites name="mcp-probe" tests="17" failures="3"/);
    expect(output).toContain('<testsuite name="demo.lint" tests="14" failures="1"');
    expect(output).toContain('<testsuite name="demo.contracts" tests="3" failures="2" errors="0" time="0.016">');
    expect(output).toContain('<failure message="first &lt;bad&gt;">first &lt;bad&gt;&#10;second</failure>');
  });

  it('reports warnings as output, or as failures when strict', () => {
    const catalog = snapshot({ tools: [tool({ description: 'Too short' })] });
    const relaxed = formatReport(report({ ...auditSnapshot(catalog), contracts: undefined }), 'junit');
    const strict = formatReport(report({ ...auditSnapshot(catalog, { strict: true }), contracts: undefined }), 'junit');
    expect(relaxed).toContain('<system-out>[warning] tool:get_item');
    expect(relaxed).toContain('failures="0"');
    expect(strict).toContain('<failure message="[warning] tool:get_item');
  });

  it('leaves disabled rules out', () => {
    const audit = auditSnapshot(snapshot(), { disabledRules: ['array-items-missing'] });
    const output = formatReport(report({ ...audit, contracts: undefined }), 'junit');
    expect(output).toContain('tests="13"');
    expect(output).not.toContain('array-items-missing');
  });

  it('gives the tokens command its own suite', () => {
    const { tokens } = auditSnapshot(snapshot({ tools: [tool()] }), { maxTokens: 5 });
    const output = formatReport(
      report({ command: 'tokens', tokens, lint: undefined, contracts: undefined, passed: false }),
      'junit',
    );
    expect(output).toContain('<testsuite name="demo.tokens" tests="1" failures="1"');
  });

  it('escapes markup and drops characters XML cannot hold', () => {
    expect(xml('<a b="c">\'&\'</a>')).toBe('&lt;a b=&quot;c&quot;&gt;&apos;&amp;&apos;&lt;/a&gt;');
    expect(xml('a\u0000\u0008\uFFFE\uD800b\u001b[31mc')).toBe('abc');
    expect(xml('שלום 🚀')).toBe('שלום 🚀');
  });
});
