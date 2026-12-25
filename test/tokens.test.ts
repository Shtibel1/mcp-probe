import { describe, expect, it } from 'vitest';
import { analyzeTokens, estimateTokens } from '../src/index.js';
import { evaluateBudget } from '../src/tokens.js';
import { snapshot, tool } from './helpers.js';

const O200K = [
  {
    label: 'tool schema',
    tokens: 91,
    text: '{"name":"get_exchange_rate","description":"Return the official exchange rate of a currency against the shekel on a given date.","inputSchema":{"type":"object","properties":{"currency":{"type":"string","description":"ISO 4217 code, e.g. USD"},"date":{"type":"string","format":"date","description":"Date as YYYY-MM-DD; defaults to the latest business day"}},"required":["currency"],"additionalProperties":false}}',
  },
  {
    label: 'English prose',
    tokens: 35,
    text: 'Models choose tools by reading their descriptions, so every description is paid for in each session. Keep it short, say what the tool returns, and explain when to use it.',
  },
  {
    label: 'Hebrew prose',
    tokens: 48,
    text: 'שלום לכולם, אני בונה כלים שעוזרים לסוכני בינה מלאכותית לעבוד בצורה אמינה עם מידע ישראלי אמיתי. הכלי בודק את השרת ומחזיר דוח מפורט.',
  },
];

describe('estimateTokens', () => {
  it.each([
    ['', 0],
    [' ', 1],
    ['hello', 1],
    ['hello world', 2],
    ['getUserName', 3],
    ['get_user_name', 5],
    ['HTTPServer', 2],
    ['1234567', 3],
    ['a\n\n    b', 3],
    ['{"type":"object"}', 5],
    ['🚀', 2],
  ])('counts %j as %i', (text, expected) => {
    expect(estimateTokens(text)).toBe(expected);
  });

  it('is deterministic', () => {
    const text = JSON.stringify(tool());
    expect(estimateTokens(text)).toBe(estimateTokens(text));
  });

  it('charges Hebrew more per character than English', () => {
    const english = 'the server returns a detailed report';
    const hebrew = 'השרת מחזיר דוח מפורט על השגיאות שלו';
    expect(estimateTokens(hebrew) / hebrew.length).toBeGreaterThan(estimateTokens(english) / english.length);
  });

  it('charges vowel points on top of Hebrew letters', () => {
    expect(estimateTokens('שָׁלוֹם')).toBeGreaterThan(estimateTokens('שלום'));
  });

  // Reference counts produced with gpt-tokenizer, o200k_base encoding.
  it.each(O200K)('stays within 10%% of o200k_base: $label', ({ text, tokens }) => {
    expect(Math.abs(estimateTokens(text) / tokens - 1)).toBeLessThanOrEqual(0.1);
  });
});

describe('analyzeTokens', () => {
  it('sums every part of the catalog', () => {
    const report = analyzeTokens(
      snapshot({
        instructions: 'Use wisely.',
        tools: [tool()],
        resources: [{ uri: 'a://b', description: 'A resource' }],
        resourceTemplates: [{ uriTemplate: 'a://{id}' }],
        prompts: [{ name: 'greet' }],
      }),
    );
    expect(report.resources.map((resource) => resource.name).sort()).toEqual(['a://b', 'a://{id}']);
    expect(report.instructions).toBeGreaterThan(0);
    expect(report.total).toBe(report.instructions + report.toolsTotal + report.resourcesTotal + report.promptsTotal);
  });

  it('ranks the heaviest tool first with its share', () => {
    const heavy = tool({ name: 'heavy', description: 'word '.repeat(100) });
    const { tools } = analyzeTokens(snapshot({ tools: [tool(), heavy] }));
    expect(tools.map(({ name }) => name)).toEqual(['heavy', 'get_item']);
    expect(tools[0]?.descriptionTokens).toBeGreaterThanOrEqual(100);
    expect(tools.reduce((total, { percentOfCatalog }) => total + percentOfCatalog, 0)).toBeCloseTo(100, 1);
  });

  it('reports the share of 128k and 200k context windows', () => {
    const report = analyzeTokens(snapshot({ instructions: 'word '.repeat(1280) }));
    expect(report.total).toBe(1280);
    expect(report.contextWindows).toEqual([
      { size: 128_000, percent: 1 },
      { size: 200_000, percent: 0.64 },
    ]);
  });

  it('handles an empty server', () => {
    expect(analyzeTokens(snapshot())).toMatchObject({ total: 0, tools: [], budget: { status: 'ok' } });
  });
});

describe('evaluateBudget', () => {
  it.each([
    [4000, 'ok'],
    [4001, 'warning'],
    [12_000, 'warning'],
    [12_001, 'exceeded'],
  ])('rates %i tokens as %s by default', (total, status) => {
    expect(evaluateBudget(total).status).toBe(status);
  });

  it('never warns above the limit', () => {
    expect(evaluateBudget(500, { maxTokens: 1000 })).toEqual({ warnTokens: 1000, maxTokens: 1000, status: 'ok' });
  });
});
