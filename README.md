

# Spot

**Spot** is an autonomous, proof-first bug finder, independent evaluator, surgical code-fix agent, QA verifier, and two-phase GitHub Issue + PR contributor pipeline built in TypeScript (Node.js 22+, ESM) and powered by Meta's **Muse Ember** (`muse-ember-1.0`).

It ships with a CLI (`bin/pipeline.ts`), an Express 5 + Server-Sent Events (SSE) **Control Center** web dashboard, repo-isolated behavioral memory, a 30-item Proposal & Patch Vault (`.spot/`), and a `node:test` verification suite.

---

## Live Open-Source Proof

Spot autonomously hunted, reproduced, localized, fixed, verified, and shipped a real bug issue + pull request:

- **Shipped PR**: [Asymptote-Labs/agent-beacon#1421](https://github.com/Asymptote-Labs/agent-beacon/pull/1421)

### Demo Video

<!-- Replace the placeholder below with your recorded run video or GitHub asset URL -->
> _Video walkthrough of Spot finding, proving, fixing, and shipping the issue above on Youtube._

https://youtu.be/gw6hnRcqQ10
---

## What Spot Does

Spot enforces a **proof-first invariant**: it never proposes a patch without a concrete, dynamically re-executed failing reproduction probe against real repository code (no mock stand-ins, no environmental/401/403 noise, and no unreachable dead code).

### Pipeline Modes

1. **Mode 1 — Targeted Issue Resolution (`-r <repo> -i <issueNumber>`)**
   - Ingests/clones the repo (`DEFAULT_PRS_DIR`, defaulting to `/Users/deepshah/Downloads/PRs/<repo>` or `AUTOHARNESS_REPOS_DIR`).
   - Recalls repo-isolated behavioral memory (`.spot/repos/<slug>/`).
   - Analyzes the target GitHub issue locally (`analyzeIssueLocally`) and proves reproduction (`reproduceCandidateLocally`).
   - Deduplicates against probe history, the Proposal Vault, recent commits, and open PRs.
   - Localizes root cause, applies a surgical fix (`CodeFixAgent`) while protecting the probe (`preserveProbe()`), verifies both the probe and regression/smoke checks, drafts the PR, pauses at the Final Human Gate, and submits.

2. **Mode 2 — Autonomous Bug Hunt (`-r <repo>`)**
   - **Ground & Hunt (`BugHunterAgent`)**: Runs baseline/smoke checks, scopes monorepos via `git ls-files -z` + package manifest clustering (`package.json`, `go.mod`, `Cargo.toml`, `pyproject.toml`), ranks files by AST bug-pattern mining + git churn + high-signal keywords, and runs up to 4 audit rounds across 13 bug archetypes with a 1-retry probe feedback loop (stopping early after the first confirmed bug by default, or running all 4 rounds with `--all-rounds`).
   - **Evaluate (`BugEvaluatorAgent`)**: Independently re-executes `probeCommand`, rejects mock stand-ins / environmental errors (`401`/`403`/network/compile errors), checks `git grep` upstream callers + static reachability, and requires a skeptical Principal Architect LLM verdict with `confidence >= 0.7`.
   - **Finding Gate**: Human approval checkpoint before spending localization/fix cycles.
   - **Localize -> Fix -> Verify -> Draft -> Vault -> Final Gate -> Submit**: Localizes root cause, patches the bug, verifies the probe now exits `0` alongside typecheck/suite checks, drafts both a GitHub Issue and PR, stores artifacts in the Proposal & Patch Vault, enforces CLA/DCO policy gates, and executes **two-phase submission** (creates Issue `#N` -> injects `Fixes #N` into the PR body -> commits with `--signoff` when DCO is required -> pushes branch/fork -> opens PR).

---

## How Muse (`muse-ember-1.0`) Is Used

Spot integrates **Muse Ember** (`muse-ember-1.0`) in two ways:

### 1. Meta Model API (OpenAI-Compatible SDK)
All core reasoning stages call `https://api.meta.ai/v1` (configured via `META_API_KEY`, `META_BASE_URL`, and `META_MODEL` in `.env`) using the `openai` SDK:
- **`BugHunterAgent`** (`src/orchestrator/hunter.ts`): 4-round batch audit across 13 bug archetypes + 1-retry probe repair loop.
- **`BugEvaluatorAgent`** (`src/orchestrator/evaluator.ts`): Skeptical Principal Architect review (`confidence >= 0.7` gate).
- **`reproduceCandidateLocally`** (`src/orchestrator/reproduce.ts`): Generates reproduction probes for targeted GitHub issues.
- **`runLocalization`** (`src/orchestrator/localize.ts`): Pinpoints root cause files, line ranges, symbols, and call chains.
- **`ToolLoopAgent.runWithMuse`** (`src/orchestrator/codefix.ts`): 35-turn Zod-validated tool loop (`read_file`, `write_file`, `edit_file`, `search_repo`, `run_command`, `finish_fix`).
- **`drafting.ts` & `BehavioralMemory.distillReviewFeedback()`**: Drafts GitHub Issues/PRs and distills human gate feedback or PR review comments into durable repo rules.

### 2. Meta Muse Code CLI (`muse`) for CodeFix
`CodeFixAgent` (`src/orchestrator/codefix.ts`) optionally delegates code fixing to Meta's headless **Muse Code CLI** (`https://dev.meta.ai/products/muse-code`):

1. Install the `muse` CLI:
   ```bash
   curl -fsSL https://dev.meta.ai/install.sh | bash
   ```
2. Enable it in `.env`:
   ```env
   META_API_KEY=your_meta_api_key
   META_MODEL=muse-ember-1.0
   USE_MUSE=1
   MUSE_PATH=muse
   ```
3. When `USE_MUSE=1` (or `options.useMuse: true`), Spot writes the localized prompt to a temporary file and runs:
   ```bash
   muse exec --model muse-ember-1.0 --trust-workspace --disable-approval --prompt-file <tmpfile>
   ```
   If `muse` fails or makes no source edits outside the reproduction probe, `CodeFixAgent` automatically falls back to `ToolLoopAgent.runWithMuse` and still enforces the `preserveProbe()` guardrail.

---

## Setup & Usage

### Prerequisites
- **Node.js** `>= 22.0.0` (ESM)
- **git**
- **Meta API Key** (`META_API_KEY` from [dev.meta.ai](https://dev.meta.ai))
- **GitHub Token** (`GITHUB_TOKEN`) — optional for public read-only queries (automatic 401 unauthenticated fallback), required for creating Issues, forks, and PRs.

### Installation
```bash
npm install
cp .env.example .env
# Fill in GITHUB_TOKEN and META_API_KEY in .env
npm run typecheck
npm run build
```

### CLI Usage
```bash
# Autonomous hunt on a GitHub repo (dry-run by default)
npx tsx bin/pipeline.ts -r owner/repo

# Targeted GitHub issue resolution (Mode 1)
npx tsx bin/pipeline.ts -r owner/repo -i 42

# Publish Issue + PR to GitHub when human gates approve
npx tsx bin/pipeline.ts -r owner/repo -p

# Run on a local directory with a custom smoke command and exhaustive 4-round hunt
npx tsx bin/pipeline.ts -r /path/to/repo -s "npm test" --all-rounds

# Auto-approve non-CLA gates
npx tsx bin/pipeline.ts -r owner/repo -y

# After `npm run build`
npm start -- -r owner/repo
```

CLI options (`bin/pipeline.ts`):
- `-r, --repo <target>`: GitHub `owner/repo`, GitHub URL, or local directory path
- `-i, --issue <number>`: Target GitHub issue number (Mode 1); omit for Mode 2 hunt
- `-p, --publish`: Publish Issue + PR to GitHub (default is dry-run)
- `-s, --smoke <command>`: Custom smoke/regression test command
- `-y, --yes`: Auto-approve non-CLA human gates
- `--all-rounds`: Run all 4 audit rounds instead of stopping on the first confirmed bug
- `-h, --help`: Show help

### Express 5 Web Control Center
```bash
npm run build
npm run ui
# Open http://localhost:3000
```

Dashboard capabilities:
- **Live SSE Stream (`/api/events`)**: Real-time logs and state transitions with a 500-event replay buffer and `Last-Event-ID` support.
- **Launch Bar & Quick-Select Chips**: Start Mode 1 (issue) or Mode 2 (hunt) runs via `POST /api/run`.
- **6-Stage Stepper**: `Ingest & Recall` -> `Ground & Hunt` -> `Evaluate & Gate` -> `Localize & Fix` -> `Verify QA` -> `Draft & Submit`.
- **Interactive Review Gates (`/api/gate`)**: Approve/reject Finding and Final gates, enforce required CLA acknowledgement checkboxes, and enter optional review notes that `PipelineEngine` distills directly into behavioral memory.
- **5-Tab Blackboard Inspector**: `Overview`, `Finding`, `Localization`, `Diff & Fix`, and `Verification & Draft`.
- **Behavioral Rules & Patch Vault Modals**: Inspect/add rules (`/api/rules`) and browse up to 30 vaulted proposals + diffs (`/api/proposals`, `/api/proposals/:owner/:repo/:id`).

### Running Tests
```bash
npm run typecheck
npm test
```

---

## Persistent Storage (`.spot/`)

Persistent state is stored locally inside the Spot repository under `.spot/` (gitignored by default, overridable via `SPOT_MEMORY_DIR`):

- `.spot/repos/<repo-slug>/memory.json` — Global rules + repo-isolated behavioral rules, conventions, and pitfalls.
- `.spot/repos/<repo-slug>/probes_history.json` — Past probe signatures and verdicts (`accepted`/`rejected`/`fixed`) to avoid repeating false positives.
- `.spot/repos/<repo-slug>/environment.json` — Detected language, package manager, build/test commands.
- `.spot/proposals.json` & `.spot/proposals/<id>/` — 30-item capped Proposal & Patch Vault (`proposal.json`, `patch.diff`, `repro.txt`).

---

## Current Limitations

- **One winning bug per pipeline run**: By default, `BugHunterAgent` stops after confirming its first reproducible bug (`stopOnFirstConfirmed: true`), and `BugEvaluatorAgent` selects a single highest-confidence hypothesis for localization and fixing. Use `--all-rounds` to audit all 4 rounds before evaluation.
- **Supported toolchains**: Probe generation and static heuristics currently target **Python** (`python3 -P` / `PYTHONSAFEPATH=1`), **TypeScript** (`tsx`), **JavaScript** (`node`), **Go** (`go test`), and **Rust** (`cargo test`).
- **Large-repository verification tradeoff**: On repositories with `> 50` tracked files (without a custom `-s` / `smokeCommand`), baseline and post-fix verification skip full test/typecheck suites in favor of fast toolchain smoke checks (`node -e`, `go list -m`, `cargo metadata`), so maintainers' full CI remains the final authority on large codebases.
- **Monorepo scoping**: When a repository has `>= 2` subpackages or `>= 2500` tracked files, `selectHuntScope` narrows the hunt to the single highest-churn package directory.
- **Static & environmental boundaries**: Static reachability and AST pattern mining are heuristic rather than whole-program compiler call-graph analyses. Bugs that require live databases, external APIs, or authenticated third-party services (`401`/`403`/`ECONNREFUSED`) are filtered out as environmental failures.
- **Muse Code CLI scope**: `USE_MUSE=1` delegates the `CodeFixAgent` stage to the `muse` CLI binary; Hunter, Evaluator, Localization, Reproduction, and Drafting still call the Meta Model API directly.
- **Single active run in Web UI**: The Control Center server tracks one active pipeline run in memory at a time (`409` on concurrent `POST /api/run`), and remote PR submission requires a valid `GITHUB_TOKEN` with fork/PR permissions.
