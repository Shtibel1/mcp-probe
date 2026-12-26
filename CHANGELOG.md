# Changelog

## 0.2.0 - 2026-12-26

Catalog snapshots and breaking-change diffs.

- `snapshot` command: saves the catalog as sorted, git-friendly JSON with its token breakdown.
- `diff` command: compares a snapshot with a live server or another snapshot, classifies every change as breaking or non-breaking, and reports token deltas in total, per category and per tool.
- `diff` exits 1 on breaking changes unless `--allow-breaking` is set, and when the catalog grows by more than `--max-token-delta`.
- Input schemas are compared through nested objects, arrays, unions, `allOf` and local `$ref`s, including recursive ones.
- `diff` supports all report formats: pretty, JSON, Markdown and JUnit.
- `--output` / `-o` as another name for `--out` on every command.
- API: `CHANGE_KINDS`, `captureSnapshot`, `createSnapshot`, `serializeSnapshot`, `parseSnapshot`, `diffSnapshots`, `formatDiff` and one formatter per format.

## 0.1.0 - 2026-12-25

Initial release.

- `audit`, `test` and `tokens` commands over stdio and Streamable HTTP.
- 14 lint rules for tools, resources, prompts and the token budget, with `--strict` and `--disable`.
- Dependency-free token estimator with a per-tool breakdown and context-window shares.
- Declarative contract tests in YAML or JSON for tools, resources and prompts.
- Pretty, JSON, Markdown and JUnit reports.
- Typed programmatic API.
