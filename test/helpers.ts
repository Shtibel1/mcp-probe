import { fileURLToPath } from 'node:url';
import type { ServerSnapshot, StdioTarget, ToolInfo } from '../src/index.js';

const fixture = fileURLToPath(new URL('./fixtures/stdio.ts', import.meta.url));

export type FixtureKind = 'clean' | 'evolved' | 'flawed';

export function stdioTarget(kind: FixtureKind): StdioTarget {
  return { type: 'stdio', command: process.execPath, args: ['--import', 'tsx', fixture, kind] };
}

export function snapshot(parts: Partial<ServerSnapshot> = {}): ServerSnapshot {
  return { capabilities: {}, tools: [], resources: [], resourceTemplates: [], prompts: [], ...parts };
}

/** A tool that passes every rule; override one field to trigger one. */
export function tool(overrides: Partial<ToolInfo> = {}): ToolInfo {
  return {
    name: 'get_item',
    description: 'Return one item by its id.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Item id' } },
      required: ['id'],
    },
    annotations: { readOnlyHint: true },
    ...overrides,
  };
}
