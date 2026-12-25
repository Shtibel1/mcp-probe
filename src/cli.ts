#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises';
import { type CliOptions, HELP, parseCliArgs, UsageError } from './args.js';
import { errorMessage } from './client.js';
import { parseContract } from './contracts.js';
import { probeServer } from './probe.js';
import { formatReport } from './reporters.js';
import { VERSION } from './version.js';

const EXIT = { ok: 0, failed: 1, error: 2 } as const;

async function run(options: CliOptions): Promise<number> {
  const contracts = options.contractsPath
    ? parseContract(await readFile(options.contractsPath, 'utf8'))
    : undefined;
  const report = await probeServer(options.target, { ...options, contracts });

  const color = process.stdout.isTTY === true && !options.out && !process.env.NO_COLOR;
  const output = formatReport(report, options.format, { color });
  if (options.out) {
    await writeFile(options.out, output);
    console.error(`${report.passed ? 'PASS' : 'FAIL'}: report written to ${options.out}`);
  } else {
    process.stdout.write(output);
  }
  return report.passed ? EXIT.ok : EXIT.failed;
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
