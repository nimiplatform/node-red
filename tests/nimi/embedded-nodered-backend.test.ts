// @vitest-environment node
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

interface WsClientLike {
  once(event: 'open', listener: () => void): void;
  once(event: 'close', listener: (code: number) => void): void;
  once(event: 'error', listener: (err: Error) => void): void;
  once(event: 'unexpected-response', listener: (req: unknown, res: IncomingMessage) => void): void;
  on(event: 'message', listener: (data: Buffer | string) => void): void;
  send(data: string): void;
  close(): void;
  terminate(): void;
}
type WsConstructor = new (url: string, options?: { headers?: Record<string, string> }) => WsClientLike;
const requireHere = createRequire(import.meta.url);
const WebSocketClient = requireHere('ws') as WsConstructor;
import {
  ensureStarterFlowFile,
  isNimiNodeRedApiPath,
  isNodeRedAdminPath,
  NodeRedBackend,
  NODERED_ADMIN_ROOT,
  NODERED_COMMS_PATH,
  resolveRendererAssetPath,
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

function expectWsRejected(
  url: string,
  headers: Record<string, string> | undefined,
  expectedStatus: number,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const ws = new WebSocketClient(url, headers ? { headers } : undefined);
    const receivedMessages: string[] = [];
    let settled = false;
    const finish = (err?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.terminate();
      } catch {
        // Ignore teardown errors.
      }
      if (err) reject(err);
      else resolve();
    };

    const timer = setTimeout(() => {
      finish(new Error(`Timed out waiting for WebSocket rejection (${expectedStatus}) on ${url}`));
    }, 5000);

    ws.on('message', (data) => {
      receivedMessages.push(String(data));
    });
    ws.once('unexpected-response', (_req, res) => {
      try {
        expect(res.statusCode).toBe(expectedStatus);
        expect(receivedMessages).toHaveLength(0);
        finish();
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    });
    ws.once('open', () => {
      finish(new Error(`Expected WebSocket ${url} to be rejected with ${expectedStatus}, but it opened`));
    });
    ws.once('error', (err) => {
      if (!settled) {
        finish(err);
      }
    });
  });
}

