#!/usr/bin/env node
import 'dotenv/config';
import { parseArgs } from 'node:util';
import { PipelineEngine } from '../src/orchestrator/engine.js';

export interface ParsedCliArgs {
  repo?: string;
  issueNumber?: number;
  publish: boolean;
  smokeCommand?: string;
  autoApprove: boolean;
  allRounds: boolean;
  help: boolean;
}

export function formatCliHelp(): string {
  return [
    'Spot — Autonomous Proof-First Bug Hunter, Evaluator, CodeFix & PR Pipeline',
    '',
    'Usage:',
    '  spot -r <owner/repo|path> [options]',
    '',
    'Options:',
    '  -r, --repo <target>     GitHub repo (owner/repo, URL) or local directory',
    '  -i, --issue <number>    Target GitHub issue number (Mode 1); omit for Mode 2 hunt',
    '  -p, --publish           Publish Issue + PR to GitHub (default is dry-run)',
    '  -s, --smoke <command>   Custom smoke/regression test command',
    '  -y, --yes               Auto-approve non-CLA human gates',
    '      --all-rounds        Run all 4 audit rounds instead of stopping on first confirmed bug',
    '  -h, --help              Show this help message',
  ].join('\n');
}

export function parseCliArgs(argv: string[]): ParsedCliArgs {
  const { values } = parseArgs({
    args: argv,
    options: {
      repo: { type: 'string', short: 'r' },
      issue: { type: 'string', short: 'i' },
      publish: { type: 'boolean', short: 'p', default: false },
      smoke: { type: 'string', short: 's' },
      yes: { type: 'boolean', short: 'y', default: false },
      'all-rounds': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
    strict: true,
    allowPositionals: true,
  });

  const issueNumber = values.issue ? Number.parseInt(values.issue, 10) : undefined;
  if (values.issue && (issueNumber === undefined || Number.isNaN(issueNumber) || issueNumber <= 0)) {
    throw new Error(`Invalid --issue number: "${values.issue}"`);
  }

  return {
    repo: values.repo,
    issueNumber,
    publish: Boolean(values.publish),
    smokeCommand: values.smoke,
    autoApprove: Boolean(values.yes),
    allRounds: Boolean(values['all-rounds']),
    help: Boolean(values.help),
  };
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const parsed = parseCliArgs(argv);
  if (parsed.help || !parsed.repo) {
    console.log(formatCliHelp());
    return parsed.help ? 0 : 1;
  }

  const engine = new PipelineEngine({
    onLog: (event) => {
      console.log(`[${event.timestamp}] [${event.stage}] ${event.message}`);
    },
  });

  const result = await engine.run({
    repo: parsed.repo,
    issueNumber: parsed.issueNumber,
    publish: parsed.publish,
    dryRun: !parsed.publish,
    autoApprove: parsed.autoApprove,
    stopOnFirstConfirmed: !parsed.allRounds,
    smokeCommand: parsed.smokeCommand,
  });

  console.log(
    JSON.stringify(
      {
        mode: result.mode,
        status: result.status,
        submitted: result.submitted,
        issueNumber: result.issueNumber,
        prNumber: result.prNumber,
        prUrl: result.prUrl,
        reason: result.reason,
      },
      null,
      2,
    ),
  );

  return result.status === 'failed' ? 1 : 0;
}

const isDirectEntry =
  process.argv[1] &&
  import.meta.url === new URL(`file://${process.argv[1]}`).href;

if (isDirectEntry) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
}
