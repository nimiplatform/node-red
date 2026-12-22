import type { NimiScopeChangeReason } from '@nimiplatform/app-shell';
import { registerNimiShellElements } from '@nimiplatform/app-shell/runtime';

export interface NimiShellSnapshotViewLike {
  readonly viewKey?: string | null;
}

export interface NimiShellSnapshotLike {
  readonly revoked?: boolean;
  readonly view?: NimiShellSnapshotViewLike | null;
}

export interface NimiShellLifecycleTarget extends EventTarget {
  readonly snapshot?: NimiShellSnapshotLike | null;
}

export interface NimiScopeChangeDetail {
  readonly scope: { readonly signal?: AbortSignal } | null;
  readonly viewKey?: string | null;
  readonly retained?: boolean;
  readonly reason?: NimiScopeChangeReason | string;
}

export interface NodeRedScopeLifecycleHandlers {
  readonly onConnected?: (detail: NimiScopeChangeDetail) => void;
  readonly onTransientDisconnect?: (detail: NimiScopeChangeDetail) => void;
  readonly onAccountRevoked?: (detail: NimiScopeChangeDetail) => void;
}

let initialized = false;

function normalizeViewKey(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function readSnapshotViewKey(shellElement: NimiShellLifecycleTarget): string | null {
  return normalizeViewKey(shellElement.snapshot?.view?.viewKey);
}

/**
 * Registers `<nimi-shell>` and `<nimi-model-pill>` once for the native Electron
 * renderer and injects `#nimi-shell-bootstrap` in production bundles when Vite did
 * not pre-inject it during dev serve. Passive startup only — never opens Nimi Center
 * or wipes Node-RED flows or drafts.
 */
export function initNimiShellForNativeRenderer(): void {
  if (initialized || typeof document === 'undefined') {
    return;
  }
  initialized = true;

  if (
    !document.getElementById('nimi-shell-bootstrap')
    && typeof __NIMI_APP_SHELL_BOOTSTRAP__ !== 'undefined'
  ) {
    const script = document.createElement('script');
    script.type = 'application/json';
    script.id = 'nimi-shell-bootstrap';
    script.textContent = JSON.stringify(__NIMI_APP_SHELL_BOOTSTRAP__);
    document.head.appendChild(script);
  }

  registerNimiShellElements();
}

/**
 * Attaches passive App Shell 0.28.0 lifecycle handling to `<nimi-shell>`.
 *
 * CRITICAL SOP RULE:
 * - Uses `snapshot.revoked` (boolean) and `snapshot.view?.viewKey` as the sole
 *   contract for revocation and stable view identity (never treats guest `view === null`
 *   as revocation).
 * - Same-view transient `nimi:scope-change({ scope: null })` MUST NOT wipe user
 *   Node-RED flows, JSON drafts, or generated explanations.
 * - True sign-out, revocation, `session-changed`, direct `viewKey` switch, or explicit
 *   `nimi:revoked` triggers `onAccountRevoked` to stop stale streams and clear
 *   account-scoped AI prose while preserving local Node-RED flows and JSON drafts.
 */
export function attachNodeRedScopeLifecycle(
  shellElement: NimiShellLifecycleTarget | null,
  handlers: NodeRedScopeLifecycleHandlers,
): () => void {
  if (!shellElement) {
    return () => undefined;
  }

  let lastViewKey: string | null = null;
  if (shellElement.snapshot?.revoked === true) {
    handlers.onAccountRevoked?.({
      scope: null,
      viewKey: null,
      retained: false,
      reason: 'revoked',
    });
  } else {
    lastViewKey = readSnapshotViewKey(shellElement);
  }

  const resolveDetailViewKey = (detail: NimiScopeChangeDetail): string | null => {
    if (detail.viewKey !== undefined) {
      return normalizeViewKey(detail.viewKey);
    }
    return readSnapshotViewKey(shellElement);
  };

  const handleScopeChange = (event: Event): void => {
    const detail = (event as CustomEvent<NimiScopeChangeDetail>).detail;
    if (!detail) return;

    const previousViewKey = lastViewKey;
    const nextViewKey = resolveDetailViewKey(detail);
    const viewSwitched = previousViewKey !== null
      && nextViewKey !== null
      && nextViewKey !== previousViewKey;

    if (detail.scope) {
      if (viewSwitched || detail.reason === 'session-changed') {
        lastViewKey = nextViewKey;
        handlers.onAccountRevoked?.({
          scope: null,
          viewKey: nextViewKey,
          retained: false,
          reason: 'session-changed',
        });
      } else if (nextViewKey !== null) {
        lastViewKey = nextViewKey;
      }
      handlers.onConnected?.(detail);
      return;
    }

    const isAccountBoundaryEnd = detail.reason === 'signed-out'
      || detail.reason === 'revoked'
      || detail.reason === 'session-changed'
      || viewSwitched;

    if (isAccountBoundaryEnd) {
      lastViewKey = nextViewKey;
      handlers.onAccountRevoked?.(detail);
      return;
    }

    if (nextViewKey !== null) {
      lastViewKey = nextViewKey;
    }
    // Same-view transient disconnect or manual disconnect: preserve workspace & drafts untouched.
    handlers.onTransientDisconnect?.(detail);
  };

  const handleRevoked = (): void => {
    lastViewKey = null;
    handlers.onAccountRevoked?.({
      scope: null,
      viewKey: null,
      retained: false,
      reason: 'revoked',
    });
  };

  shellElement.addEventListener('nimi:scope-change', handleScopeChange);
  shellElement.addEventListener('nimi:revoked', handleRevoked);

  return () => {
    shellElement.removeEventListener('nimi:scope-change', handleScopeChange);
    shellElement.removeEventListener('nimi:revoked', handleRevoked);
  };
}
