import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NIMI_CONNECTION_REQUIRED_REASON_CODE } from '@nimiplatform/app-shell';
import {
  ARCHITECT_SLOT_ID,
  buildExplainFlowsMessages,
  buildGenerateFlowMessages,
  runNodeRedAiStream,
} from '../../src/nimi/architect.js';
import {
  extractFlowJsonFromAiOutput,
  formatActiveFlowsDigest,
  validateAndNormalizeFlowInput,
  validateFlowJsonText,
} from '../../src/nimi/flow-schema.js';
import { attachNodeRedScopeLifecycle } from '../../src/nimi/shell-bootstrap.js';
import { mountNodeRedOverlayApp } from '../../src/overlay/app.js';

function createAsyncStream<T>(
  events: T[],
  options: { delayMs?: number; onCancel?: () => void } = {},
) {
  let canceled = false;
  const cancel = vi.fn(async () => {
    canceled = true;
    options.onCancel?.();
  });

  const iterable = {
    cancel,
    async *[Symbol.asyncIterator]() {
      for (const event of events) {
        if (options.delayMs) {
          await new Promise((resolve) => setTimeout(resolve, options.delayMs));
        }
        if (canceled) return;
        yield event;
      }
    },
  };
  return iterable;
}

describe('Node-RED flow JSON validator, normalizer, and digest formatter', () => {
  it('extracts and normalizes a flat Node-RED flow array with fresh unique IDs and remapped wires', () => {
    let seq = 0;
    const deterministicId = () => `id0000000000000${++seq}`;

    const aiReply = [
      'Created a 5-minute HTTP status checker flow.',
      '',
      '```json',
      JSON.stringify([
        { id: 'tab-1', type: 'tab', label: 'HTTP Status Monitor', info: 'Polls local status' },
        { id: 'n1', type: 'inject', name: 'Every 5 min', repeat: '300', wires: [['n2']] },
        { id: 'n2', type: 'http request', name: 'Fetch Status', method: 'GET', url: 'http://127.0.0.1:8080/health', wires: [['n3', 'ghost-id']] },
        { id: 'n3', type: 'debug', name: 'Log Summary', wires: [] },
      ], null, 2),
      '```',
    ].join('\n');

    const extracted = extractFlowJsonFromAiOutput(aiReply, { generateId: deterministicId });
    expect(extracted).not.toBeNull();
    expect(extracted?.flow.label).toBe('HTTP Status Monitor');
    expect(extracted?.nodeCount).toBe(3);
    expect(extracted?.warnings.some((w) => w.includes('ghost-id'))).toBe(true);

    const [injectNode, httpNode, debugNode] = extracted!.flow.nodes;
    expect(injectNode?.id).toBe('id00000000000001');
    expect(httpNode?.id).toBe('id00000000000002');
    expect(debugNode?.id).toBe('id00000000000003');
    expect(injectNode?.wires).toEqual([['id00000000000002']]);
    expect(httpNode?.wires).toEqual([['id00000000000003']]);
    expect(typeof injectNode?.x).toBe('number');
    expect(typeof injectNode?.y).toBe('number');
    expect(debugNode?.active).toBe(true);
    expect(debugNode?.tosidebar).toBe(true);
    expect(injectNode?.z).toBeUndefined();
  });

  it('accepts POST /flow objects and rejects malformed or empty flow payloads', () => {
    const validObj = validateAndNormalizeFlowInput({
      label: 'Sensor Alert',
      nodes: [
        { id: 'a', type: 'inject', name: 'Tick', x: 160, y: 120, wires: [['b']] },
        { id: 'b', type: 'debug', name: 'Out', x: 420, y: 120, wires: [] },
      ],
    });
    expect(validObj.valid).toBe(true);
    if (validObj.valid) {
      expect(validObj.flow.label).toBe('Sensor Alert');
      expect(validObj.flow.nodes).toHaveLength(2);
      expect(validObj.flow.nodes[0]?.id).not.toBe('a');
      expect(validObj.flow.nodes[0]?.wires).toEqual([[validObj.flow.nodes[1]?.id]]);
    }

    expect(validateFlowJsonText('{ bad json').valid).toBe(false);
    expect(validateFlowJsonText('[]').valid).toBe(false);
    expect(validateFlowJsonText('{"label":"Empty","nodes":[]}').valid).toBe(false);
    expect(validateFlowJsonText('{"label":"NoType","nodes":[{"id":"1"}]}').valid).toBe(false);
  });

  it('formats active workspace tabs, triggers, function snippets, and wire chains into a grounded digest', () => {
    const digest = formatActiveFlowsDigest([
      { id: 't1', type: 'tab', label: 'Welcome Flow', info: 'Starter flow' },
      { id: 'n1', type: 'inject', z: 't1', name: 'Trigger Heartbeat', topic: 'nimi/heartbeat', wires: [['n2']] },
      { id: 'n2', type: 'function', z: 't1', name: 'Format Summary', func: 'msg.payload = { ok: true }; return msg;', wires: [['n3']] },
      { id: 'n3', type: 'debug', z: 't1', name: 'Debug Output', wires: [] },
    ]);

    expect(digest).toContain('## Tab: Welcome Flow (3 nodes)');
    expect(digest).toContain('Trigger Heartbeat (inject)');
    expect(digest).toContain('Format Summary (function)');
    expect(digest).toContain('Debug Output (debug)');
    expect(digest).toContain('msg.payload = { ok: true }; return msg;');
  });
});

