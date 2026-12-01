import { exec, execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import OpenAI from 'openai';
import { z } from 'zod';
import {
  DEFAULT_META_BASE_URL,
  DEFAULT_META_MODEL,
  setBlackboardSection,
  type BugHypothesis,
  type GroundedFile,
  type GroundingContext,
  type HunterContext,
  type TaskBlackboard,
} from './blackboard.js';
import type { StateManager } from './state.js';
import {
  mineFilePatterns,
  type FileMiningResult,
} from '../utils/ast-miner.js';
import { normalizeCommandWithVenv, resolveRepoEnv } from '../utils/env.js';
import {
  scopeContainingExtensions,
  selectHuntScope,
} from '../utils/hunt-scope.js';
import {
  DEFAULT_GLOBAL_RULES,
  type BehavioralMemory,
} from '../utils/memory.js';
import {
  assessProbeFailure,
  assessReachability,
  auditNote,
  buildProbeCommand,
  commandTimeoutMs,
  detectProject,
  extractGoProbeTestName,
  extractSymbolIdentifier,
  findGoModuleRoot,
  formatFileAuditHeader,
  huntExtensions,
  prepareToolchainWorkspace,
  probeInstructions,
  resolveProbeFile,
  type DetectedProject,
  type ProbeFailureAssessment,
  type SourceHeuristics,
} from '../utils/toolchain.js';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

export const BUG_ARCHETYPES = [
  // Round 1: State, Boundaries & Coercion
  'ZERO_STATE_CLAMP',
  'NULL_UNDEFINED_DEREF',
  'NUMERIC_PRECISION_OVERFLOW',
  'IMMUTABLE_DEFAULT_SHARING',
  // Round 2: Data Flow, Bucketing & Serialization
  'DEFAULT_BUCKET_PARTITION',
  'PARSER_ENCODING_ROUNDTRIP',
  'HOT_LOOP_COMPLEXITY',
  // Round 3: Concurrency, Async & Resource Liveness
  'CONCURRENCY_LIVENESS',
  'TOCTOU_RACE_CONDITION',
  'RESOURCE_HANDLE_LEAK',
  // Round 4: I/O Boundaries, Security & Error Contracts
  'FRAMEWORK_IO_ABSTRACTION',
  'SILENT_ERROR_SWALLOWING',
  'API_CONTRACT_MISMATCH',
] as const;

export type BugArchetype = (typeof BUG_ARCHETYPES)[number];

export interface AuditRoundSpec {
  round: number;
  name: string;
  archetypes: readonly BugArchetype[];
}

export const AUDIT_ROUNDS: readonly AuditRoundSpec[] = [
  {
    round: 1,
    name: 'State, Boundaries & Coercion',
    archetypes: [
      'ZERO_STATE_CLAMP',
      'NULL_UNDEFINED_DEREF',
      'NUMERIC_PRECISION_OVERFLOW',
      'IMMUTABLE_DEFAULT_SHARING',
    ],
  },
  {
    round: 2,
    name: 'Data Flow, Bucketing & Serialization',
    archetypes: [
      'DEFAULT_BUCKET_PARTITION',
      'PARSER_ENCODING_ROUNDTRIP',
      'HOT_LOOP_COMPLEXITY',
    ],
  },
  {
    round: 3,
    name: 'Concurrency, Async & Resource Liveness',
    archetypes: [
      'CONCURRENCY_LIVENESS',
      'TOCTOU_RACE_CONDITION',
      'RESOURCE_HANDLE_LEAK',
    ],
  },
  {
    round: 4,
    name: 'I/O Boundaries, Security & Error Contracts',
    archetypes: [
      'FRAMEWORK_IO_ABSTRACTION',
      'SILENT_ERROR_SWALLOWING',
      'API_CONTRACT_MISMATCH',
    ],
  },
];

const HIGH_SIGNAL_KEYWORDS = [
  'TODO',
  'FIXME',
  'HACK',
  'XXX',
  'race',
  'clamp',
  'fallback',
  'default',
  'timeout',
  'lock',
  'mutex',
  'parse',
  'bucket',
  'partition',
  'exec',
  'shell',
  'async',
  'await',
  'retry',
];

const RawCandidateSchema = z.object({
  title: z.string().min(1),
  description: z.string().min(1),
  category: z.string().min(1),
  severity: z.enum(['critical', 'high', 'medium', 'low']).default('medium'),
  confidence: z.number().min(0).max(1).default(0.75),
  targetFile: z.string().min(1),
  targetSymbol: z.string().optional(),
  reproHypothesis: z.string().min(1),
  evidence: z.array(z.string()).default([]),
  probeCode: z.string().min(1),
});

const RoundResponseSchema = z.object({
  candidates: z.array(RawCandidateSchema).default([]),
});

const ProbeRetryResponseSchema = z.object({
  probeCode: z.string().min(1),
  notes: z.string().optional(),
});

export interface RankedHuntCandidate {
  filePath: string;
  churnScore: number;
  astScore: number;
  keywordScore: number;
  totalScore: number;
  mining: FileMiningResult;
}

export type HunterCompletionFn = (
  prompt: string,
  meta: {
    phase: 'audit_round' | 'probe_retry';
    round?: number;
    archetypes?: readonly BugArchetype[];
    attempt?: number;
  },
) => Promise<string>;

export interface BugHunterAgentOptions {
  memory?: BehavioralMemory;
  stateManager?: StateManager;
  issueId?: string;
  completionFn?: HunterCompletionFn;
  apiKey?: string;
  maxFiles?: number;
  maxCandidatesPerRound?: number;
  stopOnFirstConfirmed?: boolean;
  maxConfirmedHypotheses?: number;
  runBaseline?: boolean;
  keepVerifiedProbes?: boolean;
  onLog?: (message: string, level?: 'info' | 'warn' | 'error' | 'success') => void;
}

export interface BugHunterRunResult {
  blackboard: TaskBlackboard;
  grounding: GroundingContext;
  hunter: HunterContext;
  rankedFiles: RankedHuntCandidate[];
  roundsExecuted: number;
  probeRetriesUsed: number;
}

function extractJsonObject(raw: string): string {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) {
    return fenced[1].trim();
  }
  const first = raw.indexOf('{');
  const last = raw.lastIndexOf('}');
  if (first !== -1 && last > first) {
    return raw.slice(first, last + 1);
  }
  return raw.trim();
}

