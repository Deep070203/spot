import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import OpenAI from 'openai';
import { z } from 'zod';
import {
  DEFAULT_META_BASE_URL,
  DEFAULT_META_MODEL,
  setBlackboardSection,
  type IssueDraftContext,
  type PrDraftContext,
  type TaskBlackboard,
} from './blackboard.js';
import type { StateManager } from './state.js';
import type { MergePatterns, RepoPolicy } from './style.js';

export type DraftingCompletionFn = (prompt: string) => Promise<string>;

export interface DraftingOptions {
  completionFn?: DraftingCompletionFn;
  apiKey?: string;
  stateManager?: StateManager;
  issueId?: string;
  policy?: RepoPolicy;
  patterns?: MergePatterns;
}

export interface HumanGateDecision {
  approved: boolean;
  reason?: string;
  notes?: string;
  claAcknowledged?: boolean;
  autoApproved?: boolean;
}

export interface HumanGateOptions {
  autoApprove?: boolean;
  claAcknowledged?: boolean;
  policy?: RepoPolicy;
  promptFn?: (question: string) => Promise<string>;
  gateHandler?: (
    gate: 'finding' | 'final',
    summary: string,
    blackboard: TaskBlackboard,
  ) => Promise<HumanGateDecision>;
}

const IssueDraftLlmSchema = z.object({
  title: z.string().min(1),
  body: z.string().min(1),
  labels: z.array(z.string()).default(['bug']),
});

const PrDraftLlmSchema = z.object({
  title: z.string().min(1),
  body: z.string().min(1),
  commitMessage: z.string().min(1),
});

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

function getSelectedContext(blackboard: TaskBlackboard) {
  const selectedId =
    blackboard.localization?.hypothesisId ??
    blackboard.evaluator?.selectedHypothesisId ??
    blackboard.hunter?.hypotheses[0]?.id;
  const hypothesis = blackboard.hunter?.hypotheses.find(
    (h) => h.id === selectedId,
  );
  const verdict = blackboard.evaluator?.verdicts.find(
    (v) => v.hypothesisId === selectedId,
  );
  return { selectedId, hypothesis, verdict };
}

async function callMuseDraft(
  blackboard: TaskBlackboard,
  prompt: string,
  options: DraftingOptions,
): Promise<string | null> {
  if (options.completionFn) {
    return options.completionFn(prompt);
  }

  const apiKey =
    options.apiKey ??
    process.env[blackboard.model.apiKeyEnv] ??
    process.env.META_API_KEY ??
    process.env.MODEL_API_KEY;
  if (!apiKey || apiKey.trim().length === 0) {
    return null;
  }

  const client = new OpenAI({
    baseURL: blackboard.model.baseURL || DEFAULT_META_BASE_URL,
    apiKey,
  });

  const start = Date.now();
  const response = await client.chat.completions.create({
    model: blackboard.model.model || DEFAULT_META_MODEL,
    temperature: 0.2,
    messages: [
      {
        role: 'system',
        content:
          'You write concise, proof-backed open-source GitHub Issues and Pull Requests. Return strict JSON only.',
      },
      { role: 'user', content: prompt },
    ],
  });

  if (options.stateManager && options.issueId && options.stateManager.has(options.issueId)) {
    options.stateManager.recordMetrics(options.issueId, {
      llmCalls: 1,
      inputTokens: response.usage?.prompt_tokens ?? 0,
      outputTokens: response.usage?.completion_tokens ?? 0,
      durationMs: Date.now() - start,
    });
  }

  return response.choices[0]?.message?.content ?? null;
}

