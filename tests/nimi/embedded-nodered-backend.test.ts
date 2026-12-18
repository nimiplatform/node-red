// @vitest-environment node
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

interface WsClientLike {
  once(event: 'open', listener: () => void): void;
  once(event: 'error', listener: (err: Error) => void): void;
  close(): void;
  terminate(): void;
}
type WsConstructor = new (url: string, options?: { headers?: Record<string, string> }) => WsClientLike;
const requireHere = createRequire(import.meta.url);
const WebSocketClient = requireHere('ws') as WsConstructor;
import {
  ensureStarterFlowFile,
  isNimiNodeRedApiPath,
  NodeRedBackend,
} from '../../src-electron/backend.js';
import { STARTER_TAB_ID } from '../../src-electron/starter-flow.js';
import { validateAndNormalizeFlowInput } from '../../src/nimi/flow-schema.js';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const EDITOR_BUILT_BUNDLE = path.join(
  APP_ROOT,
  'packages',
  'node_modules',
  '@node-red',
  'editor-client',
  'public',
  'red',
  'red.min.js',
);

describe('Node-RED Electron backend utilities', () => {
  it('matches host API routes and provisions starter flows.json without overwriting existing flows', async () => {
    expect(isNimiNodeRedApiPath('/api/nimi-nodered/runtime-info')).toBe(true);
    expect(isNimiNodeRedApiPath('/api/nimi-nodered/flows')).toBe(true);
    expect(isNimiNodeRedApiPath('/api/nimi-nodered/flow')).toBe(true);
    expect(isNimiNodeRedApiPath('/flows')).toBe(false);
    expect(isNimiNodeRedApiPath('/')).toBe(false);

    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'nodered-starter-test-'));
    try {
      const userDir = path.join(tempDir, 'node-red-data');
      const first = await ensureStarterFlowFile(userDir);
      expect(first.created).toBe(true);
      const seeded = JSON.parse(await readFile(first.flowFilePath, 'utf8')) as Array<{ id: string; type: string; label?: string }>;
      expect(seeded.some((n) => n.id === STARTER_TAB_ID && n.type === 'tab' && n.label === 'Welcome Flow')).toBe(true);

      const customFlows = [{ id: 'custom-tab', type: 'tab', label: 'My Flows' }];
      await writeFile(first.flowFilePath, JSON.stringify(customFlows), 'utf8');

      const second = await ensureStarterFlowFile(userDir);
      expect(second.created).toBe(false);
      const preserved = JSON.parse(await readFile(first.flowFilePath, 'utf8')) as Array<{ id: string }>;
      expect(preserved[0]?.id).toBe('custom-tab');
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!existsSync(EDITOR_BUILT_BUNDLE))('Embedded Node-RED Admin API & WebSocket /comms round-trip', () => {
  it('boots embedded Node-RED on loopback, serves editor & /comms, enforces origin, and round-trips GET /flows + POST /flow', async () => {
    const tempUserData = await mkdtemp(path.join(os.tmpdir(), 'nodered-embedded-e2e-'));
    const backend = new NodeRedBackend(APP_ROOT, tempUserData, {
      allowedFrameAncestors: ['http://127.0.0.1:4439'],
    });

    try {
      const info = await backend.waitForReady();
      expect(info.port).toBeGreaterThan(0);
      expect(info.origin).toBe(`http://127.0.0.1:${info.port}`);

      // 1. Live editor root HTML returns 200 with frame-ancestors CSP and Node-RED mount div
      const editorRes = await fetch(`${info.origin}/`);
      expect(editorRes.status).toBe(200);
      expect(editorRes.headers.get('content-security-policy')).toContain('http://127.0.0.1:4439');
      const editorHtml = await editorRes.text();
      expect(editorHtml).toContain('id="red-ui-editor"');

      // 2. WebSocket /comms connects cleanly from matching loopback origin
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocketClient(`ws://127.0.0.1:${info.port}/comms`, {
          headers: { Origin: info.origin },
        });
        const timer = setTimeout(() => {
          ws.terminate();
          reject(new Error('WebSocket /comms handshake timed out'));
        }, 5000);
        ws.once('open', () => {
          clearTimeout(timer);
          ws.close();
          resolve();
        });
        ws.once('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });

      // 3. Cross-origin mutating POST /flow without host key MUST be rejected (403)
      const crossOriginPost = await fetch(`${info.origin}/flow`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://evil.example',
        },
        body: JSON.stringify({ label: 'Blocked', nodes: [] }),
      });
      expect(crossOriginPost.status).toBe(403);

      // 4. GET /flows returns the pre-seeded Welcome Flow
      const initial = await backend.getFlows();
      expect(initial.flows.some((n) => n['type'] === 'tab' && n['label'] === 'Welcome Flow')).toBe(true);
      expect(initial.flows.some((n) => n['type'] === 'inject' && n['name'] === 'Trigger Heartbeat')).toBe(true);

      // 5. POST /flow deploys a validated AI-generated tab and GET /flows reflects it live
      const normalized = validateAndNormalizeFlowInput({
        label: 'HTTP Status Monitor',
        info: 'Checks a local status endpoint and logs summary to debug',
        nodes: [
          { id: 'n1', type: 'inject', name: 'Every 5m', repeat: '300', x: 160, y: 140, wires: [['n2']] },
          { id: 'n2', type: 'function', name: 'Format JSON', func: 'msg.payload = { ok: true }; return msg;', x: 400, y: 140, wires: [['n3']] },
          { id: 'n3', type: 'debug', name: 'Debug Summary', x: 640, y: 140, wires: [] },
        ],
      });
      expect(normalized.valid).toBe(true);
      if (!normalized.valid) return;

      const deployed = await backend.addFlow(normalized.flow);
      expect(deployed.id).toBeTruthy();

      const updated = await backend.getFlows();
      expect(updated.flows.some((n) => n['type'] === 'tab' && n['id'] === deployed.id && n['label'] === 'HTTP Status Monitor')).toBe(true);
      expect(updated.flows.some((n) => n['z'] === deployed.id && n['name'] === 'Format JSON')).toBe(true);
      expect(updated.flows.some((n) => n['type'] === 'tab' && n['label'] === 'Welcome Flow')).toBe(true);
    } finally {
      await backend.stop();
      await new Promise((resolve) => setTimeout(resolve, 150));
      await rm(tempUserData, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 30_000);
});