describe('Node-RED AI Flow Architect streaming and cancellation', () => {
  it('streams Generate Flow deltas via slotId "architect" and extracts validated flow candidate', async () => {
    const scopeAbort = new AbortController();
    const stream = createAsyncStream([
      { type: 'delta', text: 'Here is your status check flow:\n```json\n' },
      {
        type: 'delta',
        text: JSON.stringify({
          label: 'Local Health Check',
          nodes: [
            { id: 'i1', type: 'inject', name: 'Every 5m', repeat: '300', x: 160, y: 160, wires: [['f1']] },
            { id: 'f1', type: 'function', name: 'Summarize', func: 'return msg;', x: 400, y: 160, wires: [['d1']] },
            { id: 'd1', type: 'debug', name: 'Debug', x: 640, y: 160, wires: [] },
          ],
        }),
      },
      { type: 'delta', text: '\n```' },
      { type: 'completed' },
    ]);

    const streamTurn = vi.fn().mockResolvedValue(stream);
    const requireRuntime = vi.fn().mockResolvedValue({
      ok: true,
      scope: {
        signal: scopeAbort.signal,
        client: { ai: { text: { streamTurn } } },
      },
    });

    const deltas: string[] = [];
    const result = await runNodeRedAiStream({
      mode: 'generate',
      promptText: 'Every 5 minutes check status and log to debug',
      activeFlows: [{ id: 't0', type: 'tab', label: 'Welcome Flow' }],
      onDelta: (text) => deltas.push(text),
      requireRuntime,
    });

    expect(requireRuntime).toHaveBeenCalledWith({
      feature: 'AI Flow Architect',
      action: 'ai',
      slotId: ARCHITECT_SLOT_ID,
    });
    expect(streamTurn).toHaveBeenCalledTimes(1);
    expect(streamTurn.mock.calls[0]?.[0]?.selection).toEqual({ slotId: ARCHITECT_SLOT_ID });
    expect(deltas.length).toBe(3);
    expect(result.status).toBe('completed');
    if (result.status === 'completed') {
      expect(result.flowCandidate?.flow.label).toBe('Local Health Check');
      expect(result.flowCandidate?.nodeCount).toBe(3);
    }

    const genMsgs = buildGenerateFlowMessages('Poll endpoint', [{ id: 't0', type: 'tab', label: 'Welcome Flow' }]);
    expect(genMsgs[0]?.text).toContain('Welcome Flow');
    const expMsgs = buildExplainFlowsMessages([{ id: 't0', type: 'tab', label: 'Welcome Flow' }]);
    expect(expMsgs[0]?.text).toContain('Live Node-RED Workspace Snapshot');
  });

  it('returns connection-required cleanly when Runtime is disconnected', async () => {
    const requireRuntime = vi.fn().mockResolvedValue({
      ok: false,
      reason: 'Connect Nimi PC to run AI',
      reasonCode: NIMI_CONNECTION_REQUIRED_REASON_CODE,
      prompted: true,
    });

    const result = await runNodeRedAiStream({
      mode: 'explain',
      promptText: '',
      requireRuntime,
    });

    expect(result.status).toBe('connection-required');
  });

  it('cancels active stream on both user AbortSignal and scope.signal abort', async () => {
    const scopeAbort1 = new AbortController();
    const userAbort = new AbortController();
    const stream1 = createAsyncStream(
      [
        { type: 'delta', text: 'Part 1 ' },
        { type: 'delta', text: 'Part 2 ' },
        { type: 'completed' },
      ],
      { delayMs: 25 },
    );

    const requireRuntime1 = vi.fn().mockResolvedValue({
      ok: true,
      scope: {
        signal: scopeAbort1.signal,
        client: { ai: { text: { streamTurn: vi.fn().mockResolvedValue(stream1) } } },
      },
    });

    setTimeout(() => userAbort.abort(), 10);
    const res1 = await runNodeRedAiStream({
      mode: 'explain',
      promptText: '',
      signal: userAbort.signal,
      requireRuntime: requireRuntime1,
    });
    expect(res1.status).toBe('canceled');
    expect(stream1.cancel).toHaveBeenCalled();

    const scopeAbort2 = new AbortController();
    const stream2 = createAsyncStream(
      [
        { type: 'delta', text: 'Chunk A ' },
        { type: 'delta', text: 'Chunk B ' },
        { type: 'completed' },
      ],
      { delayMs: 25 },
    );
    const requireRuntime2 = vi.fn().mockResolvedValue({
      ok: true,
      scope: {
        signal: scopeAbort2.signal,
        client: { ai: { text: { streamTurn: vi.fn().mockResolvedValue(stream2) } } },
      },
    });

    setTimeout(() => scopeAbort2.abort(), 10);
    const res2 = await runNodeRedAiStream({
      mode: 'generate',
      promptText: 'Build webhook',
      requireRuntime: requireRuntime2,
    });
    expect(res2.status).toBe('canceled');
    expect(stream2.cancel).toHaveBeenCalled();
  });
});

