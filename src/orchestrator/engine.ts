import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  createTaskBlackboard,
  setBlackboardSection,
  type RepoContext,
  type TaskBlackboard,
} from './blackboard.js';
import { runCodeFixAgent, type RunCodeFixOptions } from './codefix.js';
import { deduplicateCandidate } from './deduplicate.js';
import {
  awaitFindingApproval,
  awaitHumanGates,
  draftIssueForHuntedBug,
  draftPullRequest,
  type DraftingOptions,
  type HumanGateOptions,
} from './drafting.js';
import {
  BugEvaluatorAgent,
  type BugEvaluatorAgentOptions,
} from './evaluator.js';
import { BugHunterAgent, type BugHunterAgentOptions } from './hunter.js';
import { runLocalization, type RunLocalizationOptions } from './localize.js';
import {
  attemptReproductionProof,
  type ReproduceOptions,
} from './reproduce.js';
import { StateManager } from './state.js';
import { extractMergePatterns, extractRepoPolicy } from './style.js';
import {
  submitPullRequest,
  type SubmitPullRequestOptions,
} from './submit.js';
import { runVerification, type RunVerificationOptions } from './verify.js';
import {
  DEFAULT_PRS_DIR,
  GitHubService,
  parseRepoSlug,
} from '../utils/github.js';
import { BehavioralMemory } from '../utils/memory.js';

export type PipelineMode = 'issue' | 'hunt';

export interface PipelineLogEvent {
  timestamp: string;
  level: 'info' | 'warn' | 'error' | 'success';
  stage: string;
  message: string;
  issueId?: string;
}

export interface PipelineRunRequest {
  repo: string;
  issueNumber?: number;
  publish?: boolean;
  dryRun?: boolean;
  autoApprove?: boolean;
  claAcknowledged?: boolean;
  stopOnFirstConfirmed?: boolean;
  branchName?: string;
  scopeDir?: string;
  workspaceRoot?: string;
  smokeCommand?: string;
}

export interface PipelineEngineDependencies {
  github?: GitHubService;
  memory?: BehavioralMemory;
  stateManager?: StateManager;
  hunterOptions?: Omit<BugHunterAgentOptions, 'memory' | 'stateManager' | 'issueId'>;
  evaluatorOptions?: Omit<BugEvaluatorAgentOptions, 'memory' | 'stateManager' | 'issueId'>;
  reproduceOptions?: Omit<ReproduceOptions, 'stateManager' | 'issueId'>;
  localizationOptions?: Omit<RunLocalizationOptions, 'stateManager' | 'issueId'>;
  codefixOptions?: Omit<RunCodeFixOptions, 'memory' | 'stateManager' | 'issueId'>;
  verifyOptions?: Omit<RunVerificationOptions, 'stateManager' | 'issueId'>;
  draftingOptions?: Omit<DraftingOptions, 'stateManager' | 'issueId'>;
  gateOptions?: HumanGateOptions;
  submitOptions?: Omit<SubmitPullRequestOptions, 'github' | 'memory'>;
  onLog?: (event: PipelineLogEvent) => void;
}

export interface PipelineRunResult {
  mode: PipelineMode;
  issueId: string;
  status: 'completed' | 'rejected' | 'failed';
  reason?: string;
  blackboard: TaskBlackboard;
  submitted: boolean;
  issueNumber?: number;
  issueUrl?: string;
  prNumber?: number;
  prUrl?: string;
}

const execFileAsync = promisify(execFile);

async function cleanWorkingTree(repoDir: string): Promise<void> {
  try {
    await execFileAsync('git', ['checkout', '--', '.'], { cwd: repoDir });
    await execFileAsync('git', ['clean', '-fd'], { cwd: repoDir });
  } catch {
    // Directory may not be a git repo or already clean.
  }
}

async function isLocalRepoPath(input: string): Promise<boolean> {
  try {
    const stat = await fs.stat(path.resolve(input));
    return stat.isDirectory();
  } catch {
    return false;
  }
}

export class PipelineEngine {
  readonly github: GitHubService;
  readonly memory: BehavioralMemory;
  readonly stateManager: StateManager;
  private readonly deps: PipelineEngineDependencies;

  constructor(deps: PipelineEngineDependencies = {}) {
    this.github = deps.github ?? new GitHubService();
    this.memory = deps.memory ?? new BehavioralMemory();
    this.stateManager = deps.stateManager ?? new StateManager();
    this.deps = deps;
  }

  private log(
    level: PipelineLogEvent['level'],
    stage: string,
    message: string,
    issueId?: string,
  ): void {
    this.deps.onLog?.({
      timestamp: new Date().toISOString(),
      level,
      stage,
      message,
      issueId,
    });
  }

