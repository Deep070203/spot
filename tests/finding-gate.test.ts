import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { parseCliArgs, formatCliHelp } from '../bin/pipeline.js';
import { createTaskBlackboard } from '../src/orchestrator/blackboard.js';
import {
  buildMuseExecArgs,
  runCodeFixAgent,
} from '../src/orchestrator/codefix.js';
import {
  awaitFindingApproval,
  awaitHumanGates,
  draftIssueForHuntedBug,
  draftPullRequest,
  formatFindingReview,
} from '../src/orchestrator/drafting.js';
import { PipelineEngine } from '../src/orchestrator/engine.js';
import { submitPullRequest } from '../src/orchestrator/submit.js';
import type { GitHubService } from '../src/utils/github.js';
import { BehavioralMemory } from '../src/utils/memory.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createSampleRepo(): Promise<string> {
  const repoDir = await makeTempDir('spot-gate-repo-');
  await fs.mkdir(path.join(repoDir, 'src'), { recursive: true });
  await fs.mkdir(path.join(repoDir, 'tests'), { recursive: true });

  await fs.writeFile(
    path.join(repoDir, 'package.json'),
    JSON.stringify({
      name: 'gate-demo',
      type: 'module',
      scripts: { test: 'node --test tests/smoke.test.mjs' },
    }),
  );

  await fs.writeFile(
    path.join(repoDir, 'CONTRIBUTING.md'),
    '# Contributing\nAll commits require DCO Signed-off-by and CLA signing.\n',
  );

  await fs.writeFile(
    path.join(repoDir, 'src', 'config.mjs'),
    `export function resolvePort(opts = {}) {
  return opts.port || 3000;
}
`,
  );

  await fs.writeFile(
    path.join(repoDir, 'src', 'index.mjs'),
    `import { resolvePort } from './config.mjs';
export function startServer(opts) {
  return resolvePort(opts);
}
`,
  );

  await fs.writeFile(
    path.join(repoDir, 'tests', 'smoke.test.mjs'),
    `import assert from 'node:assert/strict';
import test from 'node:test';
import { startServer } from '../src/index.mjs';
test('default port', () => assert.equal(startServer({}), 3000));
`,
  );

  await execFileAsync('git', ['init'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.email', 'spot@example.com'], {
    cwd: repoDir,
  });
  await execFileAsync('git', ['config', 'user.name', 'Spot'], { cwd: repoDir });
  await execFileAsync('git', ['add', '.'], { cwd: repoDir });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoDir });

  return repoDir;
}