export async function draftIssueForHuntedBug(
  blackboard: TaskBlackboard,
  options: DraftingOptions = {},
): Promise<{ blackboard: TaskBlackboard; issueDraft: IssueDraftContext }> {
  const { hypothesis, verdict } = getSelectedContext(blackboard);
  if (!hypothesis) {
    throw new Error('Cannot draft issue: no BugHypothesis available on blackboard');
  }

  if (options.stateManager && options.issueId && options.stateManager.has(options.issueId)) {
    options.stateManager.transition(options.issueId, 'drafting_issue', {
      reason: `Drafting GitHub issue for ${hypothesis.title}`,
    });
  }

  const loc = blackboard.localization;
  const affectedFiles = hypothesis.affectedFiles;
  const reproSteps = verdict?.reproductionSteps?.length
    ? verdict.reproductionSteps
    : [hypothesis.reproHypothesis];
  const evidenceSnippet = (verdict?.reproOutput ?? hypothesis.probeOutput ?? '').slice(
    0,
    1200,
  );

  let title = `[Bug]: ${hypothesis.title}`;
  let labels = ['bug'];
  let body = [
    '## Summary',
    hypothesis.description,
    '',
    '## Root Cause',
    loc?.rootCause ?? hypothesis.description,
    '',
    '## Affected Files',
    ...affectedFiles.map((f) => `- \`${f}\``),
    '',
    '## Reproduction Steps',
    ...reproSteps.map((step, i) => `${i + 1}. ${step}`),
    verdict?.reproCommand ? `\nCommand:\n\`\`\`sh\n${verdict.reproCommand}\n\`\`\`` : '',
    evidenceSnippet ? `\n## Observed Failure Output\n\`\`\`\n${evidenceSnippet}\n\`\`\`` : '',
  ]
    .filter(Boolean)
    .join('\n');

  const issueTpl = options.policy?.issueTemplates[0]?.content;
  const prompt = [
    `Draft a GitHub issue for bug "${hypothesis.title}" in ${blackboard.repo.fullName}.`,
    `Root Cause: ${loc?.rootCause ?? hypothesis.description}`,
    `Affected Files: ${affectedFiles.join(', ')}`,
    `Reproduction Steps: ${reproSteps.join(' | ')}`,
    evidenceSnippet ? `Evidence Output:\n${evidenceSnippet}` : '',
    issueTpl ? `Follow Issue Template:\n${issueTpl.slice(0, 1200)}` : '',
    'Return strict JSON: {"title":"...","body":"...","labels":["bug"]}',
  ]
    .filter(Boolean)
    .join('\n\n');

  try {
    const raw = await callMuseDraft(blackboard, prompt, options);
    if (raw) {
      const parsed = IssueDraftLlmSchema.parse(JSON.parse(extractJsonObject(raw)));
      title = parsed.title;
      body = parsed.body;
      labels = parsed.labels.length > 0 ? parsed.labels : ['bug'];
    }
  } catch {
    // Keep deterministic template draft on parse failure.
  }

  const issueDraft: IssueDraftContext = {
    title,
    body,
    labels,
    severity: hypothesis.severity,
    reproductionSteps: reproSteps,
    affectedFiles,
    evidenceSnippet: evidenceSnippet || undefined,
    issueNumber: hypothesis.sourceIssueNumber,
    createdAt: new Date().toISOString(),
  };

  const nextBlackboard = setBlackboardSection(
    blackboard,
    'issueDraft',
    issueDraft,
  );

  return { blackboard: nextBlackboard, issueDraft };
}