  private async ingestRepo(
    request: PipelineRunRequest,
    issueId: string,
  ): Promise<{ repo: RepoContext; owner: string; name: string }> {
    this.stateManager.transition(issueId, 'ingesting', {
      reason: `Ingesting repository ${request.repo}`,
    });

    if (await isLocalRepoPath(request.repo)) {
      const localPath = path.resolve(request.repo);
      const dirName = path.basename(localPath);
      const owner = 'local';
      return {
        owner,
        name: dirName,
        repo: {
          owner,
          name: dirName,
          fullName: `${owner}/${dirName}`,
          url: `file://${localPath}`,
          defaultBranch: 'main',
          localPath,
          testCommand: request.smokeCommand,
        },
      };
    }

    const slug = parseRepoSlug(request.repo);
    const workspaceRoot =
      request.workspaceRoot ?? path.join(DEFAULT_PRS_DIR, slug.repo);

    let existsLocally = false;
    try {
      await fs.access(path.join(workspaceRoot, '.git'));
      existsLocally = true;
    } catch {
      existsLocally = false;
    }

    this.log(
      'info',
      'ingesting',
      existsLocally
        ? `Using existing repository in ${workspaceRoot}`
        : `Cloning ${slug.fullName} into ${workspaceRoot}...`,
      issueId,
    );

    let meta: Awaited<ReturnType<GitHubService['getRepoMetadata']>> | null = null;
    try {
      meta = await this.github.getRepoMetadata(slug.owner, slug.repo);
    } catch (err) {
      if (!existsLocally) {
        throw err;
      }
      this.log(
        'warn',
        'ingesting',
        `GitHub metadata lookup failed (${err instanceof Error ? err.message : String(err)}); continuing with local git repository at ${workspaceRoot}`,
        issueId,
      );
    }

    const cloned = await this.github.cloneRepo(
      slug.owner,
      slug.repo,
      workspaceRoot,
      { branch: meta?.defaultBranch, pullIfExists: true },
    );

    return {
      owner: slug.owner,
      name: slug.repo,
      repo: {
        owner: slug.owner,
        name: slug.repo,
        fullName: slug.fullName,
        url: meta?.htmlUrl ?? `https://github.com/${slug.fullName}`,
        defaultBranch: meta?.defaultBranch ?? cloned.defaultBranch,
        localPath: cloned.localPath,
        commitSha: cloned.commitSha,
        language: meta?.language ?? undefined,
        testCommand: request.smokeCommand,
      },
    };
  }

  private async recallMemory(
    blackboard: TaskBlackboard,
    issueId: string,
  ): Promise<TaskBlackboard> {
    this.stateManager.transition(issueId, 'memory_recall', {
      reason: `Recalling behavioral memory for ${blackboard.repo.fullName}`,
    });
    const repoMem = await this.memory.loadRepoMemory(blackboard.repo.fullName);
    const probes = await this.memory.loadProbesHistory(blackboard.repo.fullName);
    this.log(
      'info',
      'memory_recall',
      `Loaded ${repoMem.rules.length} repo rule(s) and ${probes.length} prior probe record(s)`,
      issueId,
    );

    return setBlackboardSection(blackboard, 'memory', {
      recalledAt: new Date().toISOString(),
      pastRunIds: probes.map((p) => p.id),
      lessons: repoMem.rules.map((r) => ({
        id: r.id,
        category: r.category === 'review' ? 'pattern' : r.category,
        summary: r.rule,
        repo: blackboard.repo.fullName,
        tags: r.tags,
        confidence: r.confidence,
        createdAt: r.createdAt,
      })),
      repoConventions: repoMem.conventions,
      knownPitfalls: repoMem.pitfalls,
      rejectedSignatures: probes
        .filter((p) => p.verdict === 'rejected')
        .map((p) => p.signature),
    });
  }