after(async () => {
  await Promise.all(
    tempDirs.map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe('Phase 7: Drafting, Finding/Final Gates, Two-Phase Submit, Engine & CLI', () => {
  it('parses CLI flags accurately', () => {
    const parsed = parseCliArgs([
      '-r',
      'acme/demo',
      '-i',
      '42',
      '-p',
      '-s',
      'npm test',
      '-y',
    ]);
    assert.equal(parsed.repo, 'acme/demo');
    assert.equal(parsed.issueNumber, 42);
    assert.equal(parsed.publish, true);
    assert.equal(parsed.smokeCommand, 'npm test');
    assert.equal(parsed.autoApprove, true);
    assert.match(formatCliHelp(), /-r, --repo/);
  });

  it('enforces Finding Gate approval/rejection and CLA warning at Final Gate', async () => {
    const bb = createTaskBlackboard({
      owner: 'acme',
      name: 'demo',
      fullName: 'acme/demo',
      url: 'https://github.com/acme/demo',
      defaultBranch: 'main',
      localPath: '/tmp/demo',
    });
    bb.hunter = {
      scanScope: ['src'],
      hypotheses: [
        {
          id: 'hyp-1',
          title: 'Zero port clamped to 3000',
          description: 'opts.port || 3000 coerces 0',
          category: 'ZERO_STATE_CLAMP',
          severity: 'high',
          confidence: 0.9,
          affectedFiles: ['src/config.mjs'],
          targetSymbol: 'resolvePort',
          reproHypothesis: 'Call resolvePort({ port: 0 })',
          evidence: [],
          probeCommand: 'node probe.mjs',
          probeOutput: 'AssertionError: 3000 !== 0',
        },
      ],
      notes: [],
      completedAt: new Date().toISOString(),
    };
    bb.evaluator = {
      selectedHypothesisId: 'hyp-1',
      verdicts: [
        {
          hypothesisId: 'hyp-1',
          accepted: true,
          proofType: 'repro_test',
          confidence: 0.91,
          reproductionSteps: ['Call resolvePort({ port: 0 })'],
          reproCommand: 'node probe.mjs',
          reproOutput: 'AssertionError: 3000 !== 0',
        },
      ],
      completedAt: new Date().toISOString(),
    };
    bb.fix = {
      hypothesisId: 'hyp-1',
      patchId: 'patch-1',
      branchName: 'spot/fix-hyp-1',
      strategy: 'Use nullish coalescing',
      rationale: 'Preserve 0 port',
      diff: 'diff',
      edits: [{ filePath: 'src/config.mjs', summary: 'Use ??', hunkCount: 1 }],
      iteration: 1,
      maxIterations: 3,
      completedAt: new Date().toISOString(),
    };
    bb.verification = {
      passed: true,
      reproTestAdded: true,
      reproFailedBeforeFix: true,
      reproPassedAfterFix: true,
      suitePassed: true,
      typecheckPassed: true,
      checks: [],
      completedAt: new Date().toISOString(),
    };

    const claPolicy = {
      hasContributing: true,
      issueTemplates: [],
      requiresCLA: true,
      requiresDCO: true,
      requiresConventionalCommits: false,
      notes: [],
    };

    const reviewText = formatFindingReview(bb, claPolicy);
    assert.match(reviewText, /CLA/);

    const rejected = await awaitFindingApproval(bb, {
      policy: claPolicy,
      promptFn: async () => 'n',
    });
    assert.equal(rejected.approved, false);

    // Auto-approve without CLA acknowledgement must block when CLA is required
    const claBlocked = await awaitHumanGates(bb, {
      autoApprove: true,
      policy: claPolicy,
    });
    assert.equal(claBlocked.approved, false);

    const claAllowed = await awaitHumanGates(bb, {
      autoApprove: true,
      claAcknowledged: true,
      policy: claPolicy,
    });
    assert.equal(claAllowed.approved, true);
  });

  it('runs PipelineEngine Mode 2 through Finding Gate -> Fix -> Verify -> Draft -> Vault -> Final Gate', async () => {
    const repoDir = await createSampleRepo();
    const memoryDir = await makeTempDir('spot-engine-mem-');
    const memory = new BehavioralMemory({ baseDir: memoryDir });

    const probeCode = `import assert from 'node:assert/strict';
import { resolvePort } from '../src/config.mjs';
assert.equal(resolvePort({ port: 0 }), 0);
`;

    // Run 1: Rejected at Finding Gate -> stops before CodeFix
    const rejectedEngine = new PipelineEngine({
      memory,
      hunterOptions: {
        completionFn: async (_prompt, meta) => {
          if (meta.phase === 'audit_round' && meta.round === 1) {
            return JSON.stringify({
              candidates: [
                {
                  title: 'resolvePort coerces 0 to 3000',
                  description: 'opts.port || 3000 discards port 0.',
                  category: 'ZERO_STATE_CLAMP',
                  severity: 'high',
                  confidence: 0.9,
                  targetFile: 'src/config.mjs',
                  targetSymbol: 'resolvePort',
                  reproHypothesis: 'Call resolvePort({ port: 0 })',
                  evidence: ['src/config.mjs:2'],
                  probeCode,
                },
              ],
            });
          }
          return JSON.stringify({ candidates: [] });
        },
      },
      evaluatorOptions: {
        completionFn: async () =>
          JSON.stringify({
            accepted: true,
            confidence: 0.92,
            proofType: 'repro_test',
            rationale: 'Valid zero-state bug.',
            reproductionSteps: ['Call resolvePort({ port: 0 })'],
          }),
      },
      gateOptions: {
        gateHandler: async (gate) => ({
          approved: gate !== 'finding',
          reason: 'Rejected in finding gate test',
        }),
      },
    });

    const rejectedRun = await rejectedEngine.run({
      repo: repoDir,
      dryRun: true,
    });
    assert.equal(rejectedRun.status, 'rejected');
    assert.equal(rejectedRun.blackboard.fix, undefined);

    // Run 2: Approved at both gates -> fixes, verifies, drafts, saves to vault
    const loggedStages: string[] = [];
    const engine = new PipelineEngine({
      onLog: (ev) => {
        loggedStages.push(ev.stage);
      },
      memory: new BehavioralMemory({ baseDir: await makeTempDir('spot-engine-mem2-') }),
      hunterOptions: {
        completionFn: async (_prompt, meta) => {
          if (meta.phase === 'audit_round' && meta.round === 1) {
            return JSON.stringify({
              candidates: [
                {
                  title: 'resolvePort coerces 0 to 3000',
                  description: 'opts.port || 3000 discards port 0.',
                  category: 'ZERO_STATE_CLAMP',
                  severity: 'high',
                  confidence: 0.9,
                  targetFile: 'src/config.mjs',
                  targetSymbol: 'resolvePort',
                  reproHypothesis: 'Call resolvePort({ port: 0 })',
                  evidence: ['src/config.mjs:2'],
                  probeCode,
                },
              ],
            });
          }
          return JSON.stringify({ candidates: [] });
        },
      },
      evaluatorOptions: {
        completionFn: async () =>
          JSON.stringify({
            accepted: true,
            confidence: 0.92,
            proofType: 'repro_test',
            rationale: 'Valid zero-state bug.',
            reproductionSteps: ['Call resolvePort({ port: 0 })'],
          }),
      },
      localizationOptions: {
        completionFn: async () =>
          JSON.stringify({
            rootCause: 'opts.port || 3000 coerces 0 to 3000',
            primaryFile: 'src/config.mjs',
            symbols: ['resolvePort'],
            locations: [
              {
                file: 'src/config.mjs',
                startLine: 1,
                endLine: 3,
                symbol: 'resolvePort',
                role: 'root_cause',
              },
            ],
            callChain: ['src/index.mjs:3', 'src/config.mjs#resolvePort'],
            relatedTests: ['tests/smoke.test.mjs'],
          }),
      },
      draftingOptions: {
        completionFn: async (prompt) =>
          prompt.includes('Draft a GitHub issue')
            ? JSON.stringify({
                title: '[Bug]: resolvePort coerces 0 to 3000',
                body: '## Summary\n`opts.port || 3000` discards ephemeral port 0.',
                labels: ['bug'],
              })
            : JSON.stringify({
                title: 'fix: preserve port 0 in resolvePort',
                body: '## Summary\nUse nullish coalescing so port 0 is preserved.',
                commitMessage: 'fix: preserve port 0 in resolvePort',
              }),
      },
      codefixOptions: {
        toolLoopRunner: async (ctx) => {
          await ctx.executeTool('edit_file', {
            path: 'src/config.mjs',
            target: 'return opts.port || 3000;',
            replacement: 'return opts.port ?? 3000;',
          });
          await ctx.executeTool('finish_fix', {
            strategy: 'Replace || with ?? in resolvePort',
            rationale: 'Preserves 0 while defaulting null/undefined.',
            summary: 'Fixed port 0 clamping',
          });
          return {
            strategy: 'Replace || with ?? in resolvePort',
            rationale: 'Preserves 0 while defaulting null/undefined.',
          };
        },
      },
      gateOptions: {
        gateHandler: async () => ({
          approved: true,
          claAcknowledged: true,
        }),
      },
    });

    const okRun = await engine.run({
      repo: repoDir,
      dryRun: true,
    });
    assert.equal(okRun.status, 'completed');
    for (const stage of ['ingesting', 'memory_recall', 'hunting', 'evaluating', 'localizing', 'fixing', 'verifying', 'drafting_pr', 'completed']) {
      assert.ok(loggedStages.includes(stage), `Expected stage "${stage}" in logs, got: ${loggedStages.join(', ')}`);
    }
    assert.equal(okRun.blackboard.verification?.passed, true);
    assert.equal(okRun.blackboard.verification?.reproPassedAfterFix, true);
    assert.equal(okRun.blackboard.verification?.suitePassed, true);
    assert.ok(okRun.blackboard.issueDraft?.title);
    assert.ok(okRun.blackboard.draft?.title);
    assert.equal(okRun.blackboard.draft?.readyToSubmit, true);

    const proposals = await engine.memory.listProposals();
    assert.equal(proposals.length, 1);
    assert.equal(proposals[0]?.status, 'verified');

    // Also test two-phase Issue + PR draft injection via submitPullRequest dry-run
    const issueDrafted = await draftIssueForHuntedBug(okRun.blackboard);
    const prDrafted = await draftPullRequest(issueDrafted.blackboard);
    const mockGh = {
      isAuthenticated: true,
      withAuthFallback: async (fn: (client: unknown) => Promise<unknown>) =>
        fn({
          rest: {
            issues: {
              create: async () => ({
                data: {
                  number: 99,
                  html_url: 'https://github.com/acme/demo/issues/99',
                },
              }),
            },
          },
        }),
    } as unknown as GitHubService;

    const drySubmit = await submitPullRequest(prDrafted.blackboard, {
      github: mockGh,
      dryRun: true,
      policy: {
        hasContributing: true,
        issueTemplates: [],
        requiresCLA: false,
        requiresDCO: true,
        requiresConventionalCommits: false,
        notes: [],
      },
    });
    assert.equal(drySubmit.dryRun, true);
    assert.equal(drySubmit.signedOff, true);
  });

  it('builds Meta Muse Code CLI args for muse-ember-1.0 and supports useMuse/museRunner in CodeFixAgent', async () => {
    const args = buildMuseExecArgs('muse-ember-1.0', '/tmp/prompt.txt', {
      reasoningEffort: 'high',
      maxSteps: 20,
    });
    assert.deepEqual(args, [
      'exec',
      '--model',
      'muse-ember-1.0',
      '--trust-workspace',
      '--disable-approval',
      '--prompt-file',
      '/tmp/prompt.txt',
      '--reasoning-effort',
      'high',
      '--max-model-steps',
      '20',
    ]);

    const repoDir = await createSampleRepo();
    const bb = createTaskBlackboard({
      owner: 'acme',
      name: 'gate-demo',
      fullName: 'acme/gate-demo',
      url: 'https://github.com/acme/gate-demo',
      defaultBranch: 'main',
      localPath: repoDir,
    });
    bb.hunter = {
      scanScope: ['src'],
      hypotheses: [
        {
          id: 'hyp-muse',
          title: 'resolvePort coerces 0',
          description: 'opts.port || 3000 coerces 0',
          category: 'ZERO_STATE_CLAMP',
          severity: 'high',
          confidence: 0.9,
          affectedFiles: ['src/config.mjs'],
          targetSymbol: 'resolvePort',
          reproHypothesis: 'Call resolvePort({ port: 0 })',
          evidence: [],
        },
      ],
      notes: [],
      completedAt: new Date().toISOString(),
    };

    let sawMuseModel = false;
    const fixRes = await runCodeFixAgent(bb, {
      useMuse: true,
      museRunner: async (_prompt, ctx) => {
        sawMuseModel = ctx.blackboard.model.model === 'muse-ember-1.0';
        await ctx.executeTool('edit_file', {
          path: 'src/config.mjs',
          target: 'return opts.port || 3000;',
          replacement: 'return opts.port ?? 3000;',
        });
        return {
          strategy: 'Muse Code CLI (muse-ember-1.0) fix',
          rationale: 'Preserved port 0 using ??',
        };
      },
    });

    assert.equal(sawMuseModel, true);
    assert.match(fixRes.fix.strategy, /Muse Code CLI/);
    assert.match(fixRes.fix.diff, /\?\? 3000/);
  });
});
