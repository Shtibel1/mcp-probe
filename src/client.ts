import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  type CallToolResult,
  CallToolResultSchema,
  ErrorCode,
  type GetPromptResult,
  type Implementation,
  McpError,
  type ReadResourceResult,
  type ServerCapabilities,
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { VERSION } from './version.js';

export const DEFAULT_TIMEOUT_MS = 15_000;

export interface StdioTarget {
  type: 'stdio';
  command: string;
  args?: string[];
  /** Added on top of the SDK's safe default environment (PATH, HOME, ...). */
  env?: Record<string, string>;
  cwd?: string;
}

export interface HttpTarget {
  type: 'http';
  url: string;
  headers?: Record<string, string>;
}

export type ProbeTarget = StdioTarget | HttpTarget;

/*
 * The SDK's own list schemas reject malformed entries, for example a tool whose
 * inputSchema root is not an object. Those are exactly the defects the linter
 * has to report, so discovery parses only the fields it cannot do without.
 */
export const ToolSchema = z.looseObject({
  name: z.string(),
  title: z.string().optional(),
  description: z.string().optional(),
  inputSchema: z.unknown().optional(),
  outputSchema: z.unknown().optional(),
  annotations: z.record(z.string(), z.unknown()).optional(),
});

export const ResourceSchema = z.looseObject({
  uri: z.string(),
  name: z.string().optional(),
  description: z.string().optional(),
  mimeType: z.string().optional(),
});

export const ResourceTemplateSchema = z.looseObject({
  uriTemplate: z.string(),
  name: z.string().optional(),
  description: z.string().optional(),
  mimeType: z.string().optional(),
});

export const PromptSchema = z.looseObject({
  name: z.string(),
  description: z.string().optional(),
  arguments: z
    .array(
      z.looseObject({
        name: z.string(),
        description: z.string().optional(),
        required: z.boolean().optional(),
      }),
    )
    .optional(),
});

export type ToolInfo = z.infer<typeof ToolSchema>;
export type ResourceInfo = z.infer<typeof ResourceSchema>;
export type ResourceTemplateInfo = z.infer<typeof ResourceTemplateSchema>;
export type PromptInfo = z.infer<typeof PromptSchema>;

const cursor = { nextCursor: z.string().optional() };
const ToolsPage = z.looseObject({ tools: z.array(ToolSchema), ...cursor });
const ResourcesPage = z.looseObject({ resources: z.array(ResourceSchema), ...cursor });
const TemplatesPage = z.looseObject({ resourceTemplates: z.array(ResourceTemplateSchema), ...cursor });
const PromptsPage = z.looseObject({ prompts: z.array(PromptSchema), ...cursor });

/** Everything a server advertises, captured once and analysed offline. */
export interface ServerSnapshot {
  serverInfo?: Implementation;
  instructions?: string;
  capabilities: ServerCapabilities;
  tools: ToolInfo[];
  resources: ResourceInfo[];
  resourceTemplates: ResourceTemplateInfo[];
  prompts: PromptInfo[];
}

export class ProbeConnectionError extends Error {
  override name = 'ProbeConnectionError';
}

type ListMethod = 'tools/list' | 'resources/list' | 'resources/templates/list' | 'prompts/list';

export class ProbeClient {
  readonly #client: Client;
  readonly #transport: StdioClientTransport | StreamableHTTPClientTransport;
  readonly #timeoutMs: number;

  private constructor(
    client: Client,
    transport: StdioClientTransport | StreamableHTTPClientTransport,
    timeoutMs: number,
  ) {
    this.#client = client;
    this.#transport = transport;
    this.#timeoutMs = timeoutMs;
  }

  static async connect(target: ProbeTarget, options: { timeoutMs?: number } = {}): Promise<ProbeClient> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const transport = createTransport(target);
    const stderrTail = captureStderr(transport);
    const client = new Client({ name: 'mcp-probe', version: VERSION });
    const probe = new ProbeClient(client, transport, timeoutMs);

    try {
      await client.connect(transport, probe.#requestOptions());
    } catch (error) {
      await probe.close();
      const stderr = stderrTail().trim();
      throw new ProbeConnectionError(
        `Could not connect to ${describeTarget(target)}: ${errorMessage(error)}` +
          (stderr ? `\nServer stderr:\n${stderr}` : ''),
        { cause: error },
      );
    }
    return probe;
  }

