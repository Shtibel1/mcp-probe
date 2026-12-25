# mcp-probe

[![CI](https://github.com/Shtibel1/mcp-probe/actions/workflows/ci.yml/badge.svg)](https://github.com/Shtibel1/mcp-probe/actions/workflows/ci.yml)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6?logo=typescript&logoColor=white)](tsconfig.json)
[![Node](https://img.shields.io/badge/node-%E2%89%A5%2020-339933?logo=nodedotjs&logoColor=white)](package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

Audit any [Model Context Protocol](https://modelcontextprotocol.io) server from the command line or from TypeScript, over stdio or Streamable HTTP:

- **Lint** the tool, resource and prompt catalog for problems that confuse models or break clients.
- **Measure** how many context tokens the catalog costs, and which tools cost the most.
- **Test** behavior with declarative YAML or JSON contracts.

## Why

A model sees an MCP server only through its catalog. A missing description or a `required` field that does not exist never throws; the agent just picks the wrong tool. Clients also typically load the whole catalog into context, so every session pays for a bloated one. mcp-probe turns both into checks that can fail a build.

## Quickstart

Requires Node 20 or later. mcp-probe is installed from GitHub; it is not on npm.

```bash
# A local server over stdio
npx -y github:Shtibel1/mcp-probe#v0.1.0 audit --stdio "node dist/server.js"

# A remote server over Streamable HTTP
npx -y github:Shtibel1/mcp-probe#v0.1.0 audit --url https://example.com/mcp --header "Authorization: Bearer $TOKEN"
```

To add it to a project, run `npm install -D github:Shtibel1/mcp-probe#v0.1.0` and call `npx mcp-probe`.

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

| Option | Meaning |
| --- | --- |
| `--stdio <cmd>` | Start a server and talk to it over stdio. Quote the whole command. |
| `--url <url>` | Connect to a Streamable HTTP server. |
| `--header "K: V"` | HTTP header. Repeatable. |
| `--env K[=V]` | Environment variable for the `--stdio` server. Without a value it is passed through from your shell. Repeatable. |
| `--contracts <path>` | YAML or JSON contract file. |
| `--format <name>` | `pretty` (default), `json`, `markdown` or `junit`. |
| `--out <file>` | Write the report to a file instead of stdout. |
| `--strict` | Fail on warnings. |
| `--disable <rule>` | Turn off a lint rule. Repeatable. |
| `--warn-tokens <n>` | Token budget warning threshold. Default 4000. |
| `--max-tokens <n>` | Token budget limit. Default 12000. |
| `--timeout <ms>` | Per-request timeout. Default 15000. |
| `--version`, `--help` | Print the version or the help text. |

Exit codes: `0` all checks passed, `1` a check failed, `2` usage, contract file or connection error.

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

## GitHub Actions

```yaml
- run: npm ci && npm run build
- name: Audit MCP server
  run: |
    npx -y github:Shtibel1/mcp-probe#v0.1.0 audit \
      --stdio "node dist/server.js" \
      --contracts contracts.yaml \
      --format markdown --out mcp-report.md
- if: always()
  run: cat mcp-report.md >> "$GITHUB_STEP_SUMMARY"
```

Use `--format junit` for test dashboards.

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

| Export | Use |
| --- | --- |
| `probeServer(target, options)` | Connect, run the checks, disconnect |
| `ProbeClient` | Connect and explore: `discover`, `callTool`, `readResource`, `getPrompt`, `close` |
| `auditSnapshot(snapshot, options)` | Lint and measure a catalog offline |
| `lintSnapshot`, `analyzeTokens` | The two halves of `auditSnapshot` |
| `runContracts(client, contract)`, `parseContract(text)` | Contract tests against a `ProbeClient` or your own stub |
| `formatReport(report, format)` | `pretty`, `json`, `markdown` or `junit` |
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
