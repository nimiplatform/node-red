import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { DEFAULT_STARTER_FLOWS } from './starter-flow.js';

export const NIMI_NODERED_API_PREFIX = '/api/nimi-nodered/';

interface ExpressMiddlewareNext {
  (err?: unknown): void;
}

interface ExpressResponseLike extends ServerResponse {
  status(code: number): ExpressResponseLike;
  send(body: string): void;
  setHeader(name: string, value: string): this;
}

interface ExpressAppLike {
  (req: IncomingMessage, res: ServerResponse): void;
  set(key: string, value: unknown): void;
  use(path: string, handler: unknown): void;
}

interface NodeRedEventsLike {
  once(event: string, listener: (...args: unknown[]) => void): void;
  off?(event: string, listener: (...args: unknown[]) => void): void;
  removeListener?(event: string, listener: (...args: unknown[]) => void): void;
}

interface NodeRedModuleLike {
  init(server: Server, settings: Record<string, unknown>): void;
  start(): Promise<void>;
  stop(): Promise<void>;
  readonly events?: NodeRedEventsLike;
  readonly httpAdmin: unknown;
  readonly httpNode: unknown;
}

export interface NodeRedReadyInfo {
  readonly port: number;
  readonly host: string;
  readonly origin: string;
  readonly userDir: string;
}

export interface NodeRedFlowsResponse {
  readonly rev: string;
  readonly flows: readonly Record<string, unknown>[];
}

export interface NodeRedAddFlowPayload {
  readonly label: string;
  readonly info?: string;
  readonly disabled?: boolean;
  readonly env?: readonly unknown[];
  readonly nodes: readonly Record<string, unknown>[];
  readonly configs?: readonly Record<string, unknown>[];
}

export function isNimiNodeRedApiPath(pathname: string): boolean {
  return pathname.startsWith(NIMI_NODERED_API_PREFIX);
}