export async function draftPullRequest(
  blackboard: TaskBlackboard,
  options: DraftingOptions = {},
): Promise<{ blackboard: TaskBlackboard; draft: PrDraftContext }> {
  const { hypothesis } = getSelectedContext(blackboard);
  const fix = blackboard.fix;
  const verification = blackboard.verification;
  const loc = blackboard.localization;

  if (!fix) {
    throw new Error('Cannot draft PR: no FixContext available on blackboard');
  }

  if (options.stateManager && options.issueId && options.stateManager.has(options.issueId)) {
    options.stateManager.transition(options.issueId, 'drafting_pr', {
      reason: 'Drafting Pull Request description and checklist',
    });
  }

  const issueNum =
    blackboard.issueDraft?.issueNumber ?? hypothesis?.sourceIssueNumber;
  const useConventional =
    options.policy?.requiresConventionalCommits ||
    options.patterns?.commitStyle === 'conventional';

  const shortTitle = hypothesis?.title ?? `Resolve ${fix.hypothesisId}`;
  let title = useConventional ? `fix: ${shortTitle}` : shortTitle;
  let commitMessage = useConventional
    ? `fix: ${shortTitle.toLowerCase()}`
    : `Fix ${shortTitle}`;

  const changedFiles = fix.edits.map((e) => e.filePath);
  const checksSummary = verification
    ? verification.checks
        .map((c) => `- ${c.passed ? 'PASS' : 'FAIL'} \`${c.name}\` (\`${c.command}\`)`)
        .join('\n')
    : 'Verification not yet run.';

  const fixesRef = issueNum ? `Fixes #${issueNum}` : '';
  let body = [
    '## Summary',
    fix.strategy,
    '',
    '## Root Cause & Fix',
    loc?.rootCause ?? fix.rationale,
    '',
    fixesRef,
    '',
    '## Changed Files',
    ...changedFiles.map((f) => `- \`${f}\`: ${fix.edits.find((e) => e.filePath === f)?.summary ?? 'updated'}`),
    '',
    '## Verification',
    checksSummary,
  ]
    .filter(Boolean)
    .join('\n');

  const prompt = [
    `Draft a concise GitHub Pull Request for ${blackboard.repo.fullName}.`,
    `Title suggestion: ${title}`,
    `Strategy: ${fix.strategy}`,
    `Rationale: ${fix.rationale}`,
    fixesRef ? `Must include: ${fixesRef}` : '',
    options.policy?.prTemplate
      ? `Follow PR Template:\n${options.policy.prTemplate.slice(0, 1200)}`
      : '',
    `Verification:\n${checksSummary}`,
    'Return strict JSON: {"title":"...","body":"...","commitMessage":"..."}',
  ]
    .filter(Boolean)
    .join('\n\n');

  try {
    const raw = await callMuseDraft(blackboard, prompt, options);
    if (raw) {
      const parsed = PrDraftLlmSchema.parse(JSON.parse(extractJsonObject(raw)));
      title = parsed.title;
      body = parsed.body;
      commitMessage = parsed.commitMessage;
    }
  } catch {
    // Keep deterministic PR draft on parse failure.
  }

  if (issueNum && !new RegExp(`Fixes\\s+#${issueNum}\\b`, 'i').test(body)) {
    body = `${body.trim()}\n\nFixes #${issueNum}`;
  }

  const checklist = [
    {
      item: 'Reproduction probe failed before fix and passed after fix',
      checked: Boolean(
        verification?.reproFailedBeforeFix && verification?.reproPassedAfterFix,
      ),
    },
    {
      item: 'Regression / smoke test suite passed',
      checked: Boolean(verification?.suitePassed),
    },
    {
      item: 'Typecheck passed',
      checked: Boolean(verification?.typecheckPassed),
    },
  ];

  if (options.policy?.requiresDCO) {
    checklist.push({
      item: 'Commit signed off with DCO (`git commit --signoff`)',
      checked: true,
    });
  }
  if (options.policy?.requiresCLA) {
    checklist.push({
      item: 'Contributor License Agreement (CLA) acknowledged',
      checked: false,
    });
  }

  const draft: PrDraftContext = {
    title,
    body,
    headBranch: fix.branchName,
    baseBranch: blackboard.repo.defaultBranch,
    commitMessage,
    changedFiles,
    checksSummary,
    checklist,
    readyToSubmit: Boolean(verification?.passed),
    state: 'draft',
    createdAt: new Date().toISOString(),
  };

  const nextBlackboard = setBlackboardSection(blackboard, 'draft', draft);
  return { blackboard: nextBlackboard, draft };
}

export function formatFindingReview(
  blackboard: TaskBlackboard,
  policy?: RepoPolicy,
): string {
  const { hypothesis, verdict } = getSelectedContext(blackboard);
  if (!hypothesis) {
    return 'No verified finding available for review.';
  }

  const lines = [
    '============================================================',
    `SPOT FINDING REVIEW: ${hypothesis.title}`,
    '============================================================',
    `Repository:  ${blackboard.repo.fullName}`,
    `Severity:    ${hypothesis.severity.toUpperCase()}`,
    `Confidence:  ${verdict ? `${Math.round(verdict.confidence * 100)}%` : `${Math.round(hypothesis.confidence * 100)}%`}`,
    `Category:    ${hypothesis.category}`,
    `Files:       ${hypothesis.affectedFiles.join(', ')}`,
    `Symbol:      ${hypothesis.targetSymbol ?? 'N/A'}`,
    '',
    'Description:',
    `  ${hypothesis.description}`,
    '',
    `Repro Command: ${verdict?.reproCommand ?? hypothesis.probeCommand ?? 'N/A'}`,
  ];

  const output = verdict?.reproOutput ?? hypothesis.probeOutput;
  if (output) {
    lines.push('Observed Failure Output:');
    lines.push(
      output
        .split(/\r?\n/)
        .slice(0, 8)
        .map((l) => `  | ${l}`)
        .join('\n'),
    );
  }

  if (policy?.requiresCLA) {
    lines.push('');
    lines.push('WARNING: This repository requires signing a CLA before PR acceptance.');
  }
  if (policy?.requiresDCO) {
    lines.push('NOTE: This repository requires DCO sign-off (--signoff).');
  }

  lines.push('============================================================');
  return lines.join('\n');
}

