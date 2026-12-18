import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, cp, mkdir, mkdtemp, open, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { packager } from '@electron/packager';
import { build } from 'esbuild';
import { prepareElectronIcons } from './nimi-app-icons.mjs';

const APP_EXECUTABLE_NAME = 'node-red-nimi-shell';
const APP_PRODUCT_NAME = 'Node-RED';

function resolveWindowsResourceVersion(appVersion) {
  const semverPattern = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?(?:\+[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/u;
  if (typeof appVersion !== 'string' || !semverPattern.test(appVersion)) {
    throw new Error(`Windows production packaging requires an exact semantic App version: ${String(appVersion)}`);
  }
  const coreComponents = appVersion.split(/[+-]/u, 1)[0].split('.');
  if (coreComponents.some((component) => BigInt(component) > 65535n)) {
    throw new Error(`Windows production packaging requires App version core components in the 0..65535 range: ${appVersion}`);
  }
  return `${coreComponents.join('.')}.0`;
}

const MACOS_BUILD = process.platform === 'darwin' && process.arch === 'arm64';
const NATIVE_PLATFORM = MACOS_BUILD ? 'darwin' : 'win32';
const NATIVE_ARCH = MACOS_BUILD ? 'arm64' : 'x64';
const NATIVE_BINDING_PACKAGE = MACOS_BUILD
  ? '@nimiplatform/kit-protected-local-darwin-arm64'
  : '@nimiplatform/kit-protected-local-win32-x64';
const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outputRoot = path.join(appRoot, 'dist-electron-package');
const requireFromApp = createRequire(path.join(appRoot, 'package.json'));

if (!MACOS_BUILD && (process.platform !== 'win32' || process.arch !== 'x64')) {
  throw new Error('Electron production packaging requires a windows-x86_64 or macos-aarch64 build host.');
}

const appPackage = JSON.parse(await readFile(path.join(appRoot, 'package.json'), 'utf8'));
const APP_VERSION = appPackage.version;
const RESOURCE_VERSION = MACOS_BUILD ? APP_VERSION : resolveWindowsResourceVersion(APP_VERSION);
for (const sectionName of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
  if (Object.hasOwn(appPackage[sectionName] || {}, NATIVE_BINDING_PACKAGE)) {
    throw new Error('The protected native binding must arrive through the Kit optional dependency.');
  }
}

const electronPackage = JSON.parse(await readFile(requireFromApp.resolve('electron/package.json'), 'utf8'));
const kitEntry = requireFromApp.resolve('@nimiplatform/kit/shell/electron/main');
const kitRoot = await findPackageRoot(kitEntry, '@nimiplatform/kit');
const kitPackage = JSON.parse(await readFile(path.join(kitRoot, 'package.json'), 'utf8'));
if (!Object.hasOwn(kitPackage.optionalDependencies || {}, NATIVE_BINDING_PACKAGE)) {
  throw new Error('Kit does not declare the current-platform protected native binding as optional.');
}
const requireFromKit = createRequire(path.join(kitRoot, 'package.json'));
const nativeEntry = requireFromKit.resolve(NATIVE_BINDING_PACKAGE);
const nativePackageRoot = await findPackageRoot(nativeEntry, NATIVE_BINDING_PACKAGE);

await rm(outputRoot, { recursive: true, force: true });
const stagingParent = path.join(appRoot, '.nimi', 'local', 'build');
await mkdir(stagingParent, { recursive: true });
const stagingRoot = await realpath(await mkdtemp(path.join(stagingParent, 'electron-')));
const productionSourceRoot = path.join(stagingRoot, 'app');
const packagerTempRoot = path.join(stagingRoot, 'packager');
let packageCompleted = false;

try {
  const icons = prepareElectronIcons(appRoot, { required: true });
  const mainBundlePath = path.join(appRoot, 'dist-electron/main.js');
  await build({
    entryPoints: [path.join(appRoot, 'src-electron/main.ts')],
    outfile: mainBundlePath,
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    external: [
      'electron',
      'original-fs',
      'sharp',
      'wlipsync',
      'aliyun-rtc-sdk',
      'simplex-noise',
      'three',
      'hls.js',
      'react',
      'react-dom',
      'react-i18next',
      '@nimiplatform/kit-protected-local-win32-x64',
      '@nimiplatform/kit-protected-local-darwin-arm64',
    ],
    banner: {
      js: "import { createRequire as __nimiCreateRequire } from 'node:module'; const require = __nimiCreateRequire(import.meta.url);",
    },
    define: { __NIMI_ELECTRON_PRODUCTION__: 'true' },
    logLevel: 'silent',
  });
  await verifyNodeSyntax(mainBundlePath);

  const rendererDist = path.join(appRoot, 'dist', 'renderer');
  await realpath(path.join(rendererDist, 'index.html'));
  await realpath(path.join(appRoot, 'dist-electron', 'preload.cjs'));
  await realpath(path.join(appRoot, 'packages', 'node_modules', '@node-red', 'editor-client', 'public', 'red', 'red.min.js'));

  const preloadCheck = await build({
    entryPoints: [path.join(appRoot, 'src-electron/preload.cts')],
    outfile: path.join(stagingRoot, 'preload-check.cjs'),
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    external: ['electron'],
    metafile: true,
    write: false,
    logLevel: 'silent',
  });
  for (const output of Object.values(preloadCheck.metafile?.outputs || {})) {
    for (const imp of output.imports || []) {
      if (imp.external && imp.path.startsWith('@nimiplatform/')) {
        throw new Error(`Electron preload bundle must not retain external Nimi import: ${imp.path}`);
      }
    }
  }

  await mkdir(path.join(productionSourceRoot, 'dist-electron'), { recursive: true });
  const productionManifest = {
    name: appPackage.name,
    version: APP_VERSION,
    main: 'dist-electron/main.js',
    ...(appPackage.license ? { license: appPackage.license } : {}),
    ...(appPackage.author ? { author: appPackage.author } : {}),
  };
  await writeFile(path.join(productionSourceRoot, 'package.json'), `${JSON.stringify(productionManifest, null, 2)}\n`);
  await writeFile(path.join(productionSourceRoot, 'dist-electron', 'package.json'), '{\n  "type": "module"\n}\n');
  await cp(rendererDist, path.join(productionSourceRoot, 'dist', 'renderer'), { recursive: true, force: false });
  await copyFile(path.join(appRoot, 'LICENSE'), path.join(productionSourceRoot, 'LICENSE'));
  await copyFile(mainBundlePath, path.join(productionSourceRoot, 'dist-electron', 'main.js'));
  await copyFile(path.join(appRoot, 'dist-electron', 'preload.cjs'), path.join(productionSourceRoot, 'dist-electron', 'preload.cjs'));
  await copyFile(icons.png, path.join(productionSourceRoot, 'dist-electron', 'app-icon.png'));
  await copyFile(icons.macPng, path.join(productionSourceRoot, 'dist-electron', 'app-icon-macos.png'));
  await copyFile(icons.ico, path.join(productionSourceRoot, 'dist-electron', 'app-icon.ico'));

  // Stage Node-RED internal packages (skipping editor-client/src build sources)
  await stageNodeRedPackages(appRoot, productionSourceRoot);
  // Stage transitive runtime node_modules required by embedded Node-RED
  await stageNodeRedRuntimeDependencies(appRoot, productionSourceRoot);

  // Stage Nimi Kit protected native binding
  const installedNativePackage = path.join(productionSourceRoot, 'node_modules', ...NATIVE_BINDING_PACKAGE.split('/'));
  const nativeDestination = MACOS_BUILD
    ? path.join(stagingRoot, 'nimi-native', 'protected-local')
    : installedNativePackage;
  await mkdir(path.dirname(nativeDestination), { recursive: true });
  await cp(nativePackageRoot, nativeDestination, { recursive: true, dereference: true, force: false });

  await mkdir(packagerTempRoot, { recursive: true });

  const packagePaths = await packager({
    dir: productionSourceRoot,
    icon: MACOS_BUILD ? icons.icns : icons.ico,
    platform: NATIVE_PLATFORM,
    arch: NATIVE_ARCH,
    appBundleId: 'ai.nimi.apps.io.github.nimiplatform.node-red',
    name: APP_EXECUTABLE_NAME,
    executableName: APP_EXECUTABLE_NAME,
    appVersion: RESOURCE_VERSION,
    buildVersion: RESOURCE_VERSION,
    electronVersion: electronPackage.version,
    out: outputRoot,
    tmpdir: packagerTempRoot,
    overwrite: false,
    asar: { unpack: '*.{node,dylib,dll}' },
    extraResource: MACOS_BUILD ? [path.join(stagingRoot, 'nimi-native')] : [],
    prune: false,
    quiet: true,
    derefSymlinks: true,
    ...(MACOS_BUILD ? {
      osxSign: {
        identity: '-',
        identityValidation: false,
        preAutoEntitlements: false,
        preEmbedProvisioningProfile: false,
        strictVerify: true,
        continueOnError: false,
        optionsForFile: () => ({ entitlements: [], hardenedRuntime: false, timestamp: 'none' }),
      },
    } : {}),
    beforeAsar: [async ({ buildPath }) => {
      const packagedManifestPath = path.join(buildPath, 'package.json');
      const packagedManifest = JSON.parse(await readFile(packagedManifestPath, 'utf8'));
      packagedManifest.version = APP_VERSION;
      await writeFile(packagedManifestPath, `${JSON.stringify(packagedManifest, null, 2)}\n`);
    }],
    win32metadata: {
      ...(appPackage.author ? {} : { CompanyName: APP_PRODUCT_NAME }),
      ProductName: APP_PRODUCT_NAME,
      FileDescription: APP_PRODUCT_NAME,
      InternalName: APP_EXECUTABLE_NAME,
      OriginalFilename: `${APP_EXECUTABLE_NAME}.exe`,
      'requested-execution-level': 'asInvoker',
    },
  });

  if (!Array.isArray(packagePaths) || packagePaths.length !== 1) {
    throw new Error('Electron packager returned an ambiguous production package.');
  }
  const expectedPackageRoot = path.join(outputRoot, `${APP_EXECUTABLE_NAME}-${NATIVE_PLATFORM}-${NATIVE_ARCH}`);
  if (path.resolve(packagePaths[0]).toLowerCase() !== path.resolve(expectedPackageRoot).toLowerCase()) {
    throw new Error('Electron packager returned an unexpected production package path.');
  }
  await realpath(MACOS_BUILD
    ? path.join(expectedPackageRoot, `${APP_EXECUTABLE_NAME}.app`, 'Contents', 'MacOS', APP_EXECUTABLE_NAME)
    : path.join(expectedPackageRoot, `${APP_EXECUTABLE_NAME}.exe`));
  const resourcesRoot = MACOS_BUILD
    ? path.join(expectedPackageRoot, `${APP_EXECUTABLE_NAME}.app`, 'Contents', 'Resources')
    : path.join(expectedPackageRoot, 'resources');
  await assertCleanAppBundle(resourcesRoot);
  packageCompleted = true;
  process.stdout.write(`[nimi-app] Electron production package: ${expectedPackageRoot}\n`);
} finally {
  const cleanupTasks = [rm(stagingRoot, { recursive: true, force: true })];
  if (!packageCompleted) cleanupTasks.push(rm(outputRoot, { recursive: true, force: true }));
  await Promise.all(cleanupTasks);
}

async function stageNodeRedPackages(sourceAppRoot, destRoot) {
  const srcPackagesRoot = path.join(sourceAppRoot, 'packages', 'node_modules');
  const destPackagesRoot = path.join(destRoot, 'packages', 'node_modules');
  const editorClientSrcDir = path.join(srcPackagesRoot, '@node-red', 'editor-client', 'src');

  await cp(srcPackagesRoot, destPackagesRoot, {
    recursive: true,
    dereference: true,
    force: false,
    filter: (srcPath) => {
      if (srcPath === editorClientSrcDir || srcPath.startsWith(`${editorClientSrcDir}${path.sep}`)) {
        return false;
      }
      const base = path.basename(srcPath);
      if (base === 'docs' && srcPath.includes(`${path.sep}@node-red${path.sep}`)) {
        return false;
      }
      return true;
    },
  });
}

async function stageNodeRedRuntimeDependencies(sourceAppRoot, destRoot) {
  const skipPackages = new Set([
    'node-red',
    '@node-red/editor-api',
    '@node-red/editor-client',
    '@node-red/nodes',
    '@node-red/registry',
    '@node-red/runtime',
    '@node-red/util',
    '@node-rs/bcrypt',
    'typescript',
    'electron',
  ]);

  const workspaceManifests = [
    path.join(sourceAppRoot, 'packages', 'node_modules', 'node-red', 'package.json'),
    path.join(sourceAppRoot, 'packages', 'node_modules', '@node-red', 'editor-api', 'package.json'),
    path.join(sourceAppRoot, 'packages', 'node_modules', '@node-red', 'editor-client', 'package.json'),
    path.join(sourceAppRoot, 'packages', 'node_modules', '@node-red', 'nodes', 'package.json'),
    path.join(sourceAppRoot, 'packages', 'node_modules', '@node-red', 'registry', 'package.json'),
    path.join(sourceAppRoot, 'packages', 'node_modules', '@node-red', 'runtime', 'package.json'),
    path.join(sourceAppRoot, 'packages', 'node_modules', '@node-red', 'util', 'package.json'),
  ];

  const rootSeeds = new Set();
  for (const manifestPath of workspaceManifests) {
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    for (const depName of Object.keys(manifest.dependencies || {})) {
      if (!skipPackages.has(depName) && !depName.startsWith('@nimiplatform/')) {
        rootSeeds.add(depName);
      }
    }
  }

  const topNodeModules = path.join(destRoot, 'node_modules');
  await mkdir(topNodeModules, { recursive: true });

  const hoistedRealPath = new Map();
  const visitedAtLocation = new Set();

  async function resolvePackageDir(pkgName, fromManifestPath) {
    const req = createRequire(fromManifestPath);
    try {
      const resolvedPkgJson = req.resolve(`${pkgName}/package.json`);
      return await realpath(path.dirname(resolvedPkgJson));
    } catch {
      try {
        const entry = req.resolve(pkgName);
        return await findPackageRoot(entry, pkgName);
      } catch {
        return null;
      }
    }
  }

  async function copyPackageClean(srcDir, destDir, pkgName) {
    await mkdir(path.dirname(destDir), { recursive: true });
    await cp(srcDir, destDir, {
      recursive: true,
      dereference: true,
      force: true,
      filter: (srcPath) => {
        if (srcPath === srcDir) return true;
        const rel = path.relative(srcDir, srcPath).replace(/\\/gu, '/');
        const segments = rel.split('/');
        // Skip nested node_modules (handled explicitly by dependency traversal) and heavy doc folders inside npm.
        if (segments.includes('node_modules')) return false;
        if (pkgName === 'npm' && (segments[0] === 'docs' || segments[0] === 'man')) return false;
        // Never leak wrong-OS native binaries or sharp/typescript payloads.
        if (/\.(?:dylib|so)$/iu.test(rel) && !MACOS_BUILD) return false;
        if (/\.dll$/iu.test(rel) && MACOS_BUILD) return false;
        return true;
      },
    });
  }

  async function visitDependency(pkgName, fromManifestPath, parentDestDir) {
    if (skipPackages.has(pkgName) || pkgName.startsWith('@nimiplatform/') || pkgName.startsWith('@node-rs/')) {
      return;
    }

    const srcRealDir = await resolvePackageDir(pkgName, fromManifestPath);
    if (!srcRealDir || !existsSync(path.join(srcRealDir, 'package.json'))) {
      return;
    }

    let destDir;
    const existingHoisted = hoistedRealPath.get(pkgName);
    if (!existingHoisted) {
      hoistedRealPath.set(pkgName, srcRealDir);
      destDir = path.join(topNodeModules, ...pkgName.split('/'));
    } else if (existingHoisted === srcRealDir) {
      return;
    } else {
      destDir = path.join(parentDestDir, 'node_modules', ...pkgName.split('/'));
    }

    const visitKey = `${destDir}::${srcRealDir}`;
    if (visitedAtLocation.has(visitKey)) {
      return;
    }
    visitedAtLocation.add(visitKey);

    await copyPackageClean(srcRealDir, destDir, pkgName);

    const pkgManifestPath = path.join(srcRealDir, 'package.json');
    const pkgManifest = JSON.parse(await readFile(pkgManifestPath, 'utf8'));
    const childDeps = new Set([
      ...Object.keys(pkgManifest.dependencies || {}),
      ...Object.keys(pkgManifest.optionalDependencies || {}),
    ]);
    for (const childName of childDeps) {
      await visitDependency(childName, pkgManifestPath, destDir);
    }
  }

  const rootManifestPath = path.join(sourceAppRoot, 'package.json');
  const resolvedSeeds = [];
  for (const seed of rootSeeds) {
    const srcRealDir = await resolvePackageDir(seed, rootManifestPath);
    if (!srcRealDir || !existsSync(path.join(srcRealDir, 'package.json'))) {
      continue;
    }
    hoistedRealPath.set(seed, srcRealDir);
    resolvedSeeds.push({ seed, srcRealDir });
  }

  for (const { seed, srcRealDir } of resolvedSeeds) {
    const destDir = path.join(topNodeModules, ...seed.split('/'));
    const visitKey = `${destDir}::${srcRealDir}`;
    visitedAtLocation.add(visitKey);
    await copyPackageClean(srcRealDir, destDir, seed);

    const pkgManifestPath = path.join(srcRealDir, 'package.json');
    const pkgManifest = JSON.parse(await readFile(pkgManifestPath, 'utf8'));
    const childDeps = new Set([
      ...Object.keys(pkgManifest.dependencies || {}),
      ...Object.keys(pkgManifest.optionalDependencies || {}),
    ]);
    for (const childName of childDeps) {
      await visitDependency(childName, pkgManifestPath, destDir);
    }
  }
}

async function verifyNodeSyntax(scriptPath) {
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--check', scriptPath], { stdio: 'inherit', windowsHide: true });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) { resolve(); return; }
      reject(new Error(`Node syntax check failed for ${scriptPath} (${signal || `exit ${String(code)}`}).`));
    });
  });
}