  async run(request: PipelineRunRequest): Promise<PipelineRunResult> {
    const mode: PipelineMode =
      request.issueNumber !== undefined ? 'issue' : 'hunt';
    const issueState = this.stateManager.create({
      repo: request.repo,
      sourceIssueNumber: request.issueNumber,
      title:
        mode === 'issue'
          ? `Issue #${request.issueNumber} resolution`
          : `Autonomous hunt on ${request.repo}`,
    });
    const issueId = issueState.id;

    try {
      this.log('info', 'ingesting', `Starting Spot (${mode} mode) on ${request.repo}`, issueId);
      const { repo, owner, name } = await this.ingestRepo(request, issueId);
      let bb = createTaskBlackboard(repo);
      bb = await this.recallMemory(bb, issueId);

      // Branch by mode: Mode 1 (Issue Resolution) vs Mode 2 (Autonomous Hunt)
      if (mode === 'issue' && request.issueNumber !== undefined) {
        this.stateManager.transition(issueId, 'evaluating', {
          reason: `Fetching and reproducing issue #${request.issueNumber}`,
        });
        const targetIssue =
          owner !== 'local'
            ? await this.github.getIssue(owner, name, request.issueNumber)
            : {
                number: request.issueNumber,
                title: `Issue #${request.issueNumber}`,
                body: '',
                state: 'open',
                labels: ['bug'],
                url: '',
                htmlUrl: '',
                author: 'unknown',
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                comments: 0,
                score: 0,
              };

        const proof = await attemptReproductionProof(bb, targetIssue, {
          ...this.deps.reproduceOptions,
          stateManager: this.stateManager,
          issueId,
          onLog: (msg, level = 'info') => this.log(level, 'evaluating', msg, issueId),
        });
        bb = proof.blackboard;

        if (!proof.proven) {
          this.stateManager.transition(issueId, 'rejected', {
            reason: proof.verdict.rejectionReason ?? 'Failed to reproduce issue locally.',
          });
          return {
            mode,
            issueId,
            status: 'rejected',
            reason: proof.verdict.rejectionReason ?? 'Failed to reproduce issue locally.',
            blackboard: bb,
            submitted: false,
          };
        }
      } else {
        // Mode 2: Hunt -> Evaluate -> Finding Gate
        const hunter = new BugHunterAgent({
          ...this.deps.hunterOptions,
          stopOnFirstConfirmed:
            request.stopOnFirstConfirmed ??
            this.deps.hunterOptions?.stopOnFirstConfirmed,
          memory: this.memory,
          stateManager: this.stateManager,
          issueId,
          onLog: (msg, level = 'info') => this.log(level, 'hunting', msg, issueId),
        });
        const huntResult = await hunter.run(bb);
        bb = huntResult.blackboard;
        this.log(
          'info',
          'hunting',
          `BugHunter found ${huntResult.hunter.hypotheses.length} reproducible candidate(s) across ${huntResult.roundsExecuted} rounds`,
          issueId,
        );

        const evaluator = new BugEvaluatorAgent({
          ...this.deps.evaluatorOptions,
          memory: this.memory,
          stateManager: this.stateManager,
          issueId,
          onLog: (msg, level = 'info') => this.log(level, 'evaluating', msg, issueId),
        });
        const evalResult = await evaluator.evaluate(bb);
        bb = evalResult.blackboard;
        this.log(
          'info',
          'evaluating',
          `Evaluator accepted ${evalResult.acceptedCount}, rejected ${evalResult.rejectedCount}`,
          issueId,
        );

        if (!evalResult.evaluator.selectedHypothesisId) {
          this.stateManager.transition(issueId, 'rejected', {
            reason: 'No bug candidate survived independent evaluation.',
          });
          return {
            mode,
            issueId,
            status: 'rejected',
            reason: 'No bug candidate survived independent evaluation.',
            blackboard: bb,
            submitted: false,
          };
        }
      }

      const selectedId = bb.evaluator?.selectedHypothesisId;
      const selectedHypothesis = bb.hunter?.hypotheses.find(
        (h) => h.id === selectedId,
      );
      if (!selectedHypothesis) {
        this.stateManager.transition(issueId, 'rejected', {
          reason: 'Selected hypothesis missing after evaluation.',
        });
        return {
          mode,
          issueId,
          status: 'rejected',
          reason: 'Selected hypothesis missing after evaluation.',
          blackboard: bb,
          submitted: false,
        };
      }

      const dedup = await deduplicateCandidate(selectedHypothesis, {
        repoFullName: bb.repo.fullName,
        repoDir: bb.repo.localPath,
        memory: this.memory,
        github: owner !== 'local' ? this.github : undefined,
        owner: owner !== 'local' ? owner : undefined,
        repo: owner !== 'local' ? name : undefined,
      });

      if (dedup.duplicate) {
        this.stateManager.transition(issueId, 'rejected', {
          reason: dedup.reason ?? 'Duplicate candidate',
        });
        return {
          mode,
          issueId,
          status: 'rejected',
          reason: dedup.reason,
          blackboard: bb,
          submitted: false,
        };
      }

      this.log('info', 'style', 'Extracting repository policies, templates, CLA/DCO rules, and merge patterns...', issueId);
      const [policy, patterns] = await Promise.all([
        extractRepoPolicy(bb.repo.localPath, {
          github: owner !== 'local' ? this.github : undefined,
          owner: owner !== 'local' ? owner : undefined,
          repo: owner !== 'local' ? name : undefined,
        }),
        extractMergePatterns(bb.repo.localPath, {
          github: owner !== 'local' ? this.github : undefined,
          owner: owner !== 'local' ? owner : undefined,
          repo: owner !== 'local' ? name : undefined,
        }),
      ]);
      if (policy.requiresCLA || policy.requiresDCO) {
        this.log(
          'warn',
          'style',
          `Repo policy flags: CLA=${policy.requiresCLA}, DCO=${policy.requiresDCO}`,
          issueId,
        );
      }

      // Mode 2 Finding Gate before localization/fix
      if (mode === 'hunt') {
        const findingDecision = await awaitFindingApproval(bb, {
          autoApprove: request.autoApprove,
          policy,
          ...this.deps.gateOptions,
        });
        const findingFeedback =
          findingDecision.notes ??
          (findingDecision.reason &&
          !/^(?:Auto-approved|Approved by|Rejected by|Approved finding|Rejected finding)/i.test(
            findingDecision.reason,
          )
            ? findingDecision.reason
            : undefined);
        if (findingFeedback && findingFeedback.trim().length > 5) {
          await this.memory
            .distillReviewFeedback({
              repo: bb.repo.fullName,
              feedback: findingFeedback,
              context: `Finding gate (${findingDecision.approved ? 'approved' : 'rejected'}): ${selectedHypothesis.title}`,
            })
            .catch(() => undefined);
        }
        if (!findingDecision.approved) {
          await cleanWorkingTree(bb.repo.localPath);
          this.log('warn', 'finding_gate', findingDecision.reason ?? 'Finding rejected at gate', issueId);
          this.stateManager.transition(issueId, 'rejected', {
            reason: findingDecision.reason ?? 'Finding rejected by human gate',
          });
          return {
            mode,
            issueId,
            status: 'rejected',
            reason: findingDecision.reason ?? 'Finding rejected by human gate',
            blackboard: bb,
            submitted: false,
          };
        }
        this.log('success', 'finding_gate', 'Finding approved for localization and fix', issueId);
      }

      // Localize -> Fix -> Verify
      const locRes = await runLocalization(bb, {
        ...this.deps.localizationOptions,
        stateManager: this.stateManager,
        issueId,
        onLog: (msg, level = 'info') => this.log(level, 'localizing', msg, issueId),
      });
      bb = locRes.blackboard;

      const fixRes = await runCodeFixAgent(bb, {
        ...this.deps.codefixOptions,
        branchName: request.branchName,
        memory: this.memory,
        stateManager: this.stateManager,
        issueId,
        onLog: (msg, level = 'info') => this.log(level, 'fixing', msg, issueId),
      });
      bb = fixRes.blackboard;
      this.log(
        'success',
        'fixing',
        `CodeFix complete (${fixRes.fix.edits.length} file(s) changed, probePreserved=${fixRes.probePreserved})`,
        issueId,
      );

      const verifyRes = await runVerification(bb, {
        ...this.deps.verifyOptions,
        smokeCommand: request.smokeCommand,
        stateManager: this.stateManager,
        issueId,
        onLog: (msg, level = 'info') => this.log(level, 'verifying', msg, issueId),
      });
      bb = verifyRes.blackboard;
      this.log(
        verifyRes.passed ? 'success' : 'error',
        'verifying',
        verifyRes.verification.regressionNotes ?? (verifyRes.passed ? 'Verification passed' : 'Verification failed'),
        issueId,
      );

      if (!verifyRes.passed) {
        this.stateManager.fail(
          issueId,
          verifyRes.verification.regressionNotes ?? 'Verification failed',
        );
        return {
          mode,
          issueId,
          status: 'failed',
          reason: verifyRes.verification.regressionNotes,
          blackboard: bb,
          submitted: false,
        };
      }

      // Draft Issue (Mode 2) + Draft PR
      if (mode === 'hunt') {
        const issueDraftRes = await draftIssueForHuntedBug(bb, {
          ...this.deps.draftingOptions,
          policy,
          stateManager: this.stateManager,
          issueId,
        });
        bb = issueDraftRes.blackboard;
        this.log('info', 'drafting_issue', `Drafted issue: "${issueDraftRes.issueDraft.title}"`, issueId);
      }

      const prDraftRes = await draftPullRequest(bb, {
        ...this.deps.draftingOptions,
        policy,
        patterns,
        stateManager: this.stateManager,
        issueId,
      });
      bb = prDraftRes.blackboard;
      this.log('info', 'drafting_pr', `Drafted PR: "${prDraftRes.draft.title}"`, issueId);

      // Update Proposal Vault with verified status & drafts
      if (bb.fix?.patchId) {
        await this.memory.saveProposal({
          id: bb.fix.patchId,
          repo: bb.repo.fullName,
          title: bb.draft?.title ?? selectedHypothesis.title,
          severity: selectedHypothesis.severity,
          status: 'verified',
          hypothesisSummary: bb.localization?.rootCause ?? selectedHypothesis.description,
          issueTitle: bb.issueDraft?.title,
          issueBody: bb.issueDraft?.body,
          prTitle: bb.draft?.title,
          prBody: bb.draft?.body,
          diff: bb.fix.diff,
          reproOutput: bb.evaluator?.verdicts[0]?.reproOutput,
          changedFiles: bb.draft?.changedFiles ?? [],
        });
      }

      // Final Gate
      const finalDecision = await awaitHumanGates(bb, {
        autoApprove: request.autoApprove,
        claAcknowledged: request.claAcknowledged,
        policy,
        ...this.deps.gateOptions,
      });

      const finalFeedback =
        finalDecision.notes ??
        (finalDecision.reason &&
        !/^(?:Auto-approved|Approved by|Rejected by|Approved final|Rejected final)/i.test(
          finalDecision.reason,
        )
          ? finalDecision.reason
          : undefined);
      if (finalFeedback && finalFeedback.trim().length > 5) {
        await this.memory
          .distillReviewFeedback({
            repo: bb.repo.fullName,
            feedback: finalFeedback,
            diffSnippet: bb.fix?.diff.slice(0, 2000),
            context: `Final PR gate (${finalDecision.approved ? 'approved' : 'rejected'}): ${bb.draft?.title ?? selectedHypothesis.title}`,
          })
          .catch(() => undefined);
      }

      if (!finalDecision.approved) {
        if (bb.fix?.patchId) {
          await this.memory
            .saveProposal({
              id: bb.fix.patchId,
              repo: bb.repo.fullName,
              title: bb.draft?.title ?? selectedHypothesis.title,
              severity: selectedHypothesis.severity,
              status: 'rejected',
              hypothesisSummary:
                bb.localization?.rootCause ?? selectedHypothesis.description,
              issueTitle: bb.issueDraft?.title,
              issueBody: bb.issueDraft?.body,
              prTitle: bb.draft?.title,
              prBody: bb.draft?.body,
              diff: bb.fix.diff,
              reproOutput: bb.evaluator?.verdicts[0]?.reproOutput,
              changedFiles: bb.draft?.changedFiles ?? [],
            })
            .catch(() => undefined);
        }
        await cleanWorkingTree(bb.repo.localPath);
        this.log('warn', 'final_gate', finalDecision.reason ?? 'Final submission declined', issueId);
        this.stateManager.transition(issueId, 'rejected', {
          reason: finalDecision.reason ?? 'Declined at final human gate',
        });
        return {
          mode,
          issueId,
          status: 'rejected',
          reason: finalDecision.reason ?? 'Declined at final human gate',
          blackboard: bb,
          submitted: false,
        };
      }

      const dryRun = request.dryRun ?? !request.publish;
      const submitRes = await submitPullRequest(bb, {
        ...this.deps.submitOptions,
        github: this.github,
        memory: this.memory,
        policy,
        dryRun,
        onLog: (msg, level = 'info') => this.log(level, 'submit', msg, issueId),
      });
      bb = submitRes.blackboard;

      this.log(
        'success',
        'completed',
        submitRes.submitted
          ? `Submitted PR #${submitRes.prNumber} (${submitRes.prUrl})`
          : 'Completed verification and dry-run drafting',
        issueId,
      );
      this.stateManager.transition(issueId, 'completed', {
        reason: submitRes.submitted
          ? `Submitted PR #${submitRes.prNumber}`
          : 'Completed verification and dry-run drafting',
      });

      return {
        mode,
        issueId,
        status: 'completed',
        blackboard: bb,
        submitted: submitRes.submitted,
        issueNumber: submitRes.issueNumber,
        issueUrl: submitRes.issueUrl,
        prNumber: submitRes.prNumber,
        prUrl: submitRes.prUrl,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log('error', 'failed', message, issueId);
      if (this.stateManager.has(issueId)) {
        this.stateManager.fail(issueId, message);
      }
      throw error;
    }
  }
}
