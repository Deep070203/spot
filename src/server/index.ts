import 'dotenv/config';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import type { Server } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Request, type Response } from 'express';
import { z } from 'zod';
import {
  DEFAULT_META_MODEL,
  type TaskBlackboard,
} from '../orchestrator/blackboard.js';
import type { HumanGateDecision } from '../orchestrator/drafting.js';
import {
  PipelineEngine,
  type PipelineLogEvent,
} from '../orchestrator/engine.js';
import { StateManager, type IssueState } from '../orchestrator/state.js';
import {
  BehavioralMemory,
  DEFAULT_GLOBAL_RULES,
} from '../utils/memory.js';

export const MAX_SSE_REPLAY_EVENTS = 500;

export interface SseEventRecord {
  id: number;
  type: string;
  timestamp: string;
  data: unknown;
}

export interface PendingGateInfo {
  gate: 'finding' | 'final';
  summary: string;
  requiresCLA: boolean;
  requestedAt: string;
  title: string;
  repo: string;
}

interface PendingGateDeferred extends PendingGateInfo {
  resolve: (decision: HumanGateDecision) => void;
}

export interface ControlCenterOptions {
  memory?: BehavioralMemory;
  publicDir?: string;
  engineFactory?: (
    stateManager: StateManager,
    onLog: (event: PipelineLogEvent) => void,
    gateHandler: (
      gate: 'finding' | 'final',
      summary: string,
      blackboard: TaskBlackboard,
    ) => Promise<HumanGateDecision>,
  ) => PipelineEngine;
}

const RunRequestSchema = z.object({
  repo: z.string().min(1),
  issueNumber: z.coerce.number().int().positive().optional(),
  publish: z.boolean().optional().default(false),
  dryRun: z.boolean().optional(),
  autoApprove: z.boolean().optional().default(false),
  stopOnFirstConfirmed: z.boolean().optional(),
  smokeCommand: z.string().optional(),
});

const GateRequestSchema = z.object({
  approved: z.boolean(),
  gate: z.enum(['finding', 'final']).optional(),
  reason: z.string().optional(),
  notes: z.string().optional(),
  claAcknowledged: z.boolean().optional(),
});

const AddRuleRequestSchema = z.object({
  repo: z.string().min(1),
  category: z
    .enum(['pitfall', 'convention', 'pattern', 'false_positive', 'review'])
    .default('convention'),
  rule: z.string().min(1),
  rationale: z.string().optional(),
  tags: z.array(z.string()).default([]),
});

function resolveDefaultPublicDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // Works from src/server/index.ts and dist/src/server/index.js
  const direct = path.resolve(here, '..', '..', 'public');
  if (existsSync(direct)) {
    return direct;
  }
  return path.resolve(here, '..', '..', '..', 'public');
}

