const STAGE_TO_STEP = {
  queued: 0,
  ingesting: 0,
  memory_recall: 0,
  grounding: 1,
  hunting: 1,
  evaluating: 2,
  finding_gate: 2,
  localizing: 3,
  fixing: 3,
  verifying: 4,
  drafting_issue: 5,
  drafting_pr: 5,
  final_gate: 5,
  completed: 5,
};

const appState = {
  status: null,
  activeTab: 'overview',
  eventCount: 0,
  selectedProposalId: null,
};

const $ = (id) => document.getElementById(id);

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function appendLog(entry) {
  const container = $('log-stream');
  if (!container) return;

  const row = document.createElement('div');
  row.className = 'log-entry';
  row.dataset.level = entry.level || 'info';

  const time = new Date(entry.timestamp || Date.now()).toLocaleTimeString();
  row.innerHTML = `
    <span class="log-time">${escapeHtml(time)}</span>
    <span class="log-stage">[${escapeHtml(entry.stage || 'spot')}]</span>
    <span class="log-msg">${escapeHtml(entry.message || '')}</span>
  `;

  container.appendChild(row);
  container.scrollTop = container.scrollHeight;
  appState.eventCount += 1;
  $('event-counter').textContent = `${appState.eventCount} events`;
}

function updateStepper(stage, status) {
  const steps = document.querySelectorAll('.stepper .step');
  const activeIdx =
    stage && stage in STAGE_TO_STEP ? STAGE_TO_STEP[stage] : -1;

  steps.forEach((stepEl, idx) => {
    if (status === 'completed') {
      stepEl.dataset.status = 'done';
      return;
    }
    if ((status === 'failed' || status === 'rejected') && idx === activeIdx) {
      stepEl.dataset.status = 'error';
      return;
    }
    if (activeIdx === -1) {
      delete stepEl.dataset.status;
    } else if (idx < activeIdx) {
      stepEl.dataset.status = 'done';
    } else if (idx === activeIdx) {
      stepEl.dataset.status = 'active';
    } else {
      delete stepEl.dataset.status;
    }
  });
}

function renderGateBanner(gate) {
  const banner = $('gate-banner');
  if (!gate) {
    banner.hidden = true;
    return;
  }

  banner.hidden = false;
  $('gate-badge').textContent =
    gate.gate === 'finding'
      ? 'FINDING REVIEW GATE'
      : 'FINAL SUBMISSION GATE';
  $('gate-title').textContent = `${gate.title} (${gate.repo})`;
  $('gate-summary').textContent = gate.summary;

  const claBox = $('cla-warning');
  const claCheck = $('cla-checkbox');
  const approveBtn = $('gate-approve-btn');

  if (gate.requiresCLA) {
    claBox.hidden = false;
    claCheck.checked = false;
    approveBtn.disabled = true;
  } else {
    claBox.hidden = true;
    claCheck.checked = false;
    approveBtn.disabled = false;
  }
}

