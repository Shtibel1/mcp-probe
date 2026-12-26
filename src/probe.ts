import { describeTarget, ProbeClient, type ProbeTarget, type ServerSnapshot } from './client.js';
import { type ContractInput, type ContractReport, runContracts, validateContract } from './contracts.js';
import { type LintOptions, type LintReport, lintSnapshot } from './lint.js';
import { type CatalogSnapshot, createSnapshot } from './snapshot.js';
import { analyzeTokens, type TokenReport } from './tokens.js';
import { VERSION } from './version.js';

/** `audit`: lint and tokens, plus contracts when given. `test`: contracts only. `tokens`: token budget only. */
export type ProbeCommand = 'audit' | 'test' | 'tokens';

export interface ProbeOptions extends LintOptions {
  command?: ProbeCommand;
  contracts?: ContractInput;
  /** Per-request timeout. Default 15000. */
  timeoutMs?: number;
}

export interface AuditReport {
  passed: boolean;
  lint: LintReport;
  tokens: TokenReport;
}

export interface ProbeReport {
  probeVersion: string;
  command: ProbeCommand;
  target: string;
  passed: boolean;
  server: {
    name: string;
    version: string;
    tools: number;
    resources: number;
    resourceTemplates: number;
    prompts: number;
  };
  lint?: LintReport;
  tokens?: TokenReport;
  contracts?: ContractReport;
}

/** Lints and measures a snapshot without a connection. */
export function auditSnapshot(snapshot: ServerSnapshot, options: LintOptions = {}): AuditReport {
  const lint = lintSnapshot(snapshot, options);
  return { passed: lint.passed, lint, tokens: analyzeTokens(snapshot, options) };
}

/** Connects to a server and captures its catalog for `diffSnapshots` or `serializeSnapshot`. */
export async function captureSnapshot(target: ProbeTarget, options: { timeoutMs?: number } = {}): Promise<CatalogSnapshot> {
  const client = await ProbeClient.connect(target, options);
  try {
    return createSnapshot(await client.discover());
  } finally {
    await client.close();
  }
}

/** Connects to a server, runs the requested checks and always closes the connection. */
export async function probeServer(target: ProbeTarget, options: ProbeOptions = {}): Promise<ProbeReport> {
  const command = options.command ?? 'audit';
  if (command === 'test' && !options.contracts) throw new TypeError('The "test" command needs contracts');
  const contract = options.contracts && command !== 'tokens' ? validateContract(options.contracts) : undefined;

  const client = await ProbeClient.connect(target, { timeoutMs: options.timeoutMs });
  try {
    const snapshot = await client.discover();
    const report: ProbeReport = {
      probeVersion: VERSION,
      command,
      target: describeTarget(target),
      passed: true,
      server: {
        name: snapshot.serverInfo?.name ?? 'unknown',
        version: snapshot.serverInfo?.version ?? 'unknown',
        tools: snapshot.tools.length,
        resources: snapshot.resources.length,
        resourceTemplates: snapshot.resourceTemplates.length,
        prompts: snapshot.prompts.length,
      },
    };

    if (command === 'audit') {
      const { passed, lint, tokens } = auditSnapshot(snapshot, options);
      Object.assign(report, { passed, lint, tokens });
    } else if (command === 'tokens') {
      report.tokens = analyzeTokens(snapshot, options);
      const { status } = report.tokens.budget;
      report.passed = status === 'ok' || (status === 'warning' && !options.strict);
    }
    if (contract) {
      report.contracts = await runContracts(client, contract);
      report.passed &&= report.contracts.passed;
    }
    return report;
  } finally {
    await client.close();
  }
}