describe('Node-RED overlay passive startup, flow deployment, and transient disconnect preservation', () => {
  let mountPoint: HTMLElement;
  let shellEl: HTMLElement;

  beforeEach(() => {
    document.body.innerHTML = '';
    mountPoint = document.createElement('div');
    mountPoint.id = 'app';
    shellEl = document.createElement('nimi-shell');
    shellEl.setAttribute('app-id', 'io.github.nimiplatform.node-red');
    document.body.append(mountPoint, shellEl);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('starts passively without calling requireNimiRuntime and preserves drafts on transient scope: null', async () => {
    const scopeAbort = new AbortController();
    const stream = createAsyncStream([
      {
        type: 'delta',
        text: 'Generated flow.\n```json\n' + JSON.stringify({
          label: 'Heartbeat Monitor',
          nodes: [
            { id: 'n1', type: 'inject', name: 'Ping', x: 160, y: 140, wires: [['n2']] },
            { id: 'n2', type: 'debug', name: 'Out', x: 400, y: 140, wires: [] },
          ],
        }) + '\n```',
      },
      { type: 'completed' },
    ]);

    const requireRuntime = vi.fn().mockResolvedValue({
      ok: true,
      scope: {
        signal: scopeAbort.signal,
        client: { ai: { text: { streamTurn: vi.fn().mockResolvedValue(stream) } } },
      },
    });

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/api/nimi-nodered/flows') {
        return new Response(
          JSON.stringify({ ok: true, rev: 'r1', flows: [{ id: 't1', type: 'tab', label: 'Welcome Flow' }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url === '/api/nimi-nodered/flow') {
        return new Response(
          JSON.stringify({ ok: true, id: 'deployed-tab-99' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const controller = mountNodeRedOverlayApp(mountPoint, {
      skipIframeBoot: true,
      requireRuntime,
    });

    // Passive startup verification
    expect(requireRuntime).not.toHaveBeenCalled();
    expect(document.querySelectorAll('nimi-shell')).toHaveLength(1);
    const triggerBtn = document.querySelector('[data-testid="nimi-nodered-ai-btn"]') as HTMLButtonElement;
    const runBtn = document.querySelector('[data-testid="nimi-architect-run-btn"]') as HTMLButtonElement;
    const promptInput = document.querySelector('[data-testid="nimi-architect-prompt"]') as HTMLTextAreaElement;
    expect(triggerBtn).toBeTruthy();
    expect(runBtn.textContent).toBe('Generate Flow');

    // Open drawer and generate a flow on demand
    triggerBtn.click();
    promptInput.value = 'Create a heartbeat ping to debug flow';
    runBtn.click();

    await vi.waitFor(() => {
      expect(controller.getFlowJsonDraft()).toContain('Heartbeat Monitor');
    });
    expect(requireRuntime).toHaveBeenCalledTimes(1);

    // Emit transient disconnect (scope: null, retained: true): MUST NOT wipe output or JSON draft!
    shellEl.dispatchEvent(new CustomEvent('nimi:scope-change', {
      detail: { scope: null, retained: true, reason: 'transient-disconnect' },
    }));
    expect(controller.getGenerateOutputText()).toContain('Generated flow.');
    expect(controller.getFlowJsonDraft()).toContain('Heartbeat Monitor');
    expect(document.querySelector('[data-testid="nodered-viewport"]')).toBeTruthy();

    // Deploy flow to Node-RED via /api/nimi-nodered/flow
    const applyBtn = document.querySelector('[data-testid="nimi-nodered-apply-btn"]') as HTMLButtonElement;
    applyBtn.click();
    await vi.waitFor(() => {
      const statusText = document.querySelector('[data-testid="nimi-nodered-status"]')?.textContent ?? '';
      expect(statusText).toContain('Deployed "Heartbeat Monitor" to Node-RED (tab deployed-tab-99)');
    });
    const postCall = fetchMock.mock.calls.find(
      ([u, init]) => String(u) === '/api/nimi-nodered/flow' && (init as RequestInit | undefined)?.method === 'POST',
    );
    expect(postCall).toBeTruthy();

    // Emit genuine sign-out (retained: false, reason: 'signed-out'): clears AI prose cache only, keeps JSON draft!
    shellEl.dispatchEvent(new CustomEvent('nimi:scope-change', {
      detail: { scope: null, retained: false, reason: 'signed-out' },
    }));
    expect(controller.getGenerateOutputText()).toBe('');
    expect(controller.getFlowJsonDraft()).toContain('Heartbeat Monitor');

    controller.destroy();
  });

  it('enforces App Shell 0.28.0 late-mount revocation, guest view=null, session-changed, and direct viewKey switch semantics', () => {
    // 1. Late mount when snapshot.revoked === true immediately invokes onAccountRevoked
    const revokedShell = Object.assign(new EventTarget(), {
      snapshot: { revoked: true, view: null },
    });
    const onRevokedLate = vi.fn();
    const detachRevoked = attachNodeRedScopeLifecycle(revokedShell, {
      onAccountRevoked: onRevokedLate,
    });
    expect(onRevokedLate).toHaveBeenCalledTimes(1);
    expect(onRevokedLate).toHaveBeenCalledWith(expect.objectContaining({ reason: 'revoked', retained: false }));
    detachRevoked();

    // 2. Guest mode (snapshot.view === null, revoked === false) is NEVER treated as revoked
    const guestShell = Object.assign(new EventTarget(), {
      snapshot: { revoked: false, view: null },
    });
    const onGuestRevoked = vi.fn();
    const detachGuest = attachNodeRedScopeLifecycle(guestShell, {
      onAccountRevoked: onGuestRevoked,
    });
    expect(onGuestRevoked).not.toHaveBeenCalled();
    detachGuest();

    // 3. Tracks stable viewKey from snapshot/detail (never ephemeral scope.viewKey),
    //    preserves same-view transient disconnect, and detects direct viewKey switch + session-changed
    const activeShell = Object.assign(new EventTarget(), {
      snapshot: { revoked: false, view: { viewKey: 'view-a' } },
    });
    const events: string[] = [];
    const detachActive = attachNodeRedScopeLifecycle(activeShell, {
      onConnected: (detail) => events.push(`connected:${detail.viewKey ?? 'none'}`),
      onTransientDisconnect: () => events.push('transient-disconnect'),
      onAccountRevoked: (detail) => events.push(`revoked:${detail.reason ?? 'unknown'}`),
    });

    activeShell.dispatchEvent(
      new CustomEvent('nimi:scope-change', {
        detail: { scope: null, viewKey: 'view-a', retained: true, reason: 'transient-disconnect' },
      }),
    );
    activeShell.dispatchEvent(
      new CustomEvent('nimi:scope-change', {
        detail: { scope: { viewKey: 'ephemeral-2' }, viewKey: 'view-a', retained: true, reason: 'connected' },
      }),
    );
    activeShell.dispatchEvent(
      new CustomEvent('nimi:scope-change', {
        detail: { scope: {}, viewKey: 'view-b', retained: false, reason: 'connected' },
      }),
    );
    activeShell.dispatchEvent(
      new CustomEvent('nimi:scope-change', {
        detail: { scope: null, viewKey: null, retained: false, reason: 'session-changed' },
      }),
    );

    expect(events).toEqual([
      'transient-disconnect',
      'connected:view-a',
      'revoked:session-changed',
      'connected:view-b',
      'revoked:session-changed',
    ]);
    detachActive();
  });

  it('blocks stale in-flight stream write-back after mid-stream account switch while preserving local JSON draft', async () => {
    Object.defineProperty(shellEl, 'snapshot', {
      configurable: true,
      value: { revoked: false, view: { viewKey: 'view-a' } },
    });

    let releaseSecondChunk: () => void = () => undefined;
    const secondChunkGate = new Promise<void>((resolve) => {
      releaseSecondChunk = resolve;
    });

    const requireRuntime = vi.fn().mockResolvedValue({
      ok: true,
      scope: {
        signal: new AbortController().signal,
        client: {
          ai: {
            text: {
              streamTurn: vi.fn().mockResolvedValue({
                cancel: vi.fn().mockResolvedValue(undefined),
                async *[Symbol.asyncIterator]() {
                  yield { type: 'delta', text: 'Account A secret flow analysis' };
                  await secondChunkGate;
                  yield { type: 'delta', text: ' leaked after switch' };
                  yield { type: 'completed' };
                },
              }),
            },
          },
        },
      },
    });

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true, rev: 'r1', flows: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const controller = mountNodeRedOverlayApp(mountPoint, {
      skipIframeBoot: true,
      requireRuntime,
    });

    controller.openDrawer('generate');
    const jsonEditor = document.querySelector('[data-testid="nimi-nodered-flow-json"]') as HTMLTextAreaElement;
    jsonEditor.value = '{"label":"Local User Draft","nodes":[]}';
    const promptInput = document.querySelector('[data-testid="nimi-architect-prompt"]') as HTMLTextAreaElement;
    promptInput.value = 'Analyze webhook flow';
    const runBtn = document.querySelector('[data-testid="nimi-architect-run-btn"]') as HTMLButtonElement;
    runBtn.click();

    await vi.waitFor(() => {
      expect(controller.getGenerateOutputText()).toBe('Account A secret flow analysis');
    });

    // Direct viewKey switch mid-stream aborts and wipes Account A's prose
    shellEl.dispatchEvent(new CustomEvent('nimi:scope-change', {
      detail: { scope: {}, viewKey: 'view-b', retained: false, reason: 'connected' },
    }));
    expect(controller.getGenerateOutputText()).toBe('');

    // Release aborted stream -> canceled result MUST NOT write Account A text back
    releaseSecondChunk();
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(controller.getGenerateOutputText()).toBe('');
    expect(document.querySelector('[data-testid="nimi-architect-output"]')?.textContent).not.toContain(
      'Account A secret flow analysis',
    );
    expect(controller.getFlowJsonDraft()).toBe('{"label":"Local User Draft","nodes":[]}');

    controller.destroy();
  });
});