function renderInspector() {
  const body = $('inspector-body');
  const bb = appState.status?.blackboard;
  const st = appState.status?.state;

  if (!bb && !st) {
    body.innerHTML =
      '<p class="muted">No active blackboard state yet. Select a repository chip or enter a repo and click <strong>Run Pipeline</strong>.</p>';
    return;
  }

  switch (appState.activeTab) {
    case 'overview': {
      body.innerHTML = `
        <div class="card">
          <h3>Run State</h3>
          <div><strong>Repository:</strong> ${escapeHtml(bb?.repo?.fullName || st?.repo || '—')}</div>
          <div><strong>Stage:</strong> ${escapeHtml(st?.stage || 'idle')} (${escapeHtml(st?.status || 'idle')})</div>
          <div><strong>Model:</strong> ${escapeHtml(bb?.model?.model || appState.status?.model || 'muse-ember-1.0')}</div>
          ${st?.error ? `<div style="color:var(--danger);margin-top:6px;"><strong>Error:</strong> ${escapeHtml(st.error)}</div>` : ''}
        </div>
        ${
          bb?.grounding
            ? `<div class="card">
                <h3>Grounding Summary</h3>
                <div>${escapeHtml(bb.grounding.architectureSummary)}</div>
                <div class="muted">Baseline build=${String(bb.grounding.baseline.buildPassed ?? 'n/a')} · tests=${String(bb.grounding.baseline.testsPassed ?? 'n/a')}</div>
              </div>`
            : ''
        }
      `;
      break;
    }
    case 'finding': {
      const hyps = bb?.hunter?.hypotheses ?? [];
      const verdicts = bb?.evaluator?.verdicts ?? [];
      body.innerHTML = hyps.length
        ? hyps
            .map((h) => {
              const v = verdicts.find((item) => item.hypothesisId === h.id);
              return `
                <div class="card">
                  <h3>${escapeHtml(h.title)} [${escapeHtml(h.severity.toUpperCase())}]</h3>
                  <div>${escapeHtml(h.description)}</div>
                  <div class="muted">Files: ${escapeHtml(h.affectedFiles.join(', '))} · Verdict: ${v ? (v.accepted ? `ACCEPTED (${Math.round(v.confidence * 100)}%)` : `REJECTED: ${v.rejectionReason || ''}`) : 'pending'}</div>
                  ${v?.reproCommand ? `<pre class="code-block">${escapeHtml(v.reproCommand)}\n\n${escapeHtml(v.reproOutput || '')}</pre>` : ''}
                </div>
              `;
            })
            .join('')
        : '<p class="muted">No hypotheses discovered yet.</p>';
      break;
    }
    case 'localization': {
      const loc = bb?.localization;
      body.innerHTML = loc
        ? `
          <div class="card">
            <h3>Root Cause (${escapeHtml(loc.primaryFile)})</h3>
            <p>${escapeHtml(loc.rootCause)}</p>
            <div><strong>Symbols:</strong> ${escapeHtml(loc.symbols.join(', '))}</div>
            <div><strong>Call Chain:</strong> ${escapeHtml(loc.callChain.join(' -> '))}</div>
            <pre class="code-block">${escapeHtml(JSON.stringify(loc.locations, null, 2))}</pre>
          </div>
        `
        : '<p class="muted">Localization has not run yet.</p>';
      break;
    }
    case 'fix': {
      const fix = bb?.fix;
      body.innerHTML = fix
        ? `
          <div class="card">
            <h3>Fix Strategy (${escapeHtml(fix.branchName)})</h3>
            <div><strong>Strategy:</strong> ${escapeHtml(fix.strategy)}</div>
            <div><strong>Rationale:</strong> ${escapeHtml(fix.rationale)}</div>
            <pre class="code-block">${escapeHtml(fix.diff || '(no diff recorded)')}</pre>
          </div>
        `
        : '<p class="muted">No code fix applied yet.</p>';
      break;
    }
    case 'draft': {
      const ver = bb?.verification;
      const issueDraft = bb?.issueDraft;
      const prDraft = bb?.draft;
      body.innerHTML = `
        ${
          ver
            ? `<div class="card">
                <h3>QA Verification (${ver.passed ? 'PASSED' : 'FAILED'})</h3>
                <div class="muted">reproPassedAfterFix=${ver.reproPassedAfterFix} · suitePassed=${ver.suitePassed} · typecheckPassed=${ver.typecheckPassed}</div>
                <pre class="code-block">${escapeHtml(ver.checks.map((c) => `[${c.passed ? 'PASS' : 'FAIL'}] ${c.name}: ${c.command}`).join('\n'))}</pre>
              </div>`
            : ''
        }
        ${
          issueDraft
            ? `<div class="card">
                <h3>Issue Draft: ${escapeHtml(issueDraft.title)}</h3>
                <pre class="code-block">${escapeHtml(issueDraft.body)}</pre>
              </div>`
            : ''
        }
        ${
          prDraft
            ? `<div class="card">
                <h3>PR Draft: ${escapeHtml(prDraft.title)}</h3>
                <pre class="code-block">${escapeHtml(prDraft.body)}</pre>
              </div>`
            : ''
        }
        ${!ver && !issueDraft && !prDraft ? '<p class="muted">Verification and drafts are not available yet.</p>' : ''}
      `;
      break;
    }
  }
}

function applyStatus(status) {
  appState.status = status;
  if (status.model) {
    $('model-badge').textContent = status.model;
  }
  $('start-run-btn').disabled = Boolean(status.running);
  updateStepper(status.state?.stage, status.state?.status);
  renderGateBanner(status.pendingGate);
  renderInspector();
}

async function fetchStatus() {
  const res = await fetch('/api/status');
  if (res.ok) {
    applyStatus(await res.json());
  }
}

