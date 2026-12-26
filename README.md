# mcp-probe

[![CI](https://github.com/Shtibel1/mcp-probe/actions/workflows/ci.yml/badge.svg)](https://github.com/Shtibel1/mcp-probe/actions/workflows/ci.yml)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6?logo=typescript&logoColor=white)](tsconfig.json)
[![Node](https://img.shields.io/badge/node-%E2%89%A5%2020-339933?logo=nodedotjs&logoColor=white)](package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

Audit any [Model Context Protocol](https://modelcontextprotocol.io) server from the command line or from TypeScript, over stdio or Streamable HTTP:

- **Lint** the tool, resource and prompt catalog for problems that confuse models or break clients.
- **Measure** how many context tokens the catalog costs, and which tools cost the most.
- **Test** behavior with declarative YAML or JSON contracts.
- **Compare** the catalog with a saved snapshot and stop breaking changes before they ship.

## Why

A model sees an MCP server only through its catalog. A missing description or a `required` field that does not exist never throws; the agent just picks the wrong tool. Clients also typically load the whole catalog into context, so every session pays for a bloated one. And when a release renames a parameter, agents and prompts written against the old schema start failing with no compiler to warn anyone. mcp-probe turns all three into checks that can fail a build.

## Quickstart

Requires Node 20 or later. mcp-probe is installed from GitHub; it is not on npm.

```bash
# A local server over stdio
npx -y github:Shtibel1/mcp-probe#v0.2.0 audit --stdio "node dist/server.js"

# A remote server over Streamable HTTP
npx -y github:Shtibel1/mcp-probe#v0.2.0 audit --url https://example.com/mcp --header "Authorization: Bearer $TOKEN"
```

To add it to a project, run `npm install -D github:Shtibel1/mcp-probe#v0.2.0` and call `npx mcp-probe`.

Output for the deliberately broken [test server](test/fixtures/flawed-server.ts), shortened:

```text
mcp-probe audit  flawed-fixture 0.0.1
node --import tsx test/fixtures/stdio.ts flawed
5 tools · 1 resource · 1 prompt

Tokens (estimated)
  284 total · 0.22% of 128k · 0.14% of 200k · budget ok (warn 4,000, max 12,000)
  tools 268 · resources 11 · prompts 5 · instructions 0
  long_winded         186  65.49%
  lookup               22  7.75%
  lookup               22  7.75%
  no_description       21  7.39%
  bad name!            17  5.99%

Lint  5 errors, 4 warnings, 7 info
  error   duplicate-tool-name
          2 tools share the name "lookup".
          tool:lookup
          → Give every tool a unique name; clients can only reach one of them.
  error   required-property-undefined
          "ghost" is required but not defined in properties.
          tool:no_description
          → Define "ghost" in properties or remove it from required.
  ...
  info    tool-annotations-missing
          Tool declares no readOnlyHint, destructiveHint or idempotentHint.
          tool:lookup, tool:lookup, tool:bad name!, tool:no_description, tool:long_winded
          → Add annotations so clients can decide when to ask the user for confirmation.
  ...

FAIL
```

## Commands

| Command | What it does |
| --- | --- |
| `audit` | Lints the catalog and checks its token budget. Also runs contracts when `--contracts` is given. |
| `test` | Runs a contract file only. |
| `tokens` | Shows what the catalog costs and checks the token budget. |
| `snapshot` | Saves the catalog as stable JSON. See [Snapshots and breaking changes](#snapshots-and-breaking-changes). |
| `diff` | Compares the catalog with a snapshot and fails on breaking changes. |

| Option | Meaning |
| --- | --- |
| `--stdio <cmd>` | Start a server and talk to it over stdio. Quote the whole command. |
| `--url <url>` | Connect to a Streamable HTTP server. |
| `--header "K: V"` | HTTP header. Repeatable. |
| `--env K[=V]` | Environment variable for the `--stdio` server. Without a value it is passed through from your shell. Repeatable. |
| `--contracts <path>` | YAML or JSON contract file. |
| `--format <name>` | `pretty` (default), `json`, `markdown` or `junit`. |
| `-o`, `--output <file>` | Write to a file instead of stdout. `--out` works too. |
| `--strict` | Fail on warnings. |
| `--disable <rule>` | Turn off a lint rule. Repeatable. |
| `--warn-tokens <n>` | Token budget warning threshold. Default 4000. |
| `--max-tokens <n>` | Token budget limit. Default 12000. |
| `--baseline <file>` | `diff`: the snapshot to compare with. |
| `--target <file>` | `diff`: compare another snapshot instead of a live server. |
| `--allow-breaking` | `diff`: report breaking changes without failing. |
| `--max-token-delta <n>` | `diff`: fail when the catalog grows by more than `n` tokens. `0` allows no growth. |
| `--timeout <ms>` | Per-request timeout. Default 15000. |
| `--version`, `--help` | Print the version or the help text. |

Exit codes: `0` all checks passed, `1` a check failed, `2` usage, contract file, snapshot file or connection error.

A stdio server inherits only basic variables such as `PATH` and `HOME`, so pass secrets with `--env API_KEY`. Reports include the `--stdio` command line but never headers, `--env` values or URL query strings.

## Lint rules

| Rule | Severity | Reports |
| --- | --- | --- |
| `duplicate-tool-name` | error | Two or more tools with the same name |
| `tool-name-format` | error | Names that do not match `^[a-zA-Z0-9_-]{1,64}$`. Only a warning for dots and names of 65-128 characters, which MCP allows but several model APIs reject |
| `tool-description-missing` | error | Tools without a description |
| `tool-description-short` | warning | Descriptions under 15 characters |
| `tool-description-long` | warning | Descriptions over 600 characters |
| `input-schema-type` | error | An `inputSchema` whose root is not `type: "object"` |
| `required-property-undefined` | error | `required` entries missing from `properties` |
| `property-description-missing` | warning | Parameters without a description, at any depth |
| `array-items-missing` | warning | Array schemas without `items` |
| `tool-annotations-missing` | info | Tools without `readOnlyHint`, `destructiveHint` or `idempotentHint` |
| `resource-description-missing` | info | Resources and templates without a description |
| `prompt-description-missing` | info | Prompts without a description |
| `token-budget-warning` | warning | A catalog over `--warn-tokens` |
| `token-budget-exceeded` | error | A catalog over `--max-tokens` |

Errors fail the audit, warnings fail it with `--strict`, and info never does.

## Contracts

```yaml
expect: # names the server must list
  tools: [get_user]
  resources: [config://app]

cases:
  - title: returns a user profile
    name: get_user # kind defaults to "tool"
    args: { id: 7 }
    maxLatencyMs: 2000
    contains: ['"admin"']
    json:
      - { path: id, equals: 7 }
      - { path: tags.0, type: string }
      - { path: password, exists: false }

  - title: rejects an unknown user
    name: get_user
    args: { id: 101 }
    expectError: true
    matches: ["not found"]

  - kind: resource
    uri: config://app
    contains: [env]
```

| Field | Meaning |
| --- | --- |
| `kind` | `tool` (default), `resource` or `prompt` |
| `name` / `uri` | Tool or prompt name / resource URI |
| `title` | Label in reports |
| `args` | Tool or prompt arguments |
| `expectError` | The call must fail. Timeouts and dropped connections do not count |
| `maxLatencyMs` | Upper bound for the round trip |
| `contains`, `notContains` | Substrings of the text output |
| `matches` | Regular expressions for the text output |
| `json` | Checks on JSON output, falling back to `structuredContent`. `path` is dotted (`items.0.id` or `items[0].id`); combine it with `equals`, `type` or `exists` |

Contracts call real tools, so point them at a test environment if your tools have side effects. Unknown fields are rejected, which catches typos. See [examples/contracts.example.yaml](examples/contracts.example.yaml) for a file you can run.

## Snapshots and breaking changes

Save the catalog once and commit the file:

```bash
npx mcp-probe snapshot --stdio "node dist/server.js" --output mcp-snapshot.json
```

Then compare the server with it, or compare two files without starting anything:

```bash
npx mcp-probe diff --baseline mcp-snapshot.json --stdio "node dist/server.js"
npx mcp-probe diff --baseline v1.json --target v2.json
```

Output for the [clean](test/fixtures/clean-server.ts) and [evolved](test/fixtures/evolved-server.ts) test servers:

```text
mcp-probe diff  clean-fixture 1.2.3 → 2.0.0
3 breaking · 3 non-breaking

Breaking
  tool:sleep
    tool-removed             Removed the tool
  tool:get_user
    property-type-changed    Type of "id" changed from integer to string
  prompt:greet
    required-argument-added  Added required argument "tone"

Non-breaking
  tool:get_user
    optional-property-added  Added optional property "fields"
  tool:sum_numbers
    metadata-changed         Changed description
  tool:search_users
    tool-added               Added the tool

Tokens (estimated)
  326 → 343 tokens (+17, +5.21%)
  instructions 0 · tools +3 · resources 0 · prompts +14
  search_users      +61  0 → 61
  sleep             -60  60 → 0
  get_user           +5  88 → 93
  sum_numbers        -3  68 → 65

FAIL
```

`diff` exits 1 on a breaking change unless `--allow-breaking` is set, and when the total grows by more than `--max-token-delta`. The two checks are independent.

| Breaking | When |
| --- | --- |
| `tool-removed`, `resource-removed`, `resource-template-removed`, `prompt-removed` | An entry is gone or was renamed |
| `required-property-added`, `property-now-required` | Calls without the property start failing |
| `property-removed` | A tool parameter is gone |
| `property-type-changed` | A type that used to be accepted no longer is: `string` to `number`, `number` to `integer`, a narrower union, or a type where there was none |
| `enum-narrowed` | Allowed values were removed, or an open value became an enum |
| `required-argument-added`, `argument-now-required`, `argument-removed` | The same for prompt arguments |

| Non-breaking | When |
| --- | --- |
| `tool-added`, `resource-added`, `resource-template-added`, `prompt-added` | A new entry |
| `optional-property-added`, `property-now-optional` | Existing calls stay valid |
| `property-type-widened`, `enum-widened` | More values are accepted |
| `optional-argument-added`, `argument-now-optional` | The same for prompt arguments |
| `metadata-changed`, `instructions-changed` | Titles, descriptions, annotations, MIME types or server instructions |
| `input-schema-changed` | Any other schema keyword, such as `description`, `default`, `pattern`, `minLength` or `additionalProperties` |
| `output-schema-changed` | Any change to a tool's `outputSchema` |

Schemas are compared at every depth, through `anyOf`, `oneOf`, `allOf` and local `$ref`s. The last two rows deserve a look in review: a stricter `pattern` or a removed output field can break someone, but mcp-probe does not judge them.

Snapshots are sorted, so a server that lists its tools in a different order produces the same file. They hold names, descriptions and schemas, never the command line, URL, headers or environment. Token counts in the file are there for reading; `diff` recomputes both sides, so upgrading mcp-probe does not show up as token growth.

## GitHub Actions

```yaml
- run: npm ci && npm run build
- name: Audit MCP server
  run: |
    npx -y github:Shtibel1/mcp-probe#v0.2.0 audit \
      --stdio "node dist/server.js" \
      --contracts contracts.yaml \
      --format markdown --out mcp-report.md
- if: always()
  run: cat mcp-report.md >> "$GITHUB_STEP_SUMMARY"
```

Use `--format junit` for test dashboards.

To check pull requests for breaking changes, commit `mcp-snapshot.json` and add:

```yaml
- name: Check for breaking MCP changes
  run: |
    npx -y github:Shtibel1/mcp-probe#v0.2.0 diff \
      --baseline mcp-snapshot.json \
      --stdio "node dist/server.js" \
      --max-token-delta 500 \
      --format markdown --output mcp-diff.md
- if: always()
  run: cat mcp-diff.md >> "$GITHUB_STEP_SUMMARY"
```

When a change is intended, run `snapshot` again and commit the new file with it; the pull request then shows exactly what callers will see.

## TypeScript API

```ts
import { formatReport, parseContract, probeServer } from 'mcp-probe';

const report = await probeServer(
  { type: 'stdio', command: 'node', args: ['dist/server.js'] },
  {
    strict: true,
    maxTokens: 8000,
    contracts: parseContract('cases: [{ name: ping, contains: [pong] }]'),
  },
);

console.log(formatReport(report, 'markdown'));
if (!report.passed) process.exitCode = 1;
```

Comparing snapshots:

```ts
import { readFile } from 'node:fs/promises';
import { captureSnapshot, diffSnapshots, formatDiff, parseSnapshot } from 'mcp-probe';

const baseline = parseSnapshot(await readFile('mcp-snapshot.json', 'utf8'));
const current = await captureSnapshot({ type: 'http', url: 'https://example.com/mcp' });
const diff = diffSnapshots(baseline, current, { maxTokenDelta: 500 });

console.log(formatDiff(diff, 'markdown'));
if (!diff.passed) process.exitCode = 1;
```

| Export | Use |
| --- | --- |
| `probeServer(target, options)` | Connect, run the checks, disconnect |
| `ProbeClient` | Connect and explore: `discover`, `callTool`, `readResource`, `getPrompt`, `close` |
| `auditSnapshot(snapshot, options)` | Lint and measure a catalog offline |
| `lintSnapshot`, `analyzeTokens` | The two halves of `auditSnapshot` |
| `runContracts(client, contract)`, `parseContract(text)` | Contract tests against a `ProbeClient` or your own stub |
| `formatReport(report, format)` | `pretty`, `json`, `markdown` or `junit` |
| `captureSnapshot(target)` | Connect, take a `CatalogSnapshot`, disconnect |
| `createSnapshot(catalog)`, `serializeSnapshot`, `parseSnapshot` | Build a snapshot from `ProbeClient.discover()`, write it and read it back |
| `diffSnapshots(baseline, target, options)` | Compare two snapshots; options are `allowBreaking` and `maxTokenDelta` |
| `formatDiff(diff, format)` | Same formats as `formatReport`. Also available one by one: `formatDiffText`, `formatDiffJson`, `formatDiffMarkdown`, `formatDiffJunit` |
| `CHANGE_KINDS` | Every change kind and whether it is breaking |
| `estimateTokens(text)` | The token estimator on its own |

## How tokens are estimated

Counts are estimates. mcp-probe ships no tokenizer; it splits text roughly where byte-pair encoders do (words, camelCase parts, digit groups, punctuation runs, line breaks) and weights each piece by script, so Hebrew, Arabic or Chinese text is not counted as if it were English.

The weights were calibrated against OpenAI's `o200k_base`. On the tool catalogs of four real MCP servers the estimate was 1-7% below the true count. Expect larger errors on short non-Latin text and on other tokenizers; older ones such as `cl100k_base` spend more than twice as many tokens on Hebrew. Clients also differ in what they load: the total covers instructions, tools, resources and prompts, although many clients inject only tools.

## Development

```bash
npm ci          # installs and builds
npm run typecheck
npm test        # builds, then runs unit, stdio, HTTP and CLI tests
```

## License

[MIT](LICENSE)
