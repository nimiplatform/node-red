import path from 'node:path';
import { existsSync, statSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { app, BrowserWindow, ipcMain, Menu, net, protocol, session, shell, webContents } from 'electron';
import { configureNimiElectronAppHostProfile } from '@nimiplatform/kit/shell/electron/host-profile';
import {
  isNimiNodeRedApiPath,
  isNodeRedAdminPath,
  NodeRedBackend,
  NODERED_ADMIN_ROOT,
  resolveRendererAssetPath,
  type NodeRedAddFlowPayload,
  type NodeRedReadyInfo,
} from './backend.js';

declare const __NIMI_ELECTRON_PRODUCTION__: boolean;

// Bind user data, session data and temp to the Nimi-assigned Host profile before
// any session, window, or embedded Node-RED runtime initializes.
try {
  configureNimiElectronAppHostProfile(app);
} catch (error) {
  process.stderr.write(`[nimi-app-host-profile] ${error instanceof Error ? error.message : String(error)}\n`);
  app.exit(78);
  throw error;
}

const {
  createNimiElectronAppChromeHost,
  isAllowedElectronRendererUrl,
  NIMI_ELECTRON_APP_ASSET_PROTOCOL_REGISTRATION,
  registerNimiElectronAppBridge,
} = await import('@nimiplatform/kit/shell/electron/main');

const APP_ID = 'io.github.nimiplatform.node-red';
const NATIVE_BUNDLE_IDENTIFIER = 'ai.nimi.apps.io.github.nimiplatform.node-red';
const IS_PRODUCTION_BUNDLE = typeof __NIMI_ELECTRON_PRODUCTION__ !== 'undefined'
  && __NIMI_ELECTRON_PRODUCTION__;
const currentDir = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(currentDir, '..');
const appIconPath = path.join(
  currentDir,
  process.platform === 'win32'
    ? 'app-icon.ico'
    : process.platform === 'darwin'
      ? 'app-icon-macos.png'
      : 'app-icon.png',
);
if (IS_PRODUCTION_BUNDLE && !existsSync(appIconPath)) {
  throw new Error('Packaged App icon is missing.');
}
const windowIcon = existsSync(appIconPath) ? appIconPath : undefined;
const preloadPath = path.join(currentDir, 'preload.cjs');
const productionRendererUrl = 'https://node-red.invalid/';
const developmentRendererUrl = readDevelopmentRendererUrl();
const rendererUrl = developmentRendererUrl || productionRendererUrl;
const allowedRendererUrls = [rendererUrl];

let resettingRenderer = false;
let quitting = false;
let backend: NodeRedBackend | undefined;
let adminAuthHookInstalled = false;
const appWebContentsIds = new Set<number>();

app.setName('Node-RED');
if (process.platform === 'win32') {
  app.setAppUserModelId(IS_PRODUCTION_BUNDLE ? NATIVE_BUNDLE_IDENTIFIER : `ai.nimi.dev.apps.${APP_ID}`);
}

const chromeHost = createNimiElectronAppChromeHost({
  metadata: { name: 'Node-RED', version: '5.0.11' },
  allowedRendererUrls,
  app,
  titleBarStyle: 'native',
  menu: {
    buildFromTemplate: (template) => Menu.buildFromTemplate(template as Electron.MenuItemConstructorOptions[]),
    setApplicationMenu: (menu) => Menu.setApplicationMenu(menu as Electron.Menu | null),
  },
});

protocol.registerSchemesAsPrivileged([
  NIMI_ELECTRON_APP_ASSET_PROTOCOL_REGISTRATION,
]);

function isSafeExternalUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function jsonApiResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': "sandbox; default-src 'none'",
      'x-content-type-options': 'nosniff',
    },
  });
}

async function ensureBackendReady(rendererOrigin: string): Promise<NodeRedReadyInfo> {
  const activeBackend = backend;
  if (!activeBackend) {
    throw new Error('Embedded Node-RED runtime is not running.');
  }
  const info = await activeBackend.waitForReady();
  if (!adminAuthHookInstalled && backend === activeBackend) {
    adminAuthHookInstalled = true;
    const adminFilterUrls = [
      `http://${info.host}${NODERED_ADMIN_ROOT}`,
      `http://${info.host}${NODERED_ADMIN_ROOT}/*`,
      `ws://${info.host}${NODERED_ADMIN_ROOT}/*`,
    ];
    session.defaultSession.webRequest.onBeforeSendHeaders(
      { urls: adminFilterUrls },
      (details, callback) => {
        const parsed = safeParseUrl(details.url);
        const headers = { ...details.requestHeaders };
        const allowedInitiator = !details.initiatorOrigin
          || details.initiatorOrigin === rendererOrigin
          || details.initiatorOrigin === info.origin;
        const isAppWindowRequest = typeof details.webContentsId === 'number'
          && appWebContentsIds.has(details.webContentsId);

        if (
          backend === activeBackend
          && isAppWindowRequest
          && allowedInitiator
          && parsed
          && parsed.host === info.host
          && isNodeRedAdminPath(parsed.pathname)
        ) {
          for (const key of Object.keys(headers)) {
            if (key.toLowerCase() === 'authorization') {
              delete headers[key];
            }
          }
          headers['Authorization'] = `Bearer ${activeBackend.getAdminToken()}`;
        }
        callback({ requestHeaders: headers });
      },
    );
  }
  return info;
}