function setupSse() {
  const statusEl = $('sse-status');
  const source = new EventSource('/api/events');

  source.onopen = () => {
    statusEl.dataset.state = 'connected';
    statusEl.textContent = 'SSE: Connected';
  };

  source.onerror = () => {
    statusEl.dataset.state = 'error';
    statusEl.textContent = 'SSE: Reconnecting';
  };

  source.addEventListener('log', (ev) => {
    const parsed = JSON.parse(ev.data);
    appendLog(parsed.data);
  });

  source.addEventListener('state', (ev) => {
    const parsed = JSON.parse(ev.data);
    const st = parsed.data?.state;
    if (st) {
      appState.status = { ...(appState.status || {}), state: st };
      updateStepper(st.stage, st.status);
      renderInspector();
    }
  });

  source.addEventListener('gate', (ev) => {
    const parsed = JSON.parse(ev.data);
    const gate = parsed.data;
    appState.status = {
      ...(appState.status || {}),
      pendingGate: gate,
      blackboard: gate.blackboard || appState.status?.blackboard,
    };
    renderGateBanner(gate);
    renderInspector();
  });

  source.addEventListener('gate_resolved', () => {
    if (appState.status) {
      appState.status.pendingGate = null;
    }
    renderGateBanner(null);
  });

  source.addEventListener('status', (ev) => {
    const parsed = JSON.parse(ev.data);
    applyStatus(parsed.data);
  });

  source.addEventListener('complete', (ev) => {
    const parsed = JSON.parse(ev.data);
    const d = parsed.data;
    if (appState.status) {
      appState.status.running = false;
      appState.status.blackboard = d.blackboard;
    }
    appendLog({
      timestamp: parsed.timestamp,
      level: d.status === 'completed' ? 'success' : 'warn',
      stage: d.status,
      message: `Pipeline finished (${d.status})${d.prUrl ? ` -> ${d.prUrl}` : ''}`,
    });
    $('start-run-btn').disabled = false;
    renderInspector();
  });

  source.addEventListener('reset', (ev) => {
    const parsed = JSON.parse(ev.data);
    $('log-stream').innerHTML = '';
    appState.eventCount = 0;
    $('event-counter').textContent = '0 events';
    applyStatus(parsed.data);
  });
}

async function loadRulesModal(repoOverride) {
  const filterVal = repoOverride ?? $('rules-repo-filter').value.trim();
  const query = filterVal ? `?repo=${encodeURIComponent(filterVal)}` : '';
  const res = await fetch(`/api/rules${query}`);
  if (!res.ok) return;
  const data = await res.json();

  $('global-rules-list').innerHTML = (data.globalRules || [])
    .map((rule) => `<li>${escapeHtml(rule)}</li>`)
    .join('');

  if (data.repo && !$('rules-repo-filter').value) {
    $('rules-repo-filter').value = data.repo;
  }

  const repoRules = data.repoMemory?.rules || [];
  $('repo-rules-list').innerHTML = repoRules.length
    ? repoRules
        .map(
          (r) =>
            `<li><strong>[${escapeHtml(r.category)}]</strong> ${escapeHtml(r.rule)}</li>`,
        )
        .join('')
    : '<li class="muted">No repo-specific rules stored yet.</li>';
}

async function loadVaultModal() {
  const res = await fetch('/api/proposals');
  if (!res.ok) return;
  const data = await res.json();
  const listEl = $('vault-list');

  if (!data.proposals || data.proposals.length === 0) {
    listEl.innerHTML = '<p class="muted">No proposals saved in vault yet.</p>';
    return;
  }

  listEl.innerHTML = data.proposals
    .map(
      (p) => `
      <button type="button" class="vault-item" data-repo="${escapeHtml(p.repo)}" data-id="${escapeHtml(p.id)}">
        <div><strong>${escapeHtml(p.title)}</strong></div>
        <div class="muted">${escapeHtml(p.repo)} · ${escapeHtml(p.status)} · ${escapeHtml(p.severity)}</div>
      </button>
    `,
    )
    .join('');
}

async function loadVaultDetail(repoSlug, id) {
  const [owner, repo] = repoSlug.split('/');
  const detailEl = $('vault-detail');
  if (!owner || !repo) return;

  const res = await fetch(
    `/api/proposals/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodeURIComponent(id)}`,
  );
  if (!res.ok) {
    detailEl.innerHTML = '<p class="muted">Failed to load proposal details.</p>';
    return;
  }
  const { proposal } = await res.json();
  detailEl.innerHTML = `
    <h3>${escapeHtml(proposal.title)}</h3>
    <div class="muted">${escapeHtml(proposal.repo)} · Status: ${escapeHtml(proposal.status)} · Severity: ${escapeHtml(proposal.severity)}</div>
    <p>${escapeHtml(proposal.hypothesisSummary)}</p>
    ${proposal.issueBody ? `<h4>Issue Draft</h4><pre class="code-block">${escapeHtml(proposal.issueBody)}</pre>` : ''}
    ${proposal.prBody ? `<h4>PR Draft</h4><pre class="code-block">${escapeHtml(proposal.prBody)}</pre>` : ''}
    ${proposal.diff ? `<h4>Patch Diff</h4><pre class="code-block">${escapeHtml(proposal.diff)}</pre>` : ''}
  `;
}

