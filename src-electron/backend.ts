import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { DEFAULT_STARTER_FLOWS } from './starter-flow.js';

export const NIMI_NODERED_API_PREFIX = '/api/nimi-nodered/';
export const NODERED_ADMIN_ROOT = '/_admin';
export const NODERED_COMMS_PATH = `${NODERED_ADMIN_ROOT}/comms`;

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
  readonly adminRoot: string;
  readonly editorUrl: string;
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

export function isNodeRedAdminPath(pathname: string): boolean {
  return pathname === NODERED_ADMIN_ROOT || pathname.startsWith(`${NODERED_ADMIN_ROOT}/`);
}

export function resolveRendererAssetPath(
  baseDir: string,
  rawPathname: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  let decoded: string;
  try {
    decoded = rawPathname === '/' ? '/index.html' : decodeURIComponent(rawPathname);
  } catch {
    return null;
  }

  if (!decoded.startsWith('/') || decoded.includes('\0') || decoded.includes('\\')) {
    return null;
  }

  if (decoded.split('/').includes('..')) {
    return null;
  }

  const normalizedPosix = path.posix.normalize(decoded);
  if (normalizedPosix === '..' || normalizedPosix.startsWith('/..') || !normalizedPosix.startsWith('/')) {
    return null;
  }

  const resolvedBase = path.resolve(baseDir);
  const resolvedFile = path.resolve(resolvedBase, `.${normalizedPosix}`);
  const basePrefix = resolvedBase.endsWith(path.sep) ? resolvedBase : `${resolvedBase}${path.sep}`;
  const candidateCheck = platform === 'win32' ? resolvedFile.toLowerCase() : resolvedFile;
  const prefixCheck = platform === 'win32' ? basePrefix.toLowerCase() : basePrefix;
  if (!candidateCheck.startsWith(prefixCheck)) {
    return null;
  }
  return resolvedFile;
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
  private readonly adminToken = randomBytes(32).toString('hex');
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

  getAdminToken(): string {
    return this.adminToken;
  }

  private verifyAdminToken(candidate: string): boolean {
    const expectedBuffer = Buffer.from(this.adminToken, 'utf8');
    const candidateBuffer = Buffer.from(candidate, 'utf8');
    if (expectedBuffer.length !== candidateBuffer.length) {
      return false;
    }
    return timingSafeEqual(expectedBuffer, candidateBuffer);
  }

  private extractBearerToken(authorizationHeader: string | string[] | undefined): string | null {
    if (typeof authorizationHeader !== 'string' || !authorizationHeader.startsWith('Bearer ')) {
      return null;
    }
    const token = authorizationHeader.slice('Bearer '.length);
    if (!token || /\s/u.test(token)) {
      return null;
    }
    return token;
  }

  private rejectUpgrade(
    socket: Duplex,
    statusCode: 400 | 401 | 403 | 503,
    statusText: string,
  ): false {
    try {
      if (!socket.destroyed && socket.writable) {
        socket.end(`HTTP/1.1 ${statusCode} ${statusText}\r\nConnection: close\r\n\r\n`);
      }
    } catch {
      // Ignore write errors while tearing down rejected upgrade sockets.
    }
    socket.destroy();
    return false;
  }

  private allowUpgradeRequest(req: IncomingMessage, socket: Duplex): boolean {
    let pathname: string;
    try {
      pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    } catch {
      return this.rejectUpgrade(socket, 400, 'Bad Request');
    }

    // Leave user-authored websocket in nodes on httpNodeRoot ('/') untouched.
    if (!isNodeRedAdminPath(pathname)) {
      return true;
    }

    const bound = this.readyInfo;
    if (!bound) {
      return this.rejectUpgrade(socket, 503, 'Service Unavailable');
    }

    const hostHeader = (req.headers.host || '').toLowerCase();
    if (hostHeader !== bound.host) {
      return this.rejectUpgrade(socket, 403, 'Forbidden');
    }

    const originHeader = req.headers.origin;
    if (typeof originHeader === 'string' && originHeader !== bound.origin) {
      return this.rejectUpgrade(socket, 403, 'Forbidden');
    }

    const token = this.extractBearerToken(req.headers.authorization);
    if (!token || !this.verifyAdminToken(token)) {
      return this.rejectUpgrade(socket, 401, 'Unauthorized');
    }

    return true;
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
    const originalEmit = server.emit.bind(server) as (
      eventName: string | symbol,
      ...args: unknown[]
    ) => boolean;
    server.emit = ((eventName: string | symbol, ...args: unknown[]): boolean => {
      if (eventName === 'upgrade') {
        const [req, socket] = args as [IncomingMessage, Duplex];
        if (!this.allowUpgradeRequest(req, socket)) {
          return true;
        }
      }
      return originalEmit(eventName, ...args);
    }) as typeof server.emit;
    this.server = server;

    const frameAncestorsHeader = this.allowedFrameAncestors.length > 0
      ? `frame-ancestors 'self' ${this.allowedFrameAncestors.join(' ')}`
      : null;

    const adminMiddleware = (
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
      httpAdminRoot: NODERED_ADMIN_ROOT,
      httpNodeRoot: '/',
      httpAdminMiddleware: adminMiddleware,
      adminAuth: {
        type: 'credentials',
        users: [],
        tokens: (token: unknown): Promise<{ username: string; permissions: string } | null> => {
          if (typeof token !== 'string' || !this.verifyAdminToken(token)) {
            return Promise.resolve(null);
          }
          return Promise.resolve({
            username: 'nimi-host',
            permissions: '*',
          });
        },
      },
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
        userMenu: false,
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
    expressApp.use(NODERED_ADMIN_ROOT, RED.httpAdmin);
    expressApp.use(NODERED_ADMIN_ROOT, (_req: IncomingMessage, res: ExpressResponseLike) => {
      res.status(404).send('Not found');
    });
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
    const origin = `http://${host}`;
    const info: NodeRedReadyInfo = {
      port,
      host,
      origin,
      adminRoot: NODERED_ADMIN_ROOT,
      editorUrl: `${origin}${NODERED_ADMIN_ROOT}/`,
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
    const response = await fetch(`${info.origin}${NODERED_ADMIN_ROOT}/flows`, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'Node-RED-API-Version': 'v2',
        Authorization: `Bearer ${this.adminToken}`,
      },
      signal: this.lifetime.signal,
    });
    if (!response.ok) {
      throw new Error(`Node-RED GET ${NODERED_ADMIN_ROOT}/flows failed with HTTP ${response.status}.`);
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
    const response = await fetch(`${info.origin}${NODERED_ADMIN_ROOT}/flow`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.adminToken}`,
      },
      body: JSON.stringify(flowPayload),
      signal: this.lifetime.signal,
    });
    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      throw new Error(errorText || `Node-RED POST ${NODERED_ADMIN_ROOT}/flow failed with HTTP ${response.status}.`);
    }
    const result = (await response.json()) as { id?: unknown };
    if (typeof result.id !== 'string' || !result.id) {
      throw new Error(`Node-RED POST ${NODERED_ADMIN_ROOT}/flow did not return a flow id.`);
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