async function handleNimiNodeRedApi(
  pathname: string,
  request: Request,
  rendererOrigin: string,
): Promise<Response> {
  if (!backend) {
    return jsonApiResponse({ ok: false, error: 'Embedded Node-RED runtime is not running.' }, 503);
  }

  try {
    if (pathname === '/api/nimi-nodered/runtime-info' && request.method === 'GET') {
      const info = await ensureBackendReady(rendererOrigin);
      return jsonApiResponse({
        ok: true,
        editorUrl: info.editorUrl,
        port: info.port,
        userDir: info.userDir,
      });
    }

    if (pathname === '/api/nimi-nodered/flows' && request.method === 'GET') {
      const data = await backend.getFlows();
      return jsonApiResponse({ ok: true, rev: data.rev, flows: data.flows });
    }

    if (pathname === '/api/nimi-nodered/flow' && request.method === 'POST') {
      const body = (await request.json()) as Partial<NodeRedAddFlowPayload> | null;
      if (
        !body
        || typeof body !== 'object'
        || typeof body.label !== 'string'
        || !body.label.trim()
        || !Array.isArray(body.nodes)
        || body.nodes.length === 0
      ) {
        return jsonApiResponse(
          { ok: false, error: 'Flow payload requires a non-empty label and nodes array.' },
          400,
        );
      }
      const created = await backend.addFlow({
        label: body.label.trim(),
        ...(typeof body.info === 'string' ? { info: body.info } : {}),
        ...(typeof body.disabled === 'boolean' ? { disabled: body.disabled } : {}),
        ...(Array.isArray(body.env) ? { env: body.env } : {}),
        nodes: body.nodes,
        ...(Array.isArray(body.configs) ? { configs: body.configs } : {}),
      });
      return jsonApiResponse({ ok: true, id: created.id });
    }

    if (pathname === '/api/nimi-nodered/open-data-dir' && request.method === 'POST') {
      await shell.openPath(backend.getUserDir());
      return jsonApiResponse({ ok: true, userDir: backend.getUserDir() });
    }

    return jsonApiResponse({ ok: false, error: 'Unknown Node-RED host API endpoint.' }, 404);
  } catch (error) {
    return jsonApiResponse(
      { ok: false, error: error instanceof Error ? error.message : 'Node-RED host API request failed.' },
      400,
    );
  }
}

void app.whenReady().then(async () => {
  if (process.platform === 'darwin' && !IS_PRODUCTION_BUNDLE && windowIcon) {
    app.dock?.setIcon(windowIcon);
  }

  const renderer = new URL(rendererUrl);
  backend = new NodeRedBackend(appRoot, app.getPath('userData'), {
    allowedFrameAncestors: [renderer.origin],
  });
  void ensureBackendReady(renderer.origin).catch((error: unknown) => {
    process.stderr.write(`[nodered-backend] ${error instanceof Error ? error.message : String(error)}\n`);
  });

  registerNimiElectronAppBridge({
    chromeHost,
    appId: APP_ID,
    allowedRendererUrls,
    assetMediaPlatform: { protocol, webRequest: session.defaultSession.webRequest, webContents },
    ipcMain,
    onSessionInvalidated: resetAccountScopedRenderer,
  });

  protocol.handle(renderer.protocol.slice(0, -1), async (request) => {
    const url = new URL(request.url);

    // In dev mode (http://), pass requests for the embedded Node-RED loopback server through,
    // attaching the main-owned admin Bearer token exclusively to /_admin paths.
    if (developmentRendererUrl && backend?.getHost() && url.host === backend.getHost()) {
      if (isNodeRedAdminPath(url.pathname)) {
        const origin = request.headers.get('origin');
        const backendOrigin = backend.getOrigin();
        if (origin && origin !== renderer.origin && origin !== backendOrigin) {
          return new Response(null, { status: 403 });
        }
        const headers = new Headers(request.headers);
        headers.set('authorization', `Bearer ${backend.getAdminToken()}`);
        const method = request.method.toUpperCase();
        const bodyBytes = method !== 'GET' && method !== 'HEAD' ? await request.arrayBuffer() : undefined;
        return net.fetch(request.url, {
          method,
          headers,
          ...(bodyBytes && bodyBytes.byteLength > 0 ? { body: bodyBytes } : {}),
          redirect: 'manual',
          bypassCustomProtocolHandlers: true,
        });
      }
      return net.fetch(request, { bypassCustomProtocolHandlers: true });
    }

    if (url.host !== renderer.host) {
      return new Response(null, { status: 403 });
    }

    const origin = request.headers.get('origin');
    const isCrossSite = (origin && origin !== renderer.origin)
      || request.headers.get('sec-fetch-site') === 'cross-site';

    if (isNimiNodeRedApiPath(url.pathname)) {
      if (isCrossSite) {
        return new Response(null, { status: 403 });
      }
      return handleNimiNodeRedApi(url.pathname, request, renderer.origin);
    }

    if (developmentRendererUrl) {
      return net.fetch(request, { bypassCustomProtocolHandlers: true });
    }

    const baseDir = path.join(appRoot, 'dist', 'renderer');
    const resolvedFile = resolveRendererAssetPath(baseDir, url.pathname);
    if (!resolvedFile) {
      return new Response(null, { status: 400 });
    }
    if (existsSync(resolvedFile) && statSync(resolvedFile).isFile()) {
      return net.fetch(pathToFileURL(resolvedFile).href);
    }
    return new Response(null, { status: 404 });
  });

  await createMainWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      void createMainWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && !resettingRenderer && BrowserWindow.getAllWindows().length === 0) {
    app.quit();
  }
});