async function promptText(
  question: string,
  promptFn?: (q: string) => Promise<string>,
): Promise<string> {
  if (promptFn) {
    return (await promptFn(question)).trim();
  }
  const rl = readline.createInterface({ input, output });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

async function promptYesNo(
  question: string,
  promptFn?: (q: string) => Promise<string>,
): Promise<boolean> {
  const answer = (await promptText(question, promptFn)).toLowerCase();
  return answer === 'y' || answer === 'yes';
}

export async function awaitFindingApproval(
  blackboard: TaskBlackboard,
  options: HumanGateOptions = {},
): Promise<HumanGateDecision> {
  const summary = formatFindingReview(blackboard, options.policy);

  if (options.gateHandler) {
    return options.gateHandler('finding', summary, blackboard);
  }

  if (options.autoApprove) {
    return {
      approved: true,
      autoApproved: true,
      reason: 'Auto-approved finding gate',
    };
  }

  const approved = await promptYesNo(
    `${summary}\nProceed with localization and fix for this finding? [y/N]: `,
    options.promptFn,
  );

  let notes: string | undefined;
  if (!options.promptFn) {
    const rawNote = await promptText(
      approved
        ? '[Finding Gate] Optional note / rule to remember (Enter to skip): '
        : '[Finding Gate] What was wrong? (Stored in behavioral memory, Enter to skip): ',
    );
    notes = rawNote || undefined;
  }

  return {
    approved,
    notes,
    reason:
      notes ||
      (approved
        ? 'Approved by human reviewer at finding gate'
        : 'Rejected by human reviewer at finding gate'),
  };
}

export async function awaitHumanGates(
  blackboard: TaskBlackboard,
  options: HumanGateOptions = {},
): Promise<HumanGateDecision> {
  const draft = blackboard.draft;
  const issueDraft = blackboard.issueDraft;
  const verification = blackboard.verification;
  const requiresCla = Boolean(options.policy?.requiresCLA);

  const summary = [
    '============================================================',
    `SPOT FINAL SUBMISSION GATE: ${blackboard.repo.fullName}`,
    '============================================================',
    issueDraft ? `Issue Draft: ${issueDraft.title}` : 'Issue Draft: (existing issue)',
    draft ? `PR Title:    ${draft.title}` : 'PR Title:    N/A',
    draft ? `Branch:      ${draft.headBranch} -> ${draft.baseBranch}` : '',
    draft ? `Changed:     ${draft.changedFiles.join(', ')}` : '',
    verification
      ? `Checks:      repro=${verification.reproPassedAfterFix}, suite=${verification.suitePassed}, typecheck=${verification.typecheckPassed}`
      : 'Checks:      not run',
    requiresCla
      ? 'WARNING: Repository requires CLA acknowledgement before submission!'
      : '',
    '============================================================',
  ]
    .filter(Boolean)
    .join('\n');

  if (options.gateHandler) {
    return options.gateHandler('final', summary, blackboard);
  }

  if (options.autoApprove) {
    if (requiresCla && !options.claAcknowledged) {
      return {
        approved: false,
        claAcknowledged: false,
        reason: 'Repository requires explicit CLA acknowledgement before auto-submission.',
      };
    }
    return {
      approved: true,
      claAcknowledged: requiresCla ? true : undefined,
      autoApproved: true,
      reason: 'Auto-approved final submission gate',
    };
  }

  if (requiresCla && !options.claAcknowledged) {
    const claOk = await promptYesNo(
      `${summary}\nConfirm you have signed/acknowledged this repository's CLA? [y/N]: `,
      options.promptFn,
    );
    if (!claOk) {
      return {
        approved: false,
        claAcknowledged: false,
        reason: 'CLA acknowledgement declined by user.',
      };
    }
  }

  const approved = await promptYesNo(
    `${requiresCla ? '' : `${summary}\n`}Submit Issue/PR to GitHub? [y/N]: `,
    options.promptFn,
  );

  let notes: string | undefined;
  if (!options.promptFn) {
    const rawNote = await promptText(
      approved
        ? '[Final Gate] Optional approval note / rule to remember (Enter to skip): '
        : '[Final Gate] What was wrong? (Feeds behavioral memory ratchet, Enter to skip): ',
    );
    notes = rawNote || undefined;
  }

  return {
    approved,
    notes,
    claAcknowledged: requiresCla ? true : undefined,
    reason:
      notes ||
      (approved
        ? 'Approved by human reviewer at final gate'
        : 'Rejected by human reviewer at final gate'),
  };
}
