import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { simpleGit, type SimpleGit } from 'simple-git';
import { setBlackboardSection, type TaskBlackboard } from './blackboard.js';
import type { RepoPolicy } from './style.js';
import type { GitHubService } from '../utils/github.js';
import type { BehavioralMemory } from '../utils/memory.js';

const execFileAsync = promisify(execFile);

export interface SubmitPullRequestOptions {
  github?: GitHubService;
  memory?: BehavioralMemory;
  policy?: RepoPolicy;
  gitFactory?: (dir: string) => SimpleGit;
  dryRun?: boolean;
  skipIssueCreation?: boolean;
  signoff?: boolean;
  draftPr?: boolean;
  forkRemoteName?: string;
  force?: boolean;
  onLog?: (message: string, level?: 'info' | 'warn' | 'error' | 'success') => void;
}

export interface SubmitPullRequestResult {
  submitted: boolean;
  dryRun: boolean;
  issueNumber?: number;
  issueUrl?: string;
  prNumber?: number;
  prUrl?: string;
  branchName: string;
  commitMessage: string;
  signedOff: boolean;
  blackboard: TaskBlackboard;
}

function injectFixesReference(body: string, issueNumber: number): string {
  if (new RegExp(`Fixes\\s+#${issueNumber}\\b`, 'i').test(body)) {
    return body;
  }
  return `${body.trim()}\n\nFixes #${issueNumber}`;
}