const HIGH_SIGNAL_FILENAME_KEYWORDS = [
  'util',
  'helper',
  'color',
  'split',
  'format',
  'config',
  'parse',
  'clean',
  'type',
  'rule',
  'model',
  'match',
  'transform',
  'sanitize',
  'eval',
  'score',
  'promot',
  'candidate',
  'clip',
  'term',
  'key',
  'path',
  'validat',
  'redact',
  'calc',
  'bound',
  'limit',
];

const ARCHETYPE_ORACLE_GUIDE = `
### Bug Archetypes & Probe Oracles:
1. IEEE-754 & Numeric Boundary Inversion: NaN/Inf bypasses (< threshold evaluates to false). Probe only if a non-test caller or parser can produce non-finite floats.
2. Sanitization & Contract Inversion: Path cleaners allowing ../ or absolute overrides. Probe must call the downstream path.Join / os.path.join caller and assert prefix containment.
3. Extremal Slice Bounds: [:max-1] or .slice(0, max-1) when max <= 0 or rune/byte mismatch. Only valid if a non-test caller can pass non-positive width/length.
4. Type & Nil/None Panics: NoneType attribute errors, nil map writes, Option::unwrap() on None, undefined dereference.
5. Boolean / Fallback Inversion: \`val || default\` or \`if not val:\` overriding valid 0, false, or "".
6. In-Place State Mutation: Mutating caller-supplied slices, dicts, or options objects.
7. Empty Collection / Missing Key Indexing: Accessing [0] or dict[key] without emptiness/existence guard.
8. Unchecked Errors & Swallowed Nil Returns: Returning (nil, nil) or uninitialized state leading to caller crash.
9. Zero-State Clamp: \`len - 1\` when collection length N == 0 underflows to -1. Oracle: initialize empty state, invoke action, assert index >= 0.
10. Default Bucket Partitioning: Unassigned keys falling into "" / None bucket and leaking across sessions/tenants. Oracle: Metamorphic Isolation Oracle with 2 distinct empty-key records.
11. Hot-Loop Algorithmic Complexity: Sorting, regex compiling, or JSON parsing inside streaming loops. Oracle: Timing Scaling Oracle (N1=50 vs N2=2500).
12. Framework I/O Abstraction Bypass: Writing to global stdout/print/console.log instead of cmd.OutOrStdout()/click.echo(). Oracle: Stream Redirection Oracle.
13. Concurrency Liveness & Deadlocks: Unbounded channel receive or queue.get() without timeout/context. Oracle: Watchdog Timeout Oracle.`.trim();

function computeKeywordScore(content: string, relPath = ''): number {
  let score = 0;
  const lowerPath = relPath.toLowerCase();
  if (HIGH_SIGNAL_FILENAME_KEYWORDS.some((k) => lowerPath.includes(k))) {
    score += 2;
  }
  for (const kw of HIGH_SIGNAL_KEYWORDS) {
    const re = new RegExp(`\\b${kw}\\b`, 'gi');
    const matches = content.match(re);
    if (matches) {
      score += Math.min(matches.length, 3);
    }
  }
  return score;
}