export function createControlCenterApp(options: ControlCenterOptions = {}) {
  const app = express();
  const memory = options.memory ?? new BehavioralMemory();
  const publicDir = options.publicDir ?? resolveDefaultPublicDir();
  const stateManager = new StateManager();

  const sseClients = new Set<Response>();
  const eventHistory: SseEventRecord[] = [];
  let nextEventId = 1;

  let isRunning = false;
  let activeIssueId: string | null = null;
  let currentBlackboard: TaskBlackboard | null = null;
  let pendingGate: PendingGateDeferred | null = null;
  let lastRunError: string | null = null;

  function broadcastEvent(type: string, data: unknown): SseEventRecord {
    const record: SseEventRecord = {
      id: nextEventId++,
      type,
      timestamp: new Date().toISOString(),
      data,
    };

    eventHistory.push(record);
    if (eventHistory.length > MAX_SSE_REPLAY_EVENTS) {
      eventHistory.splice(0, eventHistory.length - MAX_SSE_REPLAY_EVENTS);
    }

    const payload = `id: ${record.id}\nevent: ${record.type}\ndata: ${JSON.stringify(record)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(payload);
      } catch {
        sseClients.delete(client);
      }
    }

    return record;
  }

  stateManager.subscribe((event) => {
    broadcastEvent('state', {
      eventType: event.type,
      issueId: event.issueId,
      previousStage: event.previousStage,
      state: event.state,
    });
  });

  function buildStatusSnapshot() {
    const activeState: IssueState | undefined = activeIssueId
      ? stateManager.get(activeIssueId)
      : stateManager.list().at(-1);

    return {
      running: isRunning,
      model: process.env.META_MODEL ?? DEFAULT_META_MODEL,
      activeIssueId,
      state: activeState ?? null,
      pendingGate: pendingGate
        ? {
            gate: pendingGate.gate,
            summary: pendingGate.summary,
            requiresCLA: pendingGate.requiresCLA,
            requestedAt: pendingGate.requestedAt,
            title: pendingGate.title,
            repo: pendingGate.repo,
          }
        : null,
      blackboard: currentBlackboard,
      lastError: lastRunError,
      bufferedEvents: eventHistory.length,
    };
  }

  app.use(express.json({ limit: '2mb' }));
  app.use(express.static(publicDir));

  app.get('/api/events', (req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const lastIdHeader = req.header('last-event-id');
    const lastId = lastIdHeader ? Number.parseInt(lastIdHeader, 10) : 0;

    for (const ev of eventHistory) {
      if (!Number.isNaN(lastId) && lastId > 0 && ev.id <= lastId) {
        continue;
      }
      res.write(`id: ${ev.id}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
    }

    res.write(
      `event: status\ndata: ${JSON.stringify({ id: 0, type: 'status', timestamp: new Date().toISOString(), data: buildStatusSnapshot() })}\n\n`,
    );

    sseClients.add(res);
    const heartbeat = setInterval(() => {
      try {
        res.write(': heartbeat\n\n');
      } catch {
        clearInterval(heartbeat);
        sseClients.delete(res);
      }
    }, 20_000);

    req.on('close', () => {
      clearInterval(heartbeat);
      sseClients.delete(res);
    });
  });

  app.get('/api/status', (_req: Request, res: Response) => {
    res.json(buildStatusSnapshot());
  });

  app.post('/api/run', (req: Request, res: Response) => {
    if (isRunning) {
      res.status(409).json({
        error: 'A pipeline run is already in progress. Reset or wait for completion.',
      });
      return;
    }

    const parsed = RunRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'Invalid run request payload',
        details: parsed.error.flatten(),
      });
      return;
    }

    const runInput = parsed.data;
    isRunning = true;
    lastRunError = null;
    currentBlackboard = null;
    pendingGate = null;

    const onLog = (logEvent: PipelineLogEvent) => {
      if (logEvent.issueId) {
        activeIssueId = logEvent.issueId;
      }
      broadcastEvent('log', logEvent);
    };

    const gateHandler = async (
      gate: 'finding' | 'final',
      summary: string,
      blackboard: TaskBlackboard,
    ): Promise<HumanGateDecision> => {
      currentBlackboard = blackboard;
      const requiresCLA =
        gate === 'final' &&
        Boolean(
          blackboard.draft?.checklist.some((c) =>
            c.item.toLowerCase().includes('cla'),
          ),
        );
      const selectedId = blackboard.evaluator?.selectedHypothesisId;
      const hyp = blackboard.hunter?.hypotheses.find((h) => h.id === selectedId);

      if (runInput.autoApprove && !requiresCLA) {
        broadcastEvent('log', {
          timestamp: new Date().toISOString(),
          level: 'info',
          stage: `${gate}_gate`,
          message: `Auto-approved ${gate} gate`,
          issueId: activeIssueId ?? undefined,
        });
        return { approved: true, autoApproved: true };
      }

      return new Promise<HumanGateDecision>((resolve) => {
        pendingGate = {
          gate,
          summary,
          requiresCLA,
          requestedAt: new Date().toISOString(),
          title: hyp?.title ?? blackboard.draft?.title ?? blackboard.repo.fullName,
          repo: blackboard.repo.fullName,
          resolve,
        };
        broadcastEvent('gate', {
          gate,
          summary,
          requiresCLA,
          requestedAt: pendingGate.requestedAt,
          title: pendingGate.title,
          repo: pendingGate.repo,
          blackboard,
        });
      });
    };

    const engine = options.engineFactory
      ? options.engineFactory(stateManager, onLog, gateHandler)
      : new PipelineEngine({
          memory,
          stateManager,
          onLog,
          gateOptions: { gateHandler },
        });

    broadcastEvent('log', {
      timestamp: new Date().toISOString(),
      level: 'info',
      stage: 'queued',
      message: `Queued ${runInput.issueNumber ? `issue #${runInput.issueNumber}` : 'autonomous hunt'} on ${runInput.repo}`,
    });

    void engine
      .run({
        repo: runInput.repo,
        issueNumber: runInput.issueNumber,
        publish: runInput.publish,
        dryRun: runInput.dryRun ?? !runInput.publish,
        autoApprove: runInput.autoApprove,
        stopOnFirstConfirmed: runInput.stopOnFirstConfirmed,
        smokeCommand: runInput.smokeCommand,
      })
      .then((result) => {
        activeIssueId = result.issueId;
        currentBlackboard = result.blackboard;
        broadcastEvent('complete', {
          mode: result.mode,
          status: result.status,
          submitted: result.submitted,
          issueNumber: result.issueNumber,
          prNumber: result.prNumber,
          prUrl: result.prUrl,
          reason: result.reason,
          blackboard: result.blackboard,
        });
      })
      .catch((error) => {
        lastRunError = error instanceof Error ? error.message : String(error);
        broadcastEvent('log', {
          timestamp: new Date().toISOString(),
          level: 'error',
          stage: 'failed',
          message: lastRunError,
          issueId: activeIssueId ?? undefined,
        });
      })
      .finally(() => {
        isRunning = false;
        pendingGate = null;
        broadcastEvent('status', buildStatusSnapshot());
      });

    res.status(202).json({
      accepted: true,
      repo: runInput.repo,
      issueNumber: runInput.issueNumber ?? null,
    });
  });

  app.post('/api/gate', (req: Request, res: Response) => {
    if (!pendingGate) {
      res.status(404).json({ error: 'No pending human review gate.' });
      return;
    }

    const parsed = GateRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'Invalid gate decision payload',
        details: parsed.error.flatten(),
      });
      return;
    }

    const { approved, reason, notes, claAcknowledged } = parsed.data;
    if (approved && pendingGate.requiresCLA && !claAcknowledged) {
      res.status(400).json({
        error: 'CLA acknowledgement checkbox must be confirmed before approving this PR.',
      });
      return;
    }

    const currentGate = pendingGate;
    pendingGate = null;

    const trimmedNotes = notes?.trim();
    currentGate.resolve({
      approved,
      claAcknowledged,
      notes: trimmedNotes || undefined,
      reason:
        reason ??
        (trimmedNotes ||
          (approved
            ? `Approved ${currentGate.gate} gate from Control Center`
            : `Rejected ${currentGate.gate} gate from Control Center`)),
    });

    broadcastEvent('gate_resolved', {
      gate: currentGate.gate,
      approved,
      claAcknowledged: Boolean(claAcknowledged),
    });

    res.json({
      resolved: true,
      gate: currentGate.gate,
      approved,
    });
  });

  app.post('/api/reset', (_req: Request, res: Response) => {
    if (pendingGate) {
      pendingGate.resolve({
        approved: false,
        reason: 'Pipeline reset from Control Center',
      });
      pendingGate = null;
    }
    isRunning = false;
    activeIssueId = null;
    currentBlackboard = null;
    lastRunError = null;
    broadcastEvent('reset', buildStatusSnapshot());
    res.json({ reset: true, status: buildStatusSnapshot() });
  });

  app.get('/api/rules', async (req: Request, res: Response) => {
    const repoParam = typeof req.query.repo === 'string' ? req.query.repo : undefined;
    const reposRoot = path.join(memory.baseDir, 'repos');
    const knownRepos: string[] = [];

    try {
      const entries = await fs.readdir(reposRoot, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        try {
          const raw = await fs.readFile(
            path.join(reposRoot, entry.name, 'memory.json'),
            'utf8',
          );
          const parsed = JSON.parse(raw) as { repo?: string };
          if (parsed.repo) knownRepos.push(parsed.repo);
        } catch {
          // Ignore malformed/incomplete dir.
        }
      }
    } catch {
      // No repos dir yet.
    }

    const targetRepo = repoParam || currentBlackboard?.repo.fullName || knownRepos[0];
    const repoMemory = targetRepo
      ? await memory.loadRepoMemory(targetRepo)
      : null;

    res.json({
      globalRules: [...DEFAULT_GLOBAL_RULES],
      repo: targetRepo ?? null,
      knownRepos,
      repoMemory,
    });
  });

  app.post('/api/rules', async (req: Request, res: Response) => {
    const parsed = AddRuleRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'Invalid rule payload',
        details: parsed.error.flatten(),
      });
      return;
    }

    const updated = await memory.addRule(parsed.data.repo, {
      category: parsed.data.category,
      rule: parsed.data.rule,
      rationale: parsed.data.rationale,
      tags: parsed.data.tags,
      confidence: 0.9,
      source: 'control-center',
    });

    res.status(201).json({ repoMemory: updated });
  });

  app.get('/api/proposals', async (req: Request, res: Response) => {
    const repoParam = typeof req.query.repo === 'string' ? req.query.repo : undefined;
    const proposals = await memory.listProposals(repoParam);
    res.json({
      maxItems: memory.maxProposals,
      count: proposals.length,
      proposals,
    });
  });

  app.get('/api/proposals/:owner/:repo/:id', async (req: Request, res: Response) => {
    const owner = String(req.params.owner ?? '');
    const repo = String(req.params.repo ?? '');
    const id = String(req.params.id ?? '');
    const repoSlug = `${owner}/${repo}`;

    const proposal = await memory.getProposal(id);
    if (!proposal || proposal.repo.toLowerCase() !== repoSlug.toLowerCase()) {
      res.status(404).json({
        error: `Proposal "${id}" for "${repoSlug}" not found in vault.`,
      });
      return;
    }

    res.json({ proposal });
  });

  return { app, memory, stateManager };
}

export function startServer(
  port = Number.parseInt(process.env.PORT ?? '3000', 10),
  options: ControlCenterOptions = {},
): Promise<{ server: Server; port: number }> {
  const { app } = createControlCenterApp(options);
  return new Promise((resolve) => {
    const server = app.listen(port, () => {
      const addr = server.address();
      const boundPort = typeof addr === 'object' && addr ? addr.port : port;
      console.log(`Spot Control Center listening on http://localhost:${boundPort}`);
      resolve({ server, port: boundPort });
    });
  });
}

const isDirectEntry =
  process.argv[1] &&
  import.meta.url === new URL(`file://${process.argv[1]}`).href;

if (isDirectEntry) {
  void startServer();
}