function setupDialogs() {
  // Light-dismiss fallback for browsers without native closedby="any" support
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    const outside = (e, dialog) => {
      const r = dialog.getBoundingClientRect();
      return (
        e.clientX < r.left ||
        e.clientX > r.right ||
        e.clientY < r.top ||
        e.clientY > r.bottom
      );
    };
    for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
      let pressedOutside = false;
      dialog.addEventListener('pointerdown', (e) => {
        pressedOutside = outside(e, dialog);
      });
      dialog.addEventListener('pointerup', (e) => {
        if (pressedOutside && outside(e, dialog)) {
          dialog.close();
        }
      });
    }
  }

  document.querySelectorAll('[data-close-dialog]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetId = btn.getAttribute('data-close-dialog');
      $(targetId)?.close();
    });
  });

  $('open-rules-btn').addEventListener('click', async () => {
    await loadRulesModal();
    $('rules-modal').showModal();
  });

  $('refresh-rules-btn').addEventListener('click', () => {
    void loadRulesModal();
  });

  $('add-rule-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const repo =
      $('rules-repo-filter').value.trim() ||
      $('repo-input').value.trim() ||
      'local/default';
    const category = $('rule-category').value;
    const rule = $('rule-text').value.trim();
    if (!rule) return;

    const res = await fetch('/api/rules', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repo, category, rule }),
    });
    if (res.ok) {
      $('rule-text').value = '';
      await loadRulesModal(repo);
    }
  });

  $('open-vault-btn').addEventListener('click', async () => {
    await loadVaultModal();
    $('vault-modal').showModal();
  });

  $('vault-list').addEventListener('click', (ev) => {
    const btn = ev.target.closest('.vault-item');
    if (!btn) return;
    document
      .querySelectorAll('.vault-item')
      .forEach((el) => el.classList.remove('active'));
    btn.classList.add('active');
    void loadVaultDetail(btn.dataset.repo, btn.dataset.id);
  });
}

function setupInteractions() {
  document.querySelectorAll('.chip[data-repo]').forEach((chip) => {
    chip.addEventListener('click', () => {
      $('repo-input').value = chip.dataset.repo || '';
      $('repo-input').focus();
    });
  });

  document.querySelectorAll('.tabs .tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.tabs .tab').forEach((t) => {
        t.classList.remove('active');
        t.setAttribute('aria-selected', 'false');
      });
      tab.classList.add('active');
      tab.setAttribute('aria-selected', 'true');
      appState.activeTab = tab.dataset.tab || 'overview';
      renderInspector();
    });
  });

  $('run-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const repo = $('repo-input').value.trim();
    if (!repo) return;

    const issueVal = $('issue-input').value.trim();
    const smokeVal = $('smoke-input').value.trim();
    const payload = {
      repo,
      issueNumber: issueVal ? Number.parseInt(issueVal, 10) : undefined,
      smokeCommand: smokeVal || undefined,
      autoApprove: $('auto-approve-input').checked,
      publish: $('publish-input').checked,
    };

    const res = await fetch('/api/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (res.ok) {
      $('start-run-btn').disabled = true;
    } else {
      const err = await res.json().catch(() => ({}));
      appendLog({
        timestamp: new Date().toISOString(),
        level: 'error',
        stage: 'api',
        message: err.error || 'Failed to start run',
      });
    }
  });

  $('cla-checkbox').addEventListener('change', (ev) => {
    if (appState.status?.pendingGate?.requiresCLA) {
      $('gate-approve-btn').disabled = !ev.target.checked;
    }
  });

  $('gate-approve-btn').addEventListener('click', async () => {
    const claAcknowledged = $('cla-checkbox').checked;
    const notes = $('gate-notes')?.value.trim() || undefined;
    await fetch('/api/gate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approved: true, claAcknowledged, notes }),
    });
    if ($('gate-notes')) $('gate-notes').value = '';
  });

  $('gate-reject-btn').addEventListener('click', async () => {
    const notes = $('gate-notes')?.value.trim() || undefined;
    await fetch('/api/gate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approved: false, notes }),
    });
    if ($('gate-notes')) $('gate-notes').value = '';
  });

  $('reset-btn').addEventListener('click', async () => {
    await fetch('/api/reset', { method: 'POST' });
  });
}

document.addEventListener('DOMContentLoaded', () => {
  setupDialogs();
  setupInteractions();
  void fetchStatus();
  setupSse();
});