function extractSymbolsSnippet(content: string): string[] {
  const symbols = new Set<string>();
  const patterns = [
    /(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g,
    /(?:export\s+)?class\s+([A-Za-z_$][\w$]*)/g,
    /(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=/g,
    /def\s+([A-Za-z_]\w*)\s*\(/g,
    /func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(/g,
    /(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/g,
  ];
  for (const re of patterns) {
    for (const m of content.matchAll(re)) {
      if (m[1]) symbols.add(m[1]);
    }
  }
  return [...symbols].slice(0, 20);
}

async function runShellCommand(
  command: string,
  cwd: string,
  env: Record<string, string>,
  timeoutMs: number,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execAsync(command, {
      cwd,
      env,
      timeout: timeoutMs,
      maxBuffer: 10 * 1024 * 1024,
    });
    return { exitCode: 0, stdout, stderr };
  } catch (error) {
    const err = error as {
      code?: number | string;
      stdout?: string;
      stderr?: string;
      message?: string;
    };
    const exitCode = typeof err.code === 'number' ? err.code : 1;
    return {
      exitCode,
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? err.message ?? '',
    };
  }
}

async function collectGitFileChurn(repoDir: string): Promise<{
  churnCounts: Map<string, number>;
  recentCommits: { hash: string; message: string; diffStat: string }[];
  recentChurnedFiles: Set<string>;
}> {
  const churnCounts = new Map<string, number>();
  const recentCommits: { hash: string; message: string; diffStat: string }[] = [];
  const recentChurnedFiles = new Set<string>();

  try {
    const { stdout: logRecent } = await execFileAsync(
      'git',
      ['log', '-n', '10', '--pretty=format:%H|%s', '--no-merges'],
      { cwd: repoDir, maxBuffer: 5 * 1024 * 1024 },
    );

    for (const line of logRecent.split(/\r?\n/)) {
      const sep = line.indexOf('|');
      if (sep <= 0) continue;
      const hash = line.slice(0, sep).trim();
      const message = line.slice(sep + 1).trim();
      if (!hash || !message) continue;

      let diffStat = '';
      try {
        const { stdout: statOut } = await execFileAsync(
          'git',
          ['show', hash, '--stat', '--oneline'],
          { cwd: repoDir, maxBuffer: 2 * 1024 * 1024 },
        );
        diffStat = statOut;
        for (const fl of statOut.split(/\r?\n/).slice(1)) {
          const m = fl.trim().match(/^([^\s|]+)\s*\|/);
          if (m?.[1]) {
            const filename = m[1].trim().replace(/\\/g, '/');
            if (
              !filename.startsWith('.') &&
              !filename.includes('test') &&
              !filename.startsWith('docs/')
            ) {
              recentChurnedFiles.add(filename);
            }
          }
        }
      } catch {
        // Ignore show errors on shallow commits.
      }

      recentCommits.push({
        hash,
        message,
        diffStat: diffStat.slice(0, 500),
      });
    }
  } catch {
    // Repo may have no commit history yet.
  }

  try {
    const { stdout } = await execFileAsync(
      'git',
      ['log', '--name-only', '--format=', '-n', '100'],
      { cwd: repoDir, maxBuffer: 10 * 1024 * 1024 },
    );
    for (const line of stdout.split(/\r?\n/)) {
      const clean = line.trim().replace(/\\/g, '/');
      if (clean) {
        churnCounts.set(clean, (churnCounts.get(clean) ?? 0) + 1);
      }
    }
  } catch {
    // Repo may have no commit history yet.
  }

  return { churnCounts, recentCommits, recentChurnedFiles };
}

export class BugHunterAgent {
  private readonly memory?: BehavioralMemory;
  private readonly stateManager?: StateManager;
  private readonly issueId?: string;
  private readonly completionFn?: HunterCompletionFn;
  private readonly apiKey?: string;
  private readonly maxFiles: number;
  private readonly maxCandidatesPerRound: number;
  private readonly stopOnFirstConfirmed: boolean;
  private readonly maxConfirmedHypotheses: number;
  private readonly runBaseline: boolean;
  private readonly keepVerifiedProbes: boolean;
  private readonly onLog?: BugHunterAgentOptions['onLog'];

  constructor(options: BugHunterAgentOptions = {}) {
    this.memory = options.memory;
    this.stateManager = options.stateManager;
    this.issueId = options.issueId;
    this.completionFn = options.completionFn;
    this.apiKey = options.apiKey;
    this.maxFiles = options.maxFiles ?? 80;
    this.maxCandidatesPerRound = options.maxCandidatesPerRound ?? 3;
    this.stopOnFirstConfirmed = options.stopOnFirstConfirmed ?? true;
    this.maxConfirmedHypotheses =
      options.maxConfirmedHypotheses ?? (this.stopOnFirstConfirmed ? 1 : Number.POSITIVE_INFINITY);
    this.runBaseline = options.runBaseline ?? true;
    this.keepVerifiedProbes = options.keepVerifiedProbes ?? true;
    this.onLog = options.onLog;
  }

  private log(message: string, level: 'info' | 'warn' | 'error' | 'success' = 'info'): void {
    this.onLog?.(message, level);
  }

  private async callLlm(
    blackboard: TaskBlackboard,
    prompt: string,
    meta: Parameters<HunterCompletionFn>[1],
  ): Promise<string> {
    if (this.completionFn) {
      return this.completionFn(prompt, meta);
    }

    const apiKey =
      this.apiKey ??
      process.env[blackboard.model.apiKeyEnv] ??
      process.env.META_API_KEY ??
      process.env.MODEL_API_KEY;
    if (!apiKey || apiKey.trim().length === 0) {
      throw new Error(
        `Missing Meta API key (${blackboard.model.apiKeyEnv}) for BugHunterAgent`,
      );
    }

    const client = new OpenAI({
      baseURL: blackboard.model.baseURL || DEFAULT_META_BASE_URL,
      apiKey,
      timeout: 60_000,
      maxRetries: 1,
    });

    const start = Date.now();
    const response = await client.chat.completions.create({
      model: blackboard.model.model || DEFAULT_META_MODEL,
      temperature: blackboard.model.temperature ?? 0.2,
      messages: [
        {
          role: 'system',
          content:
            'You are Spot BugHunter, a proof-first autonomous bug discovery agent. Return strict JSON only.',
        },
        { role: 'user', content: prompt },
      ],
    });

    if (this.stateManager && this.issueId && this.stateManager.has(this.issueId)) {
      this.stateManager.recordMetrics(this.issueId, {
        llmCalls: 1,
        inputTokens: response.usage?.prompt_tokens ?? 0,
        outputTokens: response.usage?.completion_tokens ?? 0,
        durationMs: Date.now() - start,
      });
    }

    return response.choices[0]?.message?.content ?? '{"candidates":[]}';
  }

  private async runBaselineChecks(
    repoDir: string,
    project: DetectedProject,
    env: Record<string, string>,
    totalTrackedFiles = 0,
  ): Promise<GroundingContext['baseline']> {
    if (!this.runBaseline) {
      return {
        buildCommand: project.typecheckCommand ?? project.buildCommand,
        testCommand: project.testCommand,
      };
    }

    const largeRepo = totalTrackedFiles > 50;
    const resolvedEnv = await resolveRepoEnv(repoDir);

    let goSmokeCmd = 'go list -m';
    if (largeRepo && project.primaryLanguage === 'go' && !project.manifests.includes('go.mod')) {
      try {
        const { stdout } = await execFileAsync('git', ['ls-files', '--', '*go.mod', 'go.mod'], {
          cwd: repoDir,
          maxBuffer: 1024 * 1024,
        });
        const firstGoMod = stdout
          .split(/\r?\n/)
          .map((s) => s.trim())
          .find(Boolean);
        if (firstGoMod) {
          const goModInfo = await findGoModuleRoot(repoDir, firstGoMod);
          if (goModInfo && goModInfo.modDir !== '.') {
            goSmokeCmd = `go list -C "${goModInfo.modDir}" -m`;
          }
        }
      } catch {
        // Keep default go list -m fallback.
      }
    }

    let pythonSmokeCmd = 'python3 -P -c "import sys; print(sys.version_info[0])"';
    let pythonSmokePkg: string | null = null;
    if (largeRepo && project.primaryLanguage === 'python') {
      for (const rootDir of resolvedEnv.pythonRoots) {
        try {
          const entries = await fs.readdir(rootDir, { withFileTypes: true });
          const pkg = entries.find(
            (e) =>
              e.isDirectory() &&
              !e.name.startsWith('.') &&
              !e.name.startsWith('_') &&
              e.name !== 'tests' &&
              e.name !== 'test',
          );
          if (pkg) {
            const initExists = await fs
              .access(path.join(rootDir, pkg.name, '__init__.py'))
              .then(() => true)
              .catch(() => false);
            if (initExists) {
              pythonSmokePkg = pkg.name;
              pythonSmokeCmd = `python3 -P -c "import ${pkg.name}"`;
              break;
            }
          }
        } catch {
          // Continue to next root.
        }
      }
    }

    const smokeByLanguage: Partial<Record<DetectedProject['primaryLanguage'], string>> = {
      typescript: 'node -e "process.stdout.write(\'ok\')"',
      javascript: 'node -e "process.stdout.write(\'ok\')"',
      go: goSmokeCmd,
      rust: 'cargo metadata --no-deps --format-version 1',
      python: pythonSmokeCmd,
    };

    const buildCmd = largeRepo
      ? smokeByLanguage[project.primaryLanguage]
      : (project.typecheckCommand ?? project.buildCommand);
    let buildPassed: boolean | undefined;
    const outputParts: string[] = [];

    if (buildCmd) {
      const normalizedBuild = normalizeCommandWithVenv(buildCmd, resolvedEnv);
      const res = await runShellCommand(
        normalizedBuild,
        repoDir,
        resolvedEnv.env,
        commandTimeoutMs('build', project.primaryLanguage),
      );
      buildPassed = res.exitCode === 0;
      outputParts.push(`[build] exit=${res.exitCode}\n${res.stdout}\n${res.stderr}`.trim());
      if (!buildPassed && pythonSmokePkg && /ModuleNotFoundError|No module named/.test(res.stderr)) {
        this.log(
          `Python baseline import check failed (import ${pythonSmokePkg}): ${res.stderr.trim().split(/\r?\n/).slice(-1)[0] ?? res.stderr}. If this repo uses uv, run \`uv sync\` to sync .venv.`,
          'warn',
        );
      }
    }

    let testsPassed: boolean | undefined;
    if (project.testCommand && !largeRepo) {
      const normalizedTest = normalizeCommandWithVenv(project.testCommand, resolvedEnv);
      const res = await runShellCommand(
        normalizedTest,
        repoDir,
        resolvedEnv.env,
        commandTimeoutMs('test', project.primaryLanguage),
      );
      testsPassed = res.exitCode === 0;
      outputParts.push(`[test] exit=${res.exitCode}\n${res.stdout}\n${res.stderr}`.trim());
    } else if (largeRepo) {
      testsPassed = buildPassed;
      outputParts.push('[test] Skipped full suite on large repository; used fast toolchain smoke check.');
    }

    if (this.memory) {
      await this.memory.saveEnvironment(
        path.basename(repoDir),
        {
          language: project.primaryLanguage,
          packageManager: project.packageManager,
          buildCommand: buildCmd,
          testCommand: project.testCommand,
          notes: outputParts.slice(0, 2),
        },
      ).catch(() => undefined);
    }

    return {
      buildCommand: buildCmd,
      buildPassed,
      testCommand: project.testCommand,
      testsPassed,
      outputSnippet: outputParts.join('\n\n').slice(0, 2000) || undefined,
    };
  }

  private async executeProbeWithOneRetry(params: {
    blackboard: TaskBlackboard;
    repoDir: string;
    project: DetectedProject;
    heuristics: SourceHeuristics;
    env: Record<string, string>;
    candidate: z.infer<typeof RawCandidateSchema>;
    round: number;
    archetypes: readonly BugArchetype[];
  }): Promise<{
    valid: boolean;
    probeFilePath: string;
    probeCommand: string;
    probeCode: string;
    probeOutput: string;
    assessment: ProbeFailureAssessment;
    retried: boolean;
  }> {
    const {
      blackboard,
      repoDir,
      project,
      heuristics,
      env,
      candidate,
      round,
      archetypes,
    } = params;

    const probeName = `spot_r${round}_${candidate.targetSymbol ?? path.basename(candidate.targetFile, path.extname(candidate.targetFile))}_${randomUUID().slice(0, 6)}`;
    const probeFilePath = await resolveProbeFile(repoDir, project, {
      probeName,
      targetFile: candidate.targetFile,
    });

    let currentProbeCode = candidate.probeCode;
    let retried = false;
    let lastProbeCommand = '';

    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const probeSpec = await buildProbeCommand(repoDir, project, probeFilePath, {
        testName:
          project.primaryLanguage === 'go'
            ? extractGoProbeTestName(currentProbeCode)
            : undefined,
      });
      lastProbeCommand = probeSpec.command;

      this.log(`Writing probe to ${path.relative(repoDir, probeFilePath)} (attempt ${attempt}/2)...`);
      await fs.mkdir(path.dirname(probeFilePath), { recursive: true });
      await fs.writeFile(probeFilePath, currentProbeCode, 'utf8');

      this.log(`Executing probe: ${probeSpec.command}`);
      const execRes = await runShellCommand(
        probeSpec.command,
        probeSpec.cwd,
        env,
        probeSpec.timeoutMs,
      );
      const combinedOutput = `${execRes.stdout}\n${execRes.stderr}`.trim();
      const assessment = assessProbeFailure({
        language: probeSpec.language,
        exitCode: execRes.exitCode,
        stdout: execRes.stdout,
        stderr: execRes.stderr,
        probeFilePath,
        probeContent: currentProbeCode,
        targetFile: candidate.targetFile,
        targetSymbol: candidate.targetSymbol,
      });

      if (assessment.valid) {
        if (!this.keepVerifiedProbes) {
          await fs.rm(probeFilePath, { force: true });
        }
        return {
          valid: true,
          probeFilePath,
          probeCommand: probeSpec.command,
          probeCode: currentProbeCode,
          probeOutput: combinedOutput,
          assessment,
          retried,
        };
      }

      const retryable =
        attempt === 1 &&
        !assessment.environmental &&
        (assessment.category === 'probe_syntax_or_compile_error' ||
          assessment.category === 'passed_unexpectedly' ||
          assessment.category === 'mock_standin' ||
          assessment.category === 'insufficient_evidence');

      if (!retryable) {
        await fs.rm(probeFilePath, { force: true });
        return {
          valid: false,
          probeFilePath,
          probeCommand: probeSpec.command,
          probeCode: currentProbeCode,
          probeOutput: combinedOutput,
          assessment,
          retried,
        };
      }

      retried = true;
      this.log(
        `Attempt 1 probe failed validation (${assessment.category}: ${assessment.reason}); requesting probe rewrite...`,
      );
      const retryPrompt = [
        `Your reproduction probe for "${candidate.title}" (${candidate.targetFile}) failed validation.`,
        `Failure Category: ${assessment.category}`,
        `Reason: ${assessment.reason}`,
        `Command: ${probeSpec.command}`,
        `Exit Code: ${execRes.exitCode}`,
        `Output:\n${combinedOutput.slice(0, 2000)}`,
        '',
        probeInstructions(project, candidate.targetFile, heuristics),
        '',
        `Previous Probe Code:\n${currentProbeCode}`,
        '',
        'Fix the probe so it directly imports real repository code and fails (exits non-zero) ONLY when the bug triggers.',
        'Return strict JSON: {"probeCode":"...","notes":"..."}',
      ].join('\n');

      try {
        const retryRaw = await this.callLlm(blackboard, retryPrompt, {
          phase: 'probe_retry',
          round,
          archetypes,
          attempt: 2,
        });
        const parsedRetry = ProbeRetryResponseSchema.parse(
          JSON.parse(extractJsonObject(retryRaw)),
        );
        currentProbeCode = parsedRetry.probeCode;
      } catch {
        await fs.rm(probeFilePath, { force: true });
        return {
          valid: false,
          probeFilePath,
          probeCommand: probeSpec.command,
          probeCode: currentProbeCode,
          probeOutput: combinedOutput,
          assessment,
          retried,
        };
      }
    }

    await fs.rm(probeFilePath, { force: true });
    return {
      valid: false,
      probeFilePath,
      probeCommand: lastProbeCommand,
      probeCode: currentProbeCode,
      probeOutput: '',
      assessment: {
        valid: false,
        category: 'insufficient_evidence',
        reason: 'Probe failed after retry.',
        environmental: false,
        mockStandin: false,
      },
      retried,
    };
  }

  async run(blackboard: TaskBlackboard): Promise<BugHunterRunResult> {
    const repoDir = path.resolve(blackboard.repo.worktreePath ?? blackboard.repo.localPath);

    if (this.stateManager && this.issueId && this.stateManager.has(this.issueId)) {
      this.stateManager.transition(this.issueId, 'grounding', {
        reason: 'Running baseline check, git churn grounding, and AST ranking',
      });
    }

    this.log(`Starting autonomous bug hunt in ${blackboard.repo.fullName} (${repoDir})...`);

    const [project, workspace, repoMemory, probeHistory] = await Promise.all([
      detectProject(repoDir),
      prepareToolchainWorkspace(repoDir),
      this.memory ? this.memory.loadRepoMemory(blackboard.repo.fullName) : Promise.resolve(null),
      this.memory ? this.memory.loadProbesHistory(blackboard.repo.fullName) : Promise.resolve([]),
    ]);
    this.log(`Project language: ${project.primaryLanguage} (runner=${project.testRunner})`);

    const [initialScope, gitChurn] = await Promise.all([
      selectHuntScope(repoDir, {
        extensions: huntExtensions(project),
        maxFiles: this.maxFiles,
      }),
      collectGitFileChurn(repoDir),
    ]);
    const { churnCounts: churnMap, recentCommits, recentChurnedFiles } = gitChurn;
    if (recentCommits.length > 0) {
      this.log(`Fetched ${recentCommits.length} recent non-merge commits (${recentChurnedFiles.size} recently churned files).`);
    }

    let scope = initialScope;
    if (scope.selectedFiles.length === 0) {
      const fallbackScope = await selectHuntScope(repoDir, { maxFiles: this.maxFiles });
      const matchingScopes = scopeContainingExtensions(
        fallbackScope.selectedFiles,
        huntExtensions(project),
      );
      if (matchingScopes.length > 0) {
        scope = { ...fallbackScope, scopeDirs: matchingScopes };
      }
    }

    const baseline = await this.runBaselineChecks(
      repoDir,
      project,
      workspace.env.env,
      scope.totalTrackedFiles,
    );
    this.log(
      `Baseline check complete: build=${String(baseline.buildPassed ?? 'n/a')}, tests=${String(baseline.testsPassed ?? 'n/a')}`,
      baseline.buildPassed === false ? 'warn' : 'info',
    );

    const rankedFiles: RankedHuntCandidate[] = [];
    const groundedFiles: GroundedFile[] = [];
    const fileSnippets = new Map<string, string>();

    for (const relFile of scope.selectedFiles) {
      const absFile = path.join(repoDir, relFile);
      let content = '';
      try {
        content = await fs.readFile(absFile, 'utf8');
      } catch {
        continue;
      }
      fileSnippets.set(relFile, content);

      const mining = await mineFilePatterns(absFile, content);
      const recentBoost = recentChurnedFiles.has(relFile) ? 10 : 0;
      const churnScore = (churnMap.get(relFile) ?? 0) + recentBoost;
      const keywordScore = computeKeywordScore(content, relFile);
      const totalScore = mining.score * 3 + churnScore * 2 + keywordScore;

      rankedFiles.push({
        filePath: relFile,
        churnScore,
        astScore: mining.score,
        keywordScore,
        totalScore,
        mining,
      });

      groundedFiles.push({
        path: relFile,
        role: 'hunt_candidate',
        symbols: extractSymbolsSnippet(content),
      });
    }

    rankedFiles.sort(
      (a, b) =>
        b.totalScore - a.totalScore ||
        b.astScore - a.astScore ||
        a.filePath.localeCompare(b.filePath),
    );

    const grounding: GroundingContext = {
      architectureSummary: `Detected ${project.primaryLanguage} (${project.packageManager}, runner=${project.testRunner}) across ${scope.scopeDirs.join(', ') || '.'}`,
      entrypoints: scope.selectedFiles.filter((f) =>
        /(?:index|main|app|server|cli)\.[^.]+$/.test(path.basename(f)),
      ),
      testFiles: [],
      relevantFiles: groundedFiles,
      dependencies: {},
      baseline,
      completedAt: new Date().toISOString(),
    };

    let nextBlackboard = setBlackboardSection(blackboard, 'grounding', grounding);

    if (this.stateManager && this.issueId && this.stateManager.has(this.issueId)) {
      this.stateManager.transition(this.issueId, 'hunting', {
        reason: 'Running 4-round batch audit across 13 bug archetypes',
      });
    }

    const rejectedSignatures = new Set(
      probeHistory
        .filter(
          (p) =>
            p.verdict === 'rejected' &&
            !/Missing dependency, binary, or workspace module|Environmental failure|Remote authentication|Network\/service unreachable/i.test(
              p.reason ?? '',
            ),
        )
        .map((p) => p.signature),
    );

    const formatDigest = async (files: RankedHuntCandidate[]) => {
      const blocks = await Promise.all(
        files.map(async (candidate) => {
          const raw = fileSnippets.get(candidate.filePath) ?? '';
          const lines = raw.split(/\r?\n/);
          const headEnd = lines.length <= 240 ? lines.length : 140;
          const snippetParts: string[] = [
            lines
              .slice(0, headEnd)
              .map((line, idx) => `${idx + 1}: ${line}`)
              .join('\n'),
          ];
          const includedRanges: Array<[number, number]> = [[1, headEnd]];
          for (const finding of candidate.mining.findings.slice(0, 5)) {
            const start = Math.max(1, finding.line - 15);
            const end = Math.min(lines.length, finding.line + 25);
            const alreadyCovered = includedRanges.some(
              ([a, b]) => start >= a && end <= b,
            );
            if (!alreadyCovered) {
              includedRanges.push([start, end]);
              snippetParts.push(
                `... (lines ${start}-${end} around [${finding.kind}] L${finding.line}) ...\n` +
                  lines
                    .slice(start - 1, end)
                    .map((line, idx) => `${start + idx}: ${line}`)
                    .join('\n'),
              );
            }
          }
          const numbered = snippetParts.join('\n').slice(0, 7500);
          const fileHeader = await formatFileAuditHeader(
            repoDir,
            project,
            candidate.filePath,
            raw,
          );
          const astSummary = candidate.mining.findings
            .slice(0, 5)
            .map((f) => `  - L${f.line} [${f.kind}] ${f.message}`)
            .join('\n');
          return `### ${candidate.filePath} (score=${candidate.totalScore}, churn=${candidate.churnScore}, ast=${candidate.astScore}, kw=${candidate.keywordScore})\n${fileHeader ? `${fileHeader}\n` : ''}${astSummary ? `AST Findings:\n${astSummary}\n` : ''}\`\`\`\n${numbered}\n\`\`\``;
        }),
      );
      return blocks.join('\n\n');
    };

    const behavioralRulesText = [
      ...DEFAULT_GLOBAL_RULES,
      ...(nextBlackboard.memory?.lessons.map((l) => `[${l.category}] ${l.summary}`) ?? []),
      ...(repoMemory?.rules.map((r) => `[${r.category}] ${r.rule}`) ?? []),
    ];
    const uniqueRules = [...new Set(behavioralRulesText)];

    const hypotheses: BugHypothesis[] = [];
    const notes: string[] = [];
    let probeRetriesUsed = 0;
    let roundsExecuted = 0;

    this.log(
      `Ranked ${rankedFiles.length} candidate files. Top targets: ${rankedFiles.slice(0, 5).map((f) => f.filePath).join(', ') || 'none'}`,
    );

    const recentCommitsSummary =
      recentCommits.length > 0
        ? recentCommits
            .slice(0, 6)
            .map((c) => `- ${c.hash.slice(0, 7)}: ${c.message}`)
            .join('\n')
        : 'No recent commits found.';

    for (const roundSpec of AUDIT_ROUNDS) {
      if (this.stopOnFirstConfirmed && hypotheses.length >= this.maxConfirmedHypotheses) {
        break;
      }
      roundsExecuted += 1;
      const batchStart = ((roundSpec.round - 1) * 3) % Math.max(1, rankedFiles.length);
      const batchSlice =
        rankedFiles.length <= 4
          ? rankedFiles
          : rankedFiles.slice(batchStart, batchStart + 3);
      const roundFiles = batchSlice.length > 0 ? batchSlice : rankedFiles.slice(0, 4);
      this.log(
        `[Audit Round ${roundSpec.round}/4: ${roundSpec.name}] Auditing ${roundFiles.map((f) => f.filePath).join(', ')}`,
      );
      const contextDigest = await formatDigest(roundFiles);

      const prompt = [
        `Spot BugHunter Round ${roundSpec.round}/4: ${roundSpec.name}`,
        `Focus Archetypes: ${roundSpec.archetypes.join(', ')}`,
        '',
        auditNote(project, workspace.heuristics),
        '',
        ARCHETYPE_ORACLE_GUIDE,
        '',
        probeInstructions(project, undefined, workspace.heuristics),
        '',
        `Recent Commit Context:\n${recentCommitsSummary}`,
        '',
        `Behavioral Rules:\n- ${uniqueRules.join('\n- ')}`,
        repoMemory && repoMemory.pitfalls.length > 0
          ? `Known Repo Pitfalls:\n- ${repoMemory.pitfalls.join('\n- ')}`
          : '',
        rejectedSignatures.size > 0
          ? `Skip previously rejected signatures: ${[...rejectedSignatures].join(', ')}`
          : '',
        '',
        `Ranked Source Files for Round ${roundSpec.round}:\n${contextDigest}`,
        '',
        `Propose up to ${this.maxCandidatesPerRound} concrete, proof-first bug candidates visible in the code above (prioritizing ${roundSpec.archetypes.join(', ')}, or any of the 13 archetypes).`,
        'CRITICAL: NEVER invent placeholder titles ("Placeholder", "requires inspection", "exploration needed") or stub probes ("assert False", `t.Fatalf("generated probe failed")`). If no concrete, reproducible bug is visible in these snippets, return {"candidates":[]}.',
        'IMPORTANT: targetSymbol must be a single exact function, method, or class identifier (no spaces or commentary), and targetFile must match one of the file paths above.',
        'Return strict JSON: {"candidates":[{"title":"...","description":"...","category":"...","severity":"high","confidence":0.85,"targetFile":"...","targetSymbol":"exactIdentifier","reproHypothesis":"...","evidence":["..."],"probeCode":"..."}]}',
      ]
        .filter(Boolean)
        .join('\n');

      let parsedCandidates: z.infer<typeof RawCandidateSchema>[] = [];
      try {
        const rawResponse = await this.callLlm(nextBlackboard, prompt, {
          phase: 'audit_round',
          round: roundSpec.round,
          archetypes: roundSpec.archetypes,
        });
        const parsed = RoundResponseSchema.parse(
          JSON.parse(extractJsonObject(rawResponse)),
        );
        parsedCandidates = parsed.candidates.slice(0, this.maxCandidatesPerRound);
      } catch (err) {
        notes.push(
          `Round ${roundSpec.round} (${roundSpec.name}) failed to parse LLM output: ${(err as Error).message}`,
        );
        continue;
      }

      for (const candidate of parsedCandidates) {
        const sig = `${candidate.targetFile}::${candidate.targetSymbol ?? ''}::${candidate.category}`;
        const looksPlaceholder =
          /\b(?:placeholder|tbd|requires\s+(?:repo|local)\s+(?:inspection|verification)|exploration\s+needed)\b/i.test(
            `${candidate.title} ${candidate.description} ${candidate.reproHypothesis}`,
          ) ||
          /^\s*(?:assert\s+False|pass|raise\s+NotImplementedError)\s*$/m.test(
            candidate.probeCode.trim(),
          ) ||
          /\bgenerated probe failed\b/i.test(candidate.probeCode);
        if (looksPlaceholder) {
          this.log(
            `Skipped placeholder/stub candidate "${candidate.title}" in ${candidate.targetFile}.`,
            'warn',
          );
          notes.push(`Skipped placeholder candidate "${candidate.title}" in ${candidate.targetFile}`);
          continue;
        }
        if (rejectedSignatures.has(sig)) {
          notes.push(`Skipped previously rejected signature ${sig}`);
          continue;
        }
        if (
          hypotheses.some(
            (h) =>
              h.affectedFiles.includes(candidate.targetFile) &&
              h.targetSymbol === candidate.targetSymbol &&
              h.category === candidate.category,
          )
        ) {
          continue;
        }

        this.log(`Hypothesis formulated: "${candidate.title}" in ${candidate.targetFile}`);
        const probeResult = await this.executeProbeWithOneRetry({
          blackboard: nextBlackboard,
          repoDir,
          project,
          heuristics: workspace.heuristics,
          env: workspace.env.env,
          candidate,
          round: roundSpec.round,
          archetypes: roundSpec.archetypes,
        });

        if (probeResult.retried) {
          probeRetriesUsed += 1;
        }

        const hypothesisId = `hyp-${randomUUID().slice(0, 8)}`;

        if (probeResult.valid && candidate.targetSymbol) {
          const cleanSym = extractSymbolIdentifier(candidate.targetSymbol);
          const reach = cleanSym
            ? await assessReachability(
                repoDir,
                candidate.targetFile,
                cleanSym,
                { probeContent: probeResult.probeCode },
              )
            : { reachable: true, reason: 'No single symbol extracted; trace verified.' };
          if (!reach.reachable) {
            await fs.rm(probeResult.probeFilePath, { force: true }).catch(() => undefined);
            notes.push(`Probe rejected for "${candidate.title}" (reachability): ${reach.reason}`);
            if (this.memory) {
              await this.memory.recordProbe(blackboard.repo.fullName, {
                hypothesisId,
                title: candidate.title,
                signature: sig,
                verdict: 'rejected',
                proofType: 'unproven',
                reason: reach.reason,
                files: [candidate.targetFile],
              });
            }
            continue;
          }
        }

        if (probeResult.valid) {
          this.log(`Confirmed failing probe for "${candidate.title}" (${probeResult.probeCommand})`, 'success');
          hypotheses.push({
            id: hypothesisId,
            title: candidate.title,
            description: candidate.description,
            category: candidate.category,
            severity: candidate.severity,
            confidence: candidate.confidence,
            affectedFiles: [candidate.targetFile],
            targetSymbol: candidate.targetSymbol,
            reproHypothesis: candidate.reproHypothesis,
            evidence: [
              ...candidate.evidence,
              `Probe command: ${probeResult.probeCommand}`,
            ],
            probeFilePath: probeResult.probeFilePath,
            probeCommand: probeResult.probeCommand,
            probeContent: probeResult.probeCode,
            probeOutput: probeResult.probeOutput,
          });
          if (this.stopOnFirstConfirmed && hypotheses.length >= this.maxConfirmedHypotheses) {
            this.log(
              `Stopping hunt early after Round ${roundSpec.round}/${AUDIT_ROUNDS.length} (${hypotheses.length} confirmed bug hypothesis).`,
            );
            break;
          }
        } else {
          this.log(
            `Probe rejected for "${candidate.title}": [${probeResult.assessment.category}] ${probeResult.assessment.reason}`,
            'warn',
          );
          notes.push(
            `Probe rejected for "${candidate.title}": [${probeResult.assessment.category}] ${probeResult.assessment.reason}`,
          );
          if (this.memory && !probeResult.assessment.environmental) {
            await this.memory.recordProbe(blackboard.repo.fullName, {
              hypothesisId,
              title: candidate.title,
              signature: sig,
              verdict: 'rejected',
              proofType: 'unproven',
              reason: probeResult.assessment.reason,
              files: [candidate.targetFile],
            });
          }
        }
      }
    }

    const hunter: HunterContext = {
      scanScope: scope.scopeDirs,
      hypotheses,
      notes,
      completedAt: new Date().toISOString(),
    };

    nextBlackboard = setBlackboardSection(nextBlackboard, 'hunter', hunter);

    return {
      blackboard: nextBlackboard,
      grounding,
      hunter,
      rankedFiles,
      roundsExecuted,
      probeRetriesUsed,
    };
  }
}
