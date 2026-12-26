import { z } from 'zod';
import {
  errorMessage,
  PromptSchema,
  type ResourceInfo,
  ResourceSchema,
  type ResourceTemplateInfo,
  ResourceTemplateSchema,
  type ServerSnapshot,
  ToolSchema,
} from './client.js';
import { isObject } from './lint.js';
import { analyzeTokens, type TokenCost } from './tokens.js';

export const SNAPSHOT_SCHEMA_VERSION = 1;

export interface SnapshotTokens {
  total: number;
  instructions: number;
  tools: number;
  /** Resources and resource templates. */
  resources: number;
  prompts: number;
  /** Cost of each tool, sorted by name. */
  byTool: TokenCost[];
}

/**
 * A catalog in a stable form that can be committed and compared. Lists are
 * sorted by name or URI and object keys alphabetically, so the order in which
 * a server returns things does not matter.
 */
export interface CatalogSnapshot extends Omit<ServerSnapshot, 'serverInfo' | 'capabilities'> {
  schemaVersion: typeof SNAPSHOT_SCHEMA_VERSION;
  server: { name: string; version: string };
  /** Estimated, and derived from the rest of the snapshot. */
  tokens: SnapshotTokens;
}

export class SnapshotParseError extends Error {
  override name = 'SnapshotParseError';
}

const SnapshotSchema = z.object({
  schemaVersion: z.literal(SNAPSHOT_SCHEMA_VERSION),
  server: z.object({ name: z.string(), version: z.string() }),
  instructions: z.string().optional(),
  tools: z.array(ToolSchema),
  resources: z.array(ResourceSchema),
  resourceTemplates: z.array(ResourceTemplateSchema),
  prompts: z.array(PromptSchema),
});

/** Turns a discovered catalog into its stable form. Fields that are not part of the interface, such as `_meta`, are left out. */
export function createSnapshot(source: Omit<ServerSnapshot, 'capabilities'>): CatalogSnapshot {
  const catalog = {
    instructions: source.instructions || undefined,
    tools: sorted(
      source.tools.map(({ name, title, description, inputSchema, outputSchema, annotations }) =>
        compact({
          name,
          title,
          description,
          inputSchema: sortKeys(inputSchema),
          outputSchema: sortKeys(outputSchema),
          annotations: sortKeys(annotations) as typeof annotations,
        }),
      ),
      ({ name }) => name,
    ),
    resources: sorted(
      source.resources.map((resource) => compact({ uri: resource.uri, ...resourceFields(resource) })),
      ({ uri }) => uri,
    ),
    resourceTemplates: sorted(
      source.resourceTemplates.map((template) => compact({ uriTemplate: template.uriTemplate, ...resourceFields(template) })),
      ({ uriTemplate }) => uriTemplate,
    ),
    prompts: sorted(
      source.prompts.map((prompt) =>
        compact({
          name: prompt.name,
          title: prompt.title,
          description: prompt.description,
          arguments: prompt.arguments?.map(({ name, title, description, required }) =>
            compact({ name, title, description, required }),
          ),
        }),
      ),
      ({ name }) => name,
    ),
  };
  const tokens = analyzeTokens({ capabilities: {}, ...catalog });

  return {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    server: { name: source.serverInfo?.name ?? 'unknown', version: source.serverInfo?.version ?? 'unknown' },
    ...catalog,
    tokens: {
      total: tokens.total,
      instructions: tokens.instructions,
      tools: tokens.toolsTotal,
      resources: tokens.resourcesTotal,
      prompts: tokens.promptsTotal,
      byTool: sorted(
        tokens.tools.map(({ name, tokens: cost }) => ({ name, tokens: cost })),
        ({ name }) => name,
      ),
    },
  };
}

/** Formatted JSON with a trailing newline, ready to commit. */
export function serializeSnapshot(snapshot: CatalogSnapshot): string {
  return `${JSON.stringify(snapshot, null, 2)}\n`;
}

/** Reads a snapshot file. Token counts are recomputed, so both sides of a diff always use the same estimator. */
export function parseSnapshot(source: string): CatalogSnapshot {
  let data: unknown;
  try {
    data = JSON.parse(source.replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new SnapshotParseError(`Snapshot is not valid JSON: ${errorMessage(error)}`);
  }
  if (isObject(data) && data.schemaVersion !== undefined && data.schemaVersion !== SNAPSHOT_SCHEMA_VERSION) {
    throw new SnapshotParseError(
      `Unsupported snapshot schemaVersion ${JSON.stringify(data.schemaVersion)}: this version reads ${SNAPSHOT_SCHEMA_VERSION}`,
    );
  }
  const result = SnapshotSchema.safeParse(data);
  if (!result.success) {
    const issues = result.error.issues.map((issue) => `  ${issue.path.join('.') || '(root)'}: ${issue.message}`);
    throw new SnapshotParseError(`Invalid snapshot:\n${issues.join('\n')}`);
  }
  const { server, ...catalog } = result.data;
  return createSnapshot({ serverInfo: server, ...catalog });
}

/** Sorts object keys at every depth. Array order is kept: it can carry meaning, as in `enum` or `prefixItems`. */
export function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (!isObject(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sortKeys(value[key])]),
  );
}

/** Equal for values that differ only in key order. */
export function canonical(value: unknown): string {
  return JSON.stringify(sortKeys(value)) ?? '';
}

function resourceFields({ name, title, description, mimeType, annotations }: ResourceInfo | ResourceTemplateInfo) {
  // lastModified changes with the content, not with the interface.
  const stable = isObject(annotations) ? { ...annotations, lastModified: undefined } : undefined;
  return { name, title, description, mimeType, annotations: stable && sortKeys(compact(stable)) };
}

/** Drops undefined fields, so a created snapshot equals its parsed file. */
function compact<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as T;
}

/** Orders by code unit, independent of locale. Entries that share a key are ordered by content. */
function sorted<T>(items: T[], key: (item: T) => string): T[] {
  return items
    .map((item) => ({ item, key: key(item), content: canonical(item) }))
    .sort((a, b) => compare(a.key, b.key) || compare(a.content, b.content))
    .map(({ item }) => item);
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