export async function submitPullRequest(
  blackboard: TaskBlackboard,
  options: SubmitPullRequestOptions = {},
): Promise<SubmitPullRequestResult> {
  const repoDir = path.resolve(
    blackboard.repo.worktreePath ?? blackboard.repo.localPath,
  );
  const draft = blackboard.draft;
  const fix = blackboard.fix;

  if (!draft || !fix) {
    throw new Error('Cannot submit PR: both FixContext and PrDraftContext are required');
  }

  if (!blackboard.verification?.passed && !options.force) {
    throw new Error(
      'Cannot submit PR: verification checks did not pass (pass force: true to override)',
    );
  }

  let nextBlackboard = blackboard;
  let issueNumber =
    blackboard.issueDraft?.issueNumber ??
    blackboard.hunter?.hypotheses.find((h) => h.id === fix.hypothesisId)
      ?.sourceIssueNumber;
  let issueUrl = blackboard.issueDraft?.publishedUrl;

  const shouldSignoff = options.signoff ?? Boolean(options.policy?.requiresDCO);
  const branchName = draft.headBranch || fix.branchName;
  let commitMessage = draft.commitMessage;
  if (issueNumber && !commitMessage.includes(`#${issueNumber}`)) {
    commitMessage = `${commitMessage} (#${issueNumber})`;
  }

  // Phase 1: Issue creation -> Fixes #N injection
  if (
    !options.skipIssueCreation &&
    !issueNumber &&
    blackboard.issueDraft
  ) {
    if (options.dryRun) {
      issueNumber = 0;
    } else {
      if (!options.github || !options.github.isAuthenticated) {
        throw new Error(
          'Phase 1 Issue creation requires an authenticated GitHubService (GITHUB_TOKEN)',
        );
      }

      const createdIssue = await options.github.withAuthFallback(async (client) => {
        const { data } = await client.rest.issues.create({
          owner: blackboard.repo.owner,
          repo: blackboard.repo.name,
          title: blackboard.issueDraft!.title,
          body: blackboard.issueDraft!.body,
          labels: blackboard.issueDraft!.labels,
        });
        return data;
      });

      issueNumber = createdIssue.number;
      issueUrl = createdIssue.html_url;
      options.onLog?.(`Phase 1 complete: Created GitHub Issue #${issueNumber} (${issueUrl})`, 'success');

      nextBlackboard = setBlackboardSection(nextBlackboard, 'issueDraft', {
        ...nextBlackboard.issueDraft!,
        issueNumber,
        publishedUrl: issueUrl,
      });
    }
  }

  const updatedPrBody =
    issueNumber && issueNumber > 0
      ? injectFixesReference(draft.body, issueNumber)
      : draft.body;

  nextBlackboard = setBlackboardSection(nextBlackboard, 'draft', {
    ...draft,
    body: updatedPrBody,
    commitMessage,
  });

  if (options.dryRun) {
    return {
      submitted: false,
      dryRun: true,
      issueNumber: issueNumber && issueNumber > 0 ? issueNumber : undefined,
      issueUrl,
      branchName,
      commitMessage,
      signedOff: shouldSignoff,
      blackboard: nextBlackboard,
    };
  }

  if (!options.github || !options.github.isAuthenticated) {
    throw new Error(
      'Phase 2 PR creation requires an authenticated GitHubService (GITHUB_TOKEN)',
    );
  }

  const selectedHyp = nextBlackboard.hunter?.hypotheses.find(
    (h) => h.id === fix.hypothesisId,
  );

  // Phase 2: Branch, DCO --signoff commit, fork/push, PR creation
  const git = options.gitFactory ? options.gitFactory(repoDir) : simpleGit(repoDir);

  await git.addConfig('user.name', 'Spot Bot').catch(() => undefined);
  await git.addConfig('user.email', 'spot@autoharness.local').catch(() => undefined);

  const branches = await git.branchLocal();
  if (branches.all.includes(branchName)) {
    await git.checkout(branchName);
  } else {
    await git.checkoutLocalBranch(branchName);
  }

  const candidateStageFiles = [...draft.changedFiles];
  if (selectedHyp?.probeFilePath) {
    const relProbe = path.relative(repoDir, path.resolve(repoDir, selectedHyp.probeFilePath));
    if (relProbe && !relProbe.startsWith('..') && !candidateStageFiles.includes(relProbe)) {
      candidateStageFiles.push(relProbe);
    }
  }

  const filesToStage: string[] = [];
  for (const relFile of candidateStageFiles) {
    try {
      await fs.access(path.resolve(repoDir, relFile));
      filesToStage.push(relFile);
    } catch {
      // Skip files that no longer exist on disk.
    }
  }

  if (filesToStage.length > 0) {
    await git.add(filesToStage);
  } else {
    await git.add('.');
  }

  const commitArgs = ['commit'];
  if (shouldSignoff) {
    commitArgs.push('--signoff');
  }
  commitArgs.push('-m', commitMessage);
  await execFileAsync('git', commitArgs, { cwd: repoDir });

  // Fork and push to fork remote with token auth if available.
  let headSpec = branchName;
  let pushRemote = 'origin';
  const authToken = options.github.getAuthToken?.() ?? process.env.GITHUB_TOKEN;
  const authedRemoteUrl = (remoteOwner: string, remoteRepo: string) =>
    authToken && authToken.trim().length > 0
      ? `https://x-access-token:${authToken.trim()}@github.com/${remoteOwner}/${remoteRepo}.git`
      : `https://github.com/${remoteOwner}/${remoteRepo}.git`;

  try {
    const fork = await options.github.forkRepo(
      blackboard.repo.owner,
      blackboard.repo.name,
    );
    const forkRemote = options.forkRemoteName ?? 'spot-fork';
    const forkPushUrl = authedRemoteUrl(fork.owner, fork.repo);
    const remotes = await git.getRemotes();
    if (!remotes.some((r) => r.name === forkRemote)) {
      await git.addRemote(forkRemote, forkPushUrl);
    } else {
      await git.remote(['set-url', forkRemote, forkPushUrl]);
    }
    pushRemote = forkRemote;
    headSpec = `${fork.owner}:${branchName}`;
  } catch {
    // Fallback to origin if repo belongs to authenticated user or fork fails.
    pushRemote = 'origin';
    headSpec = branchName;
  }

  options.onLog?.(`Pushing branch ${branchName} to ${pushRemote}...`);
  await git.push(['-u', pushRemote, branchName]);

  const createdPr = await options.github.withAuthFallback(async (client) => {
    const { data } = await client.rest.pulls.create({
      owner: blackboard.repo.owner,
      repo: blackboard.repo.name,
      title: nextBlackboard.draft!.title,
      body: updatedPrBody,
      head: headSpec,
      base: draft.baseBranch,
      draft: options.draftPr,
    });
    return data;
  });
  options.onLog?.(`Phase 2 complete: Opened Pull Request #${createdPr.number} (${createdPr.html_url})`, 'success');

  nextBlackboard = setBlackboardSection(nextBlackboard, 'draft', {
    ...nextBlackboard.draft!,
    state: options.draftPr ? 'draft' : 'open',
    prNumber: createdPr.number,
    prUrl: createdPr.html_url,
  });

  if (options.memory && fix.patchId) {
    await options.memory.saveProposal({
      id: fix.patchId,
      repo: blackboard.repo.fullName,
      title: nextBlackboard.draft!.title,
      severity: selectedHyp?.severity ?? 'medium',
      status: 'submitted',
      hypothesisSummary:
        nextBlackboard.localization?.rootCause ?? selectedHyp?.description ?? '',
      issueTitle: nextBlackboard.issueDraft?.title,
      issueBody: nextBlackboard.issueDraft?.body,
      prTitle: nextBlackboard.draft!.title,
      prBody: updatedPrBody,
      diff: fix.diff,
      reproOutput: nextBlackboard.evaluator?.verdicts[0]?.reproOutput,
      changedFiles: draft.changedFiles,
    });
  }

  return {
    submitted: true,
    dryRun: false,
    issueNumber: issueNumber && issueNumber > 0 ? issueNumber : undefined,
    issueUrl,
    prNumber: createdPr.number,
    prUrl: createdPr.html_url,
    branchName,
    commitMessage,
    signedOff: shouldSignoff,
    blackboard: nextBlackboard,
  };
}