app.on('before-quit', () => {
  quitting = true;
  if (adminAuthHookInstalled) {
    adminAuthHookInstalled = false;
    session.defaultSession.webRequest.onBeforeSendHeaders(null);
  }
  const activeBackend = backend;
  backend = undefined;
  if (activeBackend) {
    void activeBackend.stop();
  }
});

function resetAccountScopedRenderer(): void {
  const windows = BrowserWindow.getAllWindows();
  if (quitting || windows.length === 0) {
    return;
  }
  resettingRenderer = true;
  try {
    for (const win of windows) {
      win.destroy();
    }
    void createMainWindow().catch((error: unknown) => {
      process.stderr.write(`[nimi-app-session-reset] ${error instanceof Error ? error.message : String(error)}\n`);
    });
  } finally {
    resettingRenderer = false;
  }
}

async function createMainWindow(): Promise<void> {
  const renderer = new URL(rendererUrl);
  const win = new BrowserWindow({
    width: 1400,
    height: 880,
    minWidth: 640,
    minHeight: 560,
    title: 'Node-RED',
    icon: windowIcon,
    autoHideMenuBar: true,
    backgroundColor: '#f3f3f3',
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  const webContentsId = win.webContents.id;
  appWebContentsIds.add(webContentsId);
  win.on('closed', () => {
    appWebContentsIds.delete(webContentsId);
  });
  chromeHost.bindWindow(win);

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalUrl(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (event, url) => {
    const parsed = safeParseUrl(url);
    if (
      !parsed
      || !isAllowedElectronRendererUrl(url, allowedRendererUrls)
      || isNimiNodeRedApiPath(parsed.pathname)
    ) {
      event.preventDefault();
      if (parsed && parsed.origin !== renderer.origin && isSafeExternalUrl(url)) {
        void shell.openExternal(url);
      }
    }
  });

  win.webContents.on('will-frame-navigate', (event) => {
    if (event.isMainFrame || event.url === 'about:blank') {
      return;
    }
    const parsed = safeParseUrl(event.url);
    if (!parsed) {
      event.preventDefault();
      return;
    }
    const backendOrigin = backend?.getOrigin();
    const isEmbeddedNodeRed = Boolean(
      backendOrigin
      && parsed.origin === backendOrigin
      && isNodeRedAdminPath(parsed.pathname),
    );
    if (!isEmbeddedNodeRed) {
      event.preventDefault();
      if (parsed.origin !== renderer.origin && isSafeExternalUrl(event.url)) {
        void shell.openExternal(event.url);
      }
    }
  });

  try {
    await win.loadURL(rendererUrl);
  } catch (error) {
    if (!win.isDestroyed()) {
      throw error;
    }
  }
}

function safeParseUrl(rawUrl: string): URL | null {
  try {
    return new URL(rawUrl);
  } catch {
    return null;
  }
}

function readDevelopmentRendererUrl(): string {
  const flag = '--nimi-dev-renderer-url';
  const prefix = '--nimi-dev-renderer-url=';
  const hasDevelopmentRendererArgument = process.argv.some((value) => value === flag || value.startsWith(prefix));
  if (IS_PRODUCTION_BUNDLE && hasDevelopmentRendererArgument) {
    throw new Error('The production Electron bundle rejects --nimi-dev-renderer-url.');
  }
  if (process.argv.includes(flag)) {
    throw new Error('Nimi development renderer URL is missing.');
  }
  const values = process.argv.filter((value) => value.startsWith(prefix));
  if (values.length === 0) {
    return '';
  }
  if (values.length !== 1) {
    throw new Error('Nimi development renderer URL must be singular.');
  }
  const selected = values[0];
  if (!selected) {
    throw new Error('Nimi development renderer URL is missing.');
  }
  const raw = selected.slice(prefix.length);
  const parsed = new URL(raw);
  if (
    parsed.protocol !== 'http:'
    || !['127.0.0.1', 'localhost', '[::1]', '::1'].includes(parsed.hostname.toLowerCase())
    || !parsed.port
    || parsed.username
    || parsed.password
    || (parsed.pathname !== '/' && parsed.pathname !== '')
    || parsed.search
    || parsed.hash
  ) {
    throw new Error('Nimi development renderer URL must be exact loopback.');
  }
  return parsed.origin;
}