async function listAsarPaths(asarPath) {
  const handle = await open(asarPath, 'r');
  try {
    const headerPrefix = Buffer.alloc(16);
    const prefixRead = await handle.read(headerPrefix, 0, 16, 0);
    if (prefixRead.bytesRead !== 16) throw new Error('Invalid app.asar header.');
    const jsonLength = headerPrefix.readUInt32LE(12);
    if (jsonLength === 0 || jsonLength > 64 * 1024 * 1024) throw new Error('Invalid app.asar header length.');
    const jsonBuffer = Buffer.alloc(jsonLength);
    const jsonRead = await handle.read(jsonBuffer, 0, jsonLength, 16);
    if (jsonRead.bytesRead !== jsonLength) throw new Error('Truncated app.asar header.');
    const root = JSON.parse(jsonBuffer.toString('utf8'));
    const entries = [];
    const walk = (node, prefix) => {
      for (const [name, child] of Object.entries(node?.files || {})) {
        const next = prefix ? `${prefix}/${name}` : name;
        if (child && typeof child === 'object' && child.files) walk(child, next);
        else entries.push(next);
      }
    };
    walk(root, '');
    return entries;
  } finally {
    await handle.close();
  }
}

async function listTreePaths(rootDir, prefix = '') {
  let items;
  try {
    items = await readdir(rootDir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  const paths = [];
  for (const item of items) {
    const rel = prefix ? `${prefix}/${item.name}` : item.name;
    if (item.isDirectory()) paths.push(...(await listTreePaths(path.join(rootDir, item.name), rel)));
    else paths.push(rel);
  }
  return paths;
}

async function assertCleanAppBundle(resourcesRoot) {
  const asarPaths = await listAsarPaths(path.join(resourcesRoot, 'app.asar'));
  const unpackedPaths = await listTreePaths(path.join(resourcesRoot, 'app.asar.unpacked'));
  const allPaths = [...asarPaths, ...unpackedPaths];
  const forbiddenPatterns = [
    /(?:^|\/)@electron-internal(?:\/|$)/,
    /(?:^|\/)node_modules\/typescript(?:\/|$)/,
    /(?:^|\/)@img\/sharp-/,
    ...(MACOS_BUILD
      ? [/\.dll$/i, /(?:^|\/)kit-protected-local-win32-x64(?:\/|$)/, /win32-x64.*\.node$/i, /linux-.*\.node$/i]
      : [/\.dylib$/i, /(?:^|\/)kit-protected-local-darwin-arm64(?:\/|$)/, /darwin-arm64.*\.node$/i, /linux-.*\.node$/i]),
  ];
  for (const entryPath of allPaths) {
    for (const pattern of forbiddenPatterns) {
      if (pattern.test(entryPath)) {
        throw new Error(`Unexpected contaminated payload entry in Electron bundle: ${entryPath}`);
      }
    }
  }
}

async function findPackageRoot(entry, expectedName) {
  let current = path.dirname(await realpath(entry));
  for (;;) {
    const manifestPath = path.join(current, 'package.json');
    try {
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
      if (manifest.name === expectedName) return current;
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    const parent = path.dirname(current);
    if (parent === current) throw new Error(`Unable to locate installed package ${expectedName}.`);
    current = parent;
  }
}
