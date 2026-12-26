#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises';
import {
  type CliOptions,
  type DiffCliOptions,
  HELP,
  type ProbeCliOptions,
  parseCliArgs,
  type SnapshotCliOptions,
  UsageError,
} from './args.js';
import { errorMessage } from './client.js';
import { parseContract } from './contracts.js';
import { diffSnapshots } from './diff.js';
import { captureSnapshot, probeServer } from './probe.js';
import { formatDiff, formatReport } from './reporters.js';
import { type CatalogSnapshot, parseSnapshot, SnapshotParseError, serializeSnapshot } from './snapshot.js';
import { VERSION } from './version.js';

const EXIT = { ok: 0, failed: 1, error: 2 } as const;

function run(options: CliOptions): Promise<number> {
  switch (options.command) {
    case 'snapshot':
      return runSnapshot(options);
    case 'diff':
      return runDiff(options);
    default:
      return runProbe(options);
  }
}

async function runProbe(options: ProbeCliOptions): Promise<number> {
  const contracts = options.contractsPath
    ? parseContract(await readFile(options.contractsPath, 'utf8'))
    : undefined;
  const report = await probeServer(options.target, { ...options, contracts });
  return finish(report.passed, formatReport(report, options.format, { color: useColor(options) }), options.out);
}

async function runSnapshot(options: SnapshotCliOptions): Promise<number> {
  const output = serializeSnapshot(await captureSnapshot(options.target, options));
  if (options.out) {
    await writeFile(options.out, output);
    console.error(`Snapshot written to ${options.out}`);
  } else {
    process.stdout.write(output);
  }
  return EXIT.ok;
}

async function runDiff(options: DiffCliOptions): Promise<number> {
  const { target } = options;
  const baseline = await readSnapshot(options.baselinePath);
  const current = target.type === 'file' ? await readSnapshot(target.path) : await captureSnapshot(target, options);
  const diff = diffSnapshots(baseline, current, options);
  return finish(diff.passed, formatDiff(diff, options.format, { color: useColor(options) }), options.out);
}

async function readSnapshot(path: string): Promise<CatalogSnapshot> {
  const source = await readFile(path, 'utf8');
  try {
    return parseSnapshot(source);
  } catch (error) {
    throw new SnapshotParseError(`${path}: ${errorMessage(error)}`, { cause: error });
  }
}

function useColor({ out }: { out?: string }): boolean {
  return process.stdout.isTTY === true && !out && !process.env.NO_COLOR;
}

async function finish(passed: boolean, output: string, out?: string): Promise<number> {
  if (out) {
    await writeFile(out, output);
    console.error(`${passed ? 'PASS' : 'FAIL'}: report written to ${out}`);
  } else {
    process.stdout.write(output);
  }
  return passed ? EXIT.ok : EXIT.failed;
}

async function main(argv: string[]): Promise<number> {
  try {
    const options = parseCliArgs(argv);
    if (options === 'help') console.log(HELP);
    else if (options === 'version') console.log(VERSION);
    else return await run(options);
    return EXIT.ok;
  } catch (error) {
    console.error(`mcp-probe: ${errorMessage(error)}`);
    if (error instanceof UsageError) console.error('Run "mcp-probe --help" for usage.');
    return EXIT.error;
  }
}

process.exitCode = await main(process.argv.slice(2));