export async function ensureStarterFlowFile(
  userDir: string,
  starterFlows: readonly unknown[] = DEFAULT_STARTER_FLOWS,
): Promise<{ created: boolean; flowFilePath: string }> {
  await mkdir(userDir, { recursive: true, mode: 0o700 });
  const flowFilePath = path.join(userDir, 'flows.json');
  if (existsSync(flowFilePath)) {
    return { created: false, flowFilePath };
  }
  await writeFile(flowFilePath, `${JSON.stringify(starterFlows, null, 4)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  return { created: true, flowFilePath };
}

export class NodeRedBackend {
  private readonly lifetime = new AbortController();
  private readonly hostKey = randomBytes(32).toString('hex');
  private readonly userDir: string;
  private readonly allowedFrameAncestors: readonly string[];
  private readonly ready: Promise<NodeRedReadyInfo>;
  private server?: Server;
  private red?: NodeRedModuleLike;
  private readyInfo?: NodeRedReadyInfo;
  private stopped = false;

  constructor(
    private readonly appRoot: string,
    userDataDir: string,
    options: { readonly allowedFrameAncestors?: readonly string[] } = {},
  ) {
    this.userDir = path.join(userDataDir, 'node-red-data');
    this.allowedFrameAncestors = options.allowedFrameAncestors ?? [];
    this.ready = this.start();
    this.ready.catch(() => {
      void this.stop();
    });
  }

  getUserDir(): string {
    return this.userDir;
  }

  getOrigin(): string | null {
    return this.readyInfo?.origin ?? null;
  }

  getHost(): string | null {
    return this.readyInfo?.host ?? null;
  }

  private async start(): Promise<NodeRedReadyInfo> {
    await ensureStarterFlowFile(this.userDir);
    this.lifetime.signal.throwIfAborted();

    const requireFromApp = createRequire(path.join(this.appRoot, 'package.json'));
    const expressFactory = requireFromApp('express') as () => ExpressAppLike;
    const redEntryPath = path.join(this.appRoot, 'packages', 'node_modules', 'node-red', 'lib', 'red.js');
    const RED = requireFromApp(redEntryPath) as NodeRedModuleLike;
    this.red = RED;

    const expressApp = expressFactory();
    expressApp.set('x-powered-by', false);

    const server = http.createServer((req, res) => {
      expressApp(req, res);
    });
    server.setMaxListeners(0);
    this.server = server;

    const frameAncestorsHeader = this.allowedFrameAncestors.length > 0
      ? `frame-ancestors 'self' ${this.allowedFrameAncestors.join(' ')}`
      : null;

    const securityMiddleware = (
      req: IncomingMessage,
      res: ExpressResponseLike,
      next: ExpressMiddlewareNext,
    ): void => {
      const bound = this.readyInfo;
      if (bound) {
        const hostHeader = (req.headers.host || '').toLowerCase();
        if (hostHeader !== bound.host) {
          res.status(403).send('Forbidden host');
          return;
        }

        const method = (req.method || 'GET').toUpperCase();
        const isMutating = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
        const providedKey = req.headers['x-nimi-host-key'];
        const hasValidHostKey = typeof providedKey === 'string' && providedKey === this.hostKey;
        if (isMutating && !hasValidHostKey) {
          const originHeader = req.headers.origin;
          if (!originHeader || originHeader !== bound.origin) {
            res.status(403).send('Forbidden origin');
            return;
          }
        }
      }

      if (frameAncestorsHeader) {
        res.setHeader('Content-Security-Policy', frameAncestorsHeader);
      }
      next();
    };

    const coreNodesDir = path.join(this.appRoot, 'packages', 'node_modules', '@node-red', 'nodes');
    const settings: Record<string, unknown> = {
      userDir: this.userDir,
      flowFile: 'flows.json',
      flowFilePretty: true,
      coreNodesDir,
      httpAdminRoot: '/',
      httpNodeRoot: '/',
      httpAdminMiddleware: securityMiddleware,
      uiHost: '127.0.0.1',
      uiPort: 0,
      diagnostics: {
        enabled: true,
        ui: true,
      },
      runtimeState: {
        enabled: false,
        ui: false,
      },
      telemetry: {
        enabled: false,
        locked: true,
        updateNotification: false,
      },
      logging: {
        console: {
          level: 'warn',
          metrics: false,
          audit: false,
        },
      },
      editorTheme: {
        tours: false,
        projects: {
          enabled: false,
        },
        codeEditor: {
          lib: 'monaco',
        },
        page: {
          title: 'Node-RED',
        },
        header: {
          title: 'Node-RED',
        },
      },
      functionGlobalContext: {},
      exportGlobalContextKeys: false,
    };

    RED.init(server, settings);
    expressApp.use('/', RED.httpAdmin);
    expressApp.use('/', RED.httpNode);

    const flowsStartedPromise = new Promise<void>((resolve) => {
      if (!RED.events) {
        resolve();
        return;
      }
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, 5000);
      RED.events.once('flows:started', finish);
    });

    await RED.start();
    await flowsStartedPromise;
    this.lifetime.signal.throwIfAborted();

    const port = await new Promise<number>((resolve, reject) => {
      const onError = (err: Error): void => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = (): void => {
        server.off('error', onError);
        const addr = server.address() as AddressInfo | null;
        if (!addr || typeof addr.port !== 'number' || addr.port <= 0) {
          reject(new Error('Embedded Node-RED server failed to bind an ephemeral loopback port.'));
          return;
        }
        resolve(addr.port);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(0, '127.0.0.1');
    });

    const host = `127.0.0.1:${port}`;
    const info: NodeRedReadyInfo = {
      port,
      host,
      origin: `http://${host}`,
      userDir: this.userDir,
    };
    this.readyInfo = info;
    return info;
  }

  async waitForReady(): Promise<NodeRedReadyInfo> {
    return this.ready;
  }

  async getFlows(): Promise<NodeRedFlowsResponse> {
    const info = await this.ready;
    const response = await fetch(`${info.origin}/flows`, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'Node-RED-API-Version': 'v2',
        'x-nimi-host-key': this.hostKey,
      },
      signal: this.lifetime.signal,
    });
    if (!response.ok) {
      throw new Error(`Node-RED GET /flows failed with HTTP ${response.status}.`);
    }
    const payload = (await response.json()) as { rev?: unknown; flows?: unknown } | null;
    if (!payload || typeof payload !== 'object') {
      return { rev: '', flows: [] };
    }
    return {
      rev: typeof payload.rev === 'string' ? payload.rev : '',
      flows: Array.isArray(payload.flows) ? (payload.flows as Record<string, unknown>[]) : [],
    };
  }

  async addFlow(flowPayload: NodeRedAddFlowPayload): Promise<{ id: string }> {
    const info = await this.ready;
    const response = await fetch(`${info.origin}/flow`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'x-nimi-host-key': this.hostKey,
      },
      body: JSON.stringify(flowPayload),
      signal: this.lifetime.signal,
    });
    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      throw new Error(errorText || `Node-RED POST /flow failed with HTTP ${response.status}.`);
    }
    const result = (await response.json()) as { id?: unknown };
    if (typeof result.id !== 'string' || !result.id) {
      throw new Error('Node-RED POST /flow did not return a flow id.');
    }
    return { id: result.id };
  }

  async stop(): Promise<void> {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.lifetime.abort();

    const redInstance = this.red;
    this.red = undefined;
    if (redInstance) {
      try {
        await redInstance.stop();
      } catch {
        // Ignore shutdown errors during process teardown.
      }
    }

    const serverInstance = this.server;
    this.server = undefined;
    if (serverInstance) {
      await new Promise<void>((resolve) => {
        try {
          serverInstance.close(() => resolve());
          serverInstance.closeAllConnections?.();
        } catch {
          resolve();
        }
      });
    }
  }
}
