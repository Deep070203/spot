import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { createControlCenterApp } from '../src/server/index.js';
import { BehavioralMemory } from '../src/utils/memory.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(async () => {
  await Promise.all(
    tempDirs.map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe('Phase 8: Express 5 Control Center API & SSE', () => {
  it('serves status, rules, proposals, proposal detail, reset, and SSE events', async () => {
    const memDir = await makeTempDir('spot-server-mem-');
    const memory = new BehavioralMemory({ baseDir: memDir });

    await memory.saveProposal({
      id: 'vault-1',
      repo: 'expressjs/express',
      title: 'Fix router edge case',
      severity: 'high',
      status: 'verified',
      hypothesisSummary: 'Handles trailing slash safely',
      diff: '--- a/r.js\n+++ b/r.js\n',
      changedFiles: ['lib/router.js'],
    });

    const { app } = createControlCenterApp({ memory });
    const server = await new Promise<import('node:http').Server>((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });

    try {
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      const statusRes = await fetch(`${baseUrl}/api/status`);
      assert.equal(statusRes.status, 200);
      const statusJson = (await statusRes.json()) as {
        running: boolean;
        model: string;
      };
      assert.equal(statusJson.running, false);
      assert.equal(statusJson.model, 'muse-ember-1.0');

      const postRuleRes = await fetch(`${baseUrl}/api/rules`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          repo: 'expressjs/express',
          category: 'convention',
          rule: 'Always keep middleware signature 3 or 4 args',
        }),
      });
      assert.equal(postRuleRes.status, 201);

      const rulesRes = await fetch(
        `${baseUrl}/api/rules?repo=${encodeURIComponent('expressjs/express')}`,
      );
      assert.equal(rulesRes.status, 200);
      const rulesJson = (await rulesRes.json()) as {
        globalRules: string[];
        repoMemory: { rules: Array<{ rule: string }> };
      };
      assert.ok(rulesJson.globalRules.length >= 5);
      assert.equal(
        rulesJson.repoMemory.rules[0]?.rule,
        'Always keep middleware signature 3 or 4 args',
      );

      const proposalsRes = await fetch(`${baseUrl}/api/proposals`);
      assert.equal(proposalsRes.status, 200);
      const proposalsJson = (await proposalsRes.json()) as {
        count: number;
        proposals: Array<{ id: string }>;
      };
      assert.equal(proposalsJson.count, 1);

      const detailRes = await fetch(
        `${baseUrl}/api/proposals/expressjs/express/vault-1`,
      );
      assert.equal(detailRes.status, 200);
      const detailJson = (await detailRes.json()) as {
        proposal: { id: string; title: string };
      };
      assert.equal(detailJson.proposal.title, 'Fix router edge case');

      // Verify SSE endpoint streams initial status event
      const controller = new AbortController();
      const sseRes = await fetch(`${baseUrl}/api/events`, {
        signal: controller.signal,
      });
      assert.equal(sseRes.status, 200);
      assert.match(
        sseRes.headers.get('content-type') ?? '',
        /text\/event-stream/,
      );
      const reader = sseRes.body?.getReader();
      assert.ok(reader);
      const { value } = await reader.read();
      const chunk = new TextDecoder().decode(value);
      assert.match(chunk, /event: status/);
      controller.abort();

      const resetRes = await fetch(`${baseUrl}/api/reset`, { method: 'POST' });
      assert.equal(resetRes.status, 200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