describe('Node-RED Electron backend utilities', () => {
  it('matches host API routes, admin paths, and provisions starter flows.json without overwriting existing flows', async () => {
    expect(isNimiNodeRedApiPath('/api/nimi-nodered/runtime-info')).toBe(true);
    expect(isNimiNodeRedApiPath('/api/nimi-nodered/flows')).toBe(true);
    expect(isNimiNodeRedApiPath('/api/nimi-nodered/flow')).toBe(true);
    expect(isNimiNodeRedApiPath('/flows')).toBe(false);
    expect(isNimiNodeRedApiPath('/')).toBe(false);

    expect(isNodeRedAdminPath('/_admin')).toBe(true);
    expect(isNodeRedAdminPath('/_admin/')).toBe(true);
    expect(isNodeRedAdminPath('/_admin/flows')).toBe(true);
    expect(isNodeRedAdminPath('/_admin/comms')).toBe(true);
    expect(isNodeRedAdminPath('/_admin-other')).toBe(false);
    expect(isNodeRedAdminPath('/webhook/ping')).toBe(false);
    expect(isNodeRedAdminPath('/')).toBe(false);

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

  it('safely resolves static renderer asset paths and rejects malformed URIs, null bytes, and traversals', () => {
    const baseDir = path.join(os.tmpdir(), 'NodeRed-Renderer-Dist');

    expect(resolveRendererAssetPath(baseDir, '/')).toBe(path.resolve(baseDir, 'index.html'));
    expect(resolveRendererAssetPath(baseDir, '/assets/app.js')).toBe(path.resolve(baseDir, 'assets', 'app.js'));
    expect(resolveRendererAssetPath(baseDir, '/assets/file%20name.css')).toBe(
      path.resolve(baseDir, 'assets', 'file name.css'),
    );

    // Malformed percent-encoding must return null instead of throwing URIError
    expect(resolveRendererAssetPath(baseDir, '/%E0%A4%A')).toBeNull();
    // Null bytes and Windows backslashes must be rejected
    expect(resolveRendererAssetPath(baseDir, '/assets/app%00.js')).toBeNull();
    expect(resolveRendererAssetPath(baseDir, '/assets\\..\\package.json')).toBeNull();
    // Parent directory traversal (raw and encoded) must be rejected
    expect(resolveRendererAssetPath(baseDir, '/../../package.json')).toBeNull();
    expect(resolveRendererAssetPath(baseDir, '/%2e%2e/package.json')).toBeNull();
    expect(resolveRendererAssetPath(baseDir, '/assets/../../secret.txt')).toBeNull();
    // Case-insensitive prefix check on win32
    expect(resolveRendererAssetPath(baseDir, '/assets/main.js', 'win32')).toBe(
      path.resolve(baseDir, 'assets', 'main.js'),
    );
  });
});

describe.skipIf(!existsSync(EDITOR_BUILT_BUNDLE))('Embedded Node-RED Admin Auth, /_admin boundary, and httpNode separation', () => {
  it('enforces real adminAuth on /_admin HTTP + /_admin/comms WS while leaving user httpNode webhooks and websocket-in nodes accessible', async () => {
    const tempUserData = await mkdtemp(path.join(os.tmpdir(), 'nodered-embedded-e2e-'));
    const backend = new NodeRedBackend(APP_ROOT, tempUserData, {
      allowedFrameAncestors: ['https://node-red.invalid'],
    });

    try {
      const info = await backend.waitForReady();
      const adminToken = backend.getAdminToken();
      expect(info.port).toBeGreaterThan(0);
      expect(info.origin).toBe(`http://127.0.0.1:${info.port}`);
      expect(info.adminRoot).toBe(NODERED_ADMIN_ROOT);
      expect(info.editorUrl).toBe(`${info.origin}${NODERED_ADMIN_ROOT}/`);
      expect(adminToken).toMatch(/^[0-9a-f]{64}$/u);
      expect(JSON.stringify(info)).not.toContain(adminToken);

      const authHeaders = {
        Authorization: `Bearer ${adminToken}`,
      };

      // 1. Live editor root HTML at /_admin/ returns 200 with frame-ancestors CSP and Node-RED mount div
      const editorRes = await fetch(info.editorUrl, { headers: authHeaders });
      expect(editorRes.status).toBe(200);
      expect(editorRes.headers.get('content-security-policy')).toContain('https://node-red.invalid');
      const editorHtml = await editorRes.text();
      expect(editorHtml).toContain('id="red-ui-editor"');

      // 2. Direct unauthenticated admin reads and mutations MUST fail closed with 401
      //    (both without Origin and with spoofed same-origin Origin: http://127.0.0.1:<port>)
      const unauthGetFlows = await fetch(`${info.origin}${NODERED_ADMIN_ROOT}/flows`);
      expect(unauthGetFlows.status).toBe(401);

      const unauthGetSettings = await fetch(`${info.origin}${NODERED_ADMIN_ROOT}/settings`);
      expect(unauthGetSettings.status).toBe(401);

      const unauthGetDiagnostics = await fetch(`${info.origin}${NODERED_ADMIN_ROOT}/diagnostics`);
      expect(unauthGetDiagnostics.status).toBe(401);

      const unauthGetContext = await fetch(`${info.origin}${NODERED_ADMIN_ROOT}/context/global`);
      expect(unauthGetContext.status).toBe(401);

      const unauthGetCredentials = await fetch(`${info.origin}${NODERED_ADMIN_ROOT}/credentials/inject/test-id`);
      expect(unauthGetCredentials.status).toBe(401);

      const unauthPostFlowsNoOrigin = await fetch(`${info.origin}${NODERED_ADMIN_ROOT}/flows`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify([]),
      });
      expect(unauthPostFlowsNoOrigin.status).toBe(401);

      const unauthPostFlowsSpoofedOrigin = await fetch(`${info.origin}${NODERED_ADMIN_ROOT}/flows`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: info.origin,
        },
        body: JSON.stringify([]),
      });
      expect(unauthPostFlowsSpoofedOrigin.status).toBe(401);

      const wrongTokenPostFlow = await fetch(`${info.origin}${NODERED_ADMIN_ROOT}/flow`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: info.origin,
          authorization: `Bearer ${'0'.repeat(64)}`,
        },
        body: JSON.stringify({ label: 'Blocked', nodes: [] }),
      });
      expect(wrongTokenPostFlow.status).toBe(401);

      const unauthPostNodes = await fetch(`${info.origin}${NODERED_ADMIN_ROOT}/nodes`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: info.origin,
        },
        body: JSON.stringify({ module: 'nonexistent' }),
      });
      expect(unauthPostNodes.status).toBe(401);

      // 3. Direct unauthenticated WebSocket to /_admin/comms MUST fail closed with 401
      //    (receives no status/debug frames and cannot subscribe without adminToken)
      await expectWsRejected(`ws://127.0.0.1:${info.port}${NODERED_COMMS_PATH}`, undefined, 401);
      await expectWsRejected(
        `ws://127.0.0.1:${info.port}${NODERED_COMMS_PATH}`,
        { Origin: info.origin },
        401,
      );
      await expectWsRejected(
        `ws://127.0.0.1:${info.port}${NODERED_COMMS_PATH}`,
        { Origin: info.origin, Authorization: `Bearer ${'f'.repeat(64)}` },
        401,
      );
      // Mismatched Host header on /_admin/comms MUST be rejected with 403 even with a valid token
      await expectWsRejected(
        `ws://127.0.0.1:${info.port}${NODERED_COMMS_PATH}`,
        { Host: 'evil.example', Origin: info.origin, Authorization: `Bearer ${adminToken}` },
        403,
      );

      // 4. Authorized WebSocket to /_admin/comms connects and subscribes cleanly
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocketClient(`ws://127.0.0.1:${info.port}${NODERED_COMMS_PATH}`, {
          headers: {
            Origin: info.origin,
            Authorization: `Bearer ${adminToken}`,
          },
        });
        const timer = setTimeout(() => {
          ws.terminate();
          reject(new Error('Authorized WebSocket /_admin/comms handshake timed out'));
        }, 5000);
        let failedAuth = false;
        ws.on('message', (data) => {
          if (String(data).includes('"auth":"fail"')) {
            failedAuth = true;
          }
        });
        ws.once('open', () => {
          ws.send(JSON.stringify({ subscribe: 'status/#' }));
          setTimeout(() => {
            clearTimeout(timer);
            ws.close();
            if (failedAuth) {
              reject(new Error('Authorized /_admin/comms unexpectedly returned auth:fail'));
            } else {
              resolve();
            }
          }, 150);
        });
        ws.once('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });

      // 5. Authorized GET /_admin/settings and GET /_admin/flows succeed
      const authedSettings = await fetch(`${info.origin}${NODERED_ADMIN_ROOT}/settings`, {
        headers: { Accept: 'application/json', ...authHeaders },
      });
      expect(authedSettings.status).toBe(200);
      const settingsJson = (await authedSettings.json()) as { user?: { username?: string; permissions?: string } };
      expect(settingsJson.user?.username).toBe('nimi-host');
      expect(settingsJson.user?.permissions).toBe('*');

      const initial = await backend.getFlows();
      expect(initial.flows.some((n) => n['type'] === 'tab' && n['label'] === 'Welcome Flow')).toBe(true);
      expect(initial.flows.some((n) => n['type'] === 'inject' && n['name'] === 'Trigger Heartbeat')).toBe(true);

      // 6. Authorized deployment of a flow containing:
      //    - an http in POST /webhook/ping -> function -> http response
      //    - a websocket-listener + websocket in on /ws/user-ping
      const normalized = validateAndNormalizeFlowInput({
        label: 'Webhook & WS Verification',
        info: 'Verifies httpNode endpoints stay accessible without admin Origin or Authorization',
        nodes: [
          {
            id: 'h1',
            type: 'http in',
            name: 'Webhook Ping',
            url: '/webhook/ping',
            method: 'post',
            upload: false,
            x: 160,
            y: 140,
            wires: [['h2']],
          },
          {
            id: 'h2',
            type: 'function',
            name: 'Reply OK',
            func: 'msg.statusCode = 200; msg.payload = { ok: true, received: msg.payload }; return msg;',
            outputs: 1,
            x: 400,
            y: 140,
            wires: [['h3']],
          },
          {
            id: 'h3',
            type: 'http response',
            name: 'HTTP 200',
            statusCode: '200',
            headers: {},
            x: 640,
            y: 140,
            wires: [],
          },
          {
            id: 'w1',
            type: 'websocket in',
            name: 'User WS In',
            server: 'ws-cfg-1',
            client: '',
            x: 160,
            y: 260,
            wires: [],
          },
        ],
        configs: [
          {
            id: 'ws-cfg-1',
            type: 'websocket-listener',
            path: '/ws/user-ping',
            wholemsg: 'false',
          },
        ],
      });
      expect(normalized.valid).toBe(true);
      if (!normalized.valid) return;

      const deployed = await backend.addFlow(normalized.flow);
      expect(deployed.id).toBeTruthy();

      const updated = await backend.getFlows();
      expect(updated.flows.some((n) => n['type'] === 'tab' && n['id'] === deployed.id && n['label'] === 'Webhook & WS Verification')).toBe(true);
      expect(updated.flows.some((n) => n['type'] === 'tab' && n['label'] === 'Welcome Flow')).toBe(true);

      // 7. POST /webhook/ping on httpNodeRoot ('/') MUST succeed (200) without Origin or Authorization!
      //    Node-RED starts newly deployed flows asynchronously right after POST /flow returns.
      let webhookRes: Response | null = null;
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const res = await fetch(`${info.origin}/webhook/ping`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ hello: 'world' }),
        });
        if (res.status === 200) {
          webhookRes = res;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(webhookRes?.status).toBe(200);
      const webhookBody = (await webhookRes!.json()) as { ok?: boolean; received?: { hello?: string } };
      expect(webhookBody).toEqual({ ok: true, received: { hello: 'world' } });

      // 8. User-authored websocket in node on httpNodeRoot ('/ws/user-ping') MUST connect without Authorization!
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocketClient(`ws://127.0.0.1:${info.port}/ws/user-ping`);
        const timer = setTimeout(() => {
          ws.terminate();
          reject(new Error('User websocket-in handshake timed out'));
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
    } finally {
      await backend.stop();
      await new Promise((resolve) => setTimeout(resolve, 150));
      await rm(tempUserData, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 30_000);
});