  /** Lists everything the server advertises. Capabilities it does not declare are skipped. */
  async discover(): Promise<ServerSnapshot> {
    const capabilities = this.#client.getServerCapabilities() ?? {};
    const has = { tools: !!capabilities.tools, resources: !!capabilities.resources, prompts: !!capabilities.prompts };

    const [tools, resources, resourceTemplates, prompts] = await Promise.all([
      has.tools ? this.#listAll('tools/list', ToolsPage, (page) => page.tools) : [],
      has.resources ? this.#listAll('resources/list', ResourcesPage, (page) => page.resources) : [],
      has.resources
        ? this.#listAll('resources/templates/list', TemplatesPage, (page) => page.resourceTemplates)
        : [],
      has.prompts ? this.#listAll('prompts/list', PromptsPage, (page) => page.prompts) : [],
    ]);

    return {
      serverInfo: this.#client.getServerVersion(),
      instructions: this.#client.getInstructions(),
      capabilities,
      tools,
      resources,
      resourceTemplates,
      prompts,
    };
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> {
    const result = await this.#client.callTool({ name, arguments: args }, CallToolResultSchema, this.#requestOptions());
    return result as CallToolResult;
  }

  readResource(uri: string): Promise<ReadResourceResult> {
    return this.#client.readResource({ uri }, this.#requestOptions());
  }

  getPrompt(name: string, args: Record<string, string> = {}): Promise<GetPromptResult> {
    return this.#client.getPrompt({ name, arguments: args }, this.#requestOptions());
  }

  async close(): Promise<void> {
    if (this.#transport instanceof StreamableHTTPClientTransport && this.#transport.sessionId) {
      // Best effort: an unresponsive server must not keep the probe from exiting.
      await Promise.race([this.#transport.terminateSession().catch(() => {}), delay(2_000)]);
    }
    await this.#client.close().catch(() => {});
  }

  #requestOptions(): { timeout: number } {
    return { timeout: this.#timeoutMs };
  }

  async #listAll<S extends z.ZodType<{ nextCursor?: string }>, T>(
    method: ListMethod,
    schema: S,
    pick: (page: z.output<S>) => T[],
  ): Promise<T[]> {
    const items: T[] = [];
    const seen = new Set<string>();
    let next: string | undefined;
    do {
      let page: z.output<S>;
      try {
        page = (await this.#client.request(
          { method, params: next === undefined ? {} : { cursor: next } },
          schema,
          this.#requestOptions(),
        )) as z.output<S>;
      } catch (error) {
        if (error instanceof McpError && error.code === ErrorCode.MethodNotFound) return items;
        throw error;
      }
      items.push(...pick(page));
      next = page.nextCursor;
      if (next !== undefined) {
        if (seen.has(next)) throw new Error(`${method} returned the same pagination cursor twice: ${next}`);
        seen.add(next);
      }
    } while (next !== undefined);
    return items;
  }
}

/** Human-readable target. URL credentials, query strings and headers are left out so reports are safe to publish. */
export function describeTarget(target: ProbeTarget): string {
  if (target.type === 'stdio') return [target.command, ...(target.args ?? [])].join(' ');
  if (!URL.canParse(target.url)) return target.url;
  const { origin, pathname } = new URL(target.url);
  return origin + pathname;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function createTransport(target: ProbeTarget): StdioClientTransport | StreamableHTTPClientTransport {
  if (target.type === 'stdio') {
    return new StdioClientTransport({
      command: target.command,
      args: target.args,
      cwd: target.cwd,
      env: { ...getDefaultEnvironment(), ...target.env },
      stderr: 'pipe',
    });
  }
  if (!URL.canParse(target.url) || !/^https?:$/.test(new URL(target.url).protocol)) {
    throw new ProbeConnectionError(`Not an http(s) URL: ${target.url}`);
  }
  return new StreamableHTTPClientTransport(new URL(target.url), { requestInit: { headers: target.headers } });
}

/** Drains the child's stderr (a full pipe would block it) and keeps the end for error messages. */
function captureStderr(transport: StdioClientTransport | StreamableHTTPClientTransport): () => string {
  let tail = '';
  if (transport instanceof StdioClientTransport) {
    transport.stderr?.on('data', (chunk: Buffer) => {
      tail = (tail + chunk.toString('utf8')).slice(-2_000);
    });
  }
  return () => tail;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });
}
