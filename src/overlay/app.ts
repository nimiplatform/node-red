import {
  ARCHITECT_SLOT_ID,
  runNodeRedAiStream,
  type NodeRedAiMode,
} from '../nimi/architect.js';
import { validateFlowJsonText } from '../nimi/flow-schema.js';
import {
  deployNodeRedFlow,
  fetchActiveNodeRedFlows,
  fetchNodeRedRuntimeInfo,
  openNodeRedDataDir,
} from '../nimi/nodered-api.js';
import { attachNodeRedScopeLifecycle } from '../nimi/shell-bootstrap.js';

const SPARK_ICON_SVG = `<svg class="nodered-ai-trigger-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z"/>
  <path d="M19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9L19 15z"/>
</svg>`;

const FLOW_QUICK_PROMPTS = [
  {
    label: 'HTTP Status Monitor',
    prompt: 'Every 5 minutes check a local HTTP status endpoint, format a concise JSON summary in a function node, and log it to debug.',
  },
  {
    label: 'Webhook JSON Router',
    prompt: 'Create an HTTP In POST /webhook endpoint that inspects msg.payload.level with a switch node (error vs info), logs to debug, and returns HTTP 200 JSON.',
  },
  {
    label: 'Sensor Alert Pipeline',
    prompt: 'Simulate a temperature sensor every 10 seconds with inject and function nodes, filter readings above 30C with a switch node, and output alerts to debug.',
  },
] as const;

export interface NodeRedOverlayController {
  readonly openDrawer: (mode?: NodeRedAiMode) => void;
  readonly closeDrawer: () => void;
  readonly getMode: () => NodeRedAiMode;
  readonly getGenerateOutputText: () => string;
  readonly getExplainOutputText: () => string;
  readonly getFlowJsonDraft: () => string;
  readonly destroy: () => void;
}

/**
 * Safely renders lightweight markdown prose (headings, bullets, fenced code blocks,
 * paragraphs) into DOM nodes without ever assigning untrusted raw HTML.
 */
function renderSafeMarkdownInto(container: HTMLElement, text: string, emptyHint: string): void {
  container.replaceChildren();
  const trimmed = text.trim();
  if (!trimmed) {
    const p = document.createElement('p');
    p.className = 'nodered-ai-output-empty';
    p.textContent = emptyHint;
    container.appendChild(p);
    return;
  }

  const lines = trimmed.split(/\r?\n/u);
  let activeList: HTMLUListElement | null = null;
  let inCodeBlock = false;
  let codeLines: string[] = [];

  const flushList = (): void => {
    activeList = null;
  };

  for (const rawLine of lines) {
    if (rawLine.trim().startsWith('```')) {
      flushList();
      if (inCodeBlock) {
        const pre = document.createElement('pre');
        pre.textContent = codeLines.join('\n');
        container.appendChild(pre);
        codeLines = [];
        inCodeBlock = false;
      } else {
        inCodeBlock = true;
      }
      continue;
    }

    if (inCodeBlock) {
      codeLines.push(rawLine);
      continue;
    }

    const line = rawLine.trim();
    if (!line) {
      flushList();
      continue;
    }

    const headingMatch = line.match(/^#{1,4}\s+(.+)$/u);
    if (headingMatch?.[1]) {
      flushList();
      const h = document.createElement('h4');
      h.textContent = headingMatch[1].replace(/\*\*/gu, '');
      container.appendChild(h);
      continue;
    }

    const bulletMatch = line.match(/^[-*•]\s+(.+)$/u);
    if (bulletMatch?.[1]) {
      if (!activeList) {
        activeList = document.createElement('ul');
        container.appendChild(activeList);
      }
      const li = document.createElement('li');
      li.textContent = bulletMatch[1].replace(/\*\*/gu, '');
      activeList.appendChild(li);
      continue;
    }

    flushList();
    const p = document.createElement('p');
    p.textContent = line.replace(/\*\*/gu, '');
    container.appendChild(p);
  }

  if (inCodeBlock && codeLines.length > 0) {
    const pre = document.createElement('pre');
    pre.textContent = codeLines.join('\n');
    container.appendChild(pre);
  }
}

export function mountNodeRedOverlayApp(
  mountPoint: HTMLElement,
  options: {
    readonly skipIframeBoot?: boolean;
    readonly requireRuntime?: Parameters<typeof runNodeRedAiStream>[0]['requireRuntime'];
  } = {},
): NodeRedOverlayController {
  mountPoint.replaceChildren();

  const root = document.createElement('div');
  root.className = 'nodered-shell-root';

  const iframe = document.createElement('iframe');
  iframe.className = 'nodered-viewport';
  iframe.dataset.testid = 'nodered-viewport';
  iframe.title = 'Node-RED Flow Studio';

  const bootOverlay = document.createElement('div');
  bootOverlay.className = 'nodered-boot-overlay';
  if (options.skipIframeBoot) {
    bootOverlay.classList.add('is-hidden');
  }
  const spinner = document.createElement('div');
  spinner.className = 'nodered-boot-spinner';
  const bootText = document.createElement('span');
  bootText.textContent = 'Starting Node-RED runtime…';
  bootOverlay.append(spinner, bootText);

  // Subtle floating trigger button (single non-intrusive entry point)
  const triggerBtn = document.createElement('button');
  triggerBtn.type = 'button';
  triggerBtn.className = 'nodered-ai-trigger';
  triggerBtn.dataset.testid = 'nimi-nodered-ai-btn';
  triggerBtn.setAttribute('aria-label', 'Open AI Flow Architect');
  triggerBtn.setAttribute('aria-expanded', 'false');
  triggerBtn.innerHTML = `${SPARK_ICON_SVG}<span>Flow Architect</span>`;

  // Slide-over drawer backdrop + panel
  const backdrop = document.createElement('div');
  backdrop.className = 'nodered-ai-backdrop';

  const drawer = document.createElement('aside');
  drawer.className = 'nodered-ai-drawer';
  drawer.dataset.testid = 'nimi-nodered-ai-drawer';
  drawer.setAttribute('aria-label', 'AI Flow Architect');
  drawer.setAttribute('aria-hidden', 'true');

  // Header
  const header = document.createElement('div');
  header.className = 'nodered-ai-header';
  const headerLeft = document.createElement('div');
  headerLeft.className = 'nodered-ai-header-left';
  const titleEl = document.createElement('h2');
  titleEl.className = 'nodered-ai-title';
  titleEl.textContent = 'AI Flow Architect';
  const modelPill = document.createElement('nimi-model-pill');
  modelPill.setAttribute('slot-id', ARCHITECT_SLOT_ID);
  headerLeft.append(titleEl, modelPill);

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'nodered-ai-close';
  closeBtn.dataset.testid = 'nimi-nodered-ai-close';
  closeBtn.setAttribute('aria-label', 'Close drawer');
  closeBtn.textContent = '×';
  header.append(headerLeft, closeBtn);

  // Mode Tabs
  const tabs = document.createElement('div');
  tabs.className = 'nodered-ai-tabs';
  tabs.setAttribute('role', 'tablist');

  const generateTabBtn = document.createElement('button');
  generateTabBtn.type = 'button';
  generateTabBtn.className = 'nodered-ai-tab is-active';
  generateTabBtn.dataset.testid = 'nimi-mode-generate';
  generateTabBtn.setAttribute('role', 'tab');
  generateTabBtn.setAttribute('aria-selected', 'true');
  generateTabBtn.textContent = 'Generate Flow';

  const explainTabBtn = document.createElement('button');
  explainTabBtn.type = 'button';
  explainTabBtn.className = 'nodered-ai-tab';
  explainTabBtn.dataset.testid = 'nimi-mode-explain';
  explainTabBtn.setAttribute('role', 'tab');
  explainTabBtn.setAttribute('aria-selected', 'false');
  explainTabBtn.textContent = 'Explain Active Flows';

  tabs.append(generateTabBtn, explainTabBtn);

  // Drawer body
  const body = document.createElement('div');
  body.className = 'nodered-ai-body';

  const inputGroup = document.createElement('div');
  inputGroup.className = 'nodered-ai-input-group';

  const promptTextarea = document.createElement('textarea');
  promptTextarea.className = 'nodered-ai-textarea';
  promptTextarea.dataset.testid = 'nimi-architect-prompt';
  promptTextarea.placeholder = 'Describe the Node-RED automation flow to build (e.g. "Every 5 minutes check a local HTTP status endpoint, format JSON summary, and log to debug")…';

  const chipsRow = document.createElement('div');
  chipsRow.className = 'nodered-ai-chips';
  for (const preset of FLOW_QUICK_PROMPTS) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'nodered-ai-chip';
    chip.textContent = preset.label;
    chip.addEventListener('click', () => {
      promptTextarea.value = preset.prompt;
      promptTextarea.focus();
    });
    chipsRow.appendChild(chip);
  }

  const actionsRow = document.createElement('div');
  actionsRow.className = 'nodered-ai-actions';

  const runBtn = document.createElement('button');
  runBtn.type = 'button';
  runBtn.className = 'nodered-btn nodered-btn-primary';
  runBtn.dataset.testid = 'nimi-architect-run-btn';
  runBtn.textContent = 'Generate Flow';

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'nodered-btn is-hidden';
  cancelBtn.dataset.testid = 'nimi-architect-cancel-btn';
  cancelBtn.textContent = 'Cancel';

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'nodered-btn nodered-btn-ghost is-hidden';
  copyBtn.dataset.testid = 'nimi-architect-copy-btn';
  copyBtn.textContent = 'Copy';

  actionsRow.append(runBtn, cancelBtn, copyBtn);
  inputGroup.append(promptTextarea, chipsRow, actionsRow);

  const outputBox = document.createElement('div');
  outputBox.className = 'nodered-ai-output is-compact';
  outputBox.dataset.testid = 'nimi-architect-output';
  outputBox.setAttribute('aria-live', 'polite');

  // Flow JSON preview & deploy section (visible in Generate Flow mode)
  const jsonSection = document.createElement('div');
  jsonSection.className = 'nodered-json-section';

  const jsonToolbar = document.createElement('div');
  jsonToolbar.className = 'nodered-json-toolbar';
  const jsonLabel = document.createElement('span');
  jsonLabel.className = 'nodered-json-label';
  jsonLabel.textContent = 'Flow JSON (POST /flow)';
  const clearJsonBtn = document.createElement('button');
  clearJsonBtn.type = 'button';
  clearJsonBtn.className = 'nodered-btn nodered-btn-ghost';
  clearJsonBtn.textContent = 'Clear';
  jsonToolbar.append(jsonLabel, clearJsonBtn);

  const flowJsonEditor = document.createElement('textarea');
  flowJsonEditor.className = 'nodered-json-editor';
  flowJsonEditor.dataset.testid = 'nimi-nodered-flow-json';
  flowJsonEditor.spellcheck = false;
  flowJsonEditor.placeholder = 'Generated Node-RED flow JSON will appear here for review before deploying…';

  const statusLine = document.createElement('div');
  statusLine.className = 'nodered-status-line';
  statusLine.dataset.testid = 'nimi-nodered-status';

  const jsonFooter = document.createElement('div');
  jsonFooter.className = 'nodered-json-footer';

  const jsonFooterLeft = document.createElement('div');
  jsonFooterLeft.className = 'nodered-json-footer-left';

  const validateBtn = document.createElement('button');
  validateBtn.type = 'button';
  validateBtn.className = 'nodered-btn';
  validateBtn.dataset.testid = 'nimi-nodered-validate-btn';
  validateBtn.textContent = 'Validate JSON';

  const openDirBtn = document.createElement('button');
  openDirBtn.type = 'button';
  openDirBtn.className = 'nodered-btn nodered-btn-ghost';
  openDirBtn.dataset.testid = 'nimi-nodered-open-dir-btn';
  openDirBtn.textContent = 'Data folder';

  jsonFooterLeft.append(validateBtn, openDirBtn);

  const applyBtn = document.createElement('button');
  applyBtn.type = 'button';
  applyBtn.className = 'nodered-btn nodered-btn-primary';
  applyBtn.dataset.testid = 'nimi-nodered-apply-btn';
  applyBtn.textContent = 'Deploy Flow to Node-RED';

  jsonFooter.append(jsonFooterLeft, applyBtn);
  jsonSection.append(jsonToolbar, flowJsonEditor, statusLine, jsonFooter);

  body.append(inputGroup, outputBox, jsonSection);
  drawer.append(header, tabs, body);
  root.append(iframe, bootOverlay, triggerBtn, backdrop, drawer);
  mountPoint.appendChild(root);

  // State
  let drawerOpen = false;
  let activeMode: NodeRedAiMode = 'generate';
  let activeAbortController: AbortController | null = null;
  let accountEpoch = 0;
  let generateOutputText = '';
  let explainOutputText = '';
  let generatePromptDraft = '';
  let explainPromptDraft = '';
  let resolvedEditorUrl = '';
  let bootPollTimer: ReturnType<typeof setTimeout> | null = null;
  let destroyed = false;

  const isStaleRun = (runEpoch: number): boolean => destroyed || runEpoch !== accountEpoch;

  const setStatus = (message: string, tone: 'neutral' | 'error' | 'success' = 'neutral'): void => {
    statusLine.textContent = message;
    statusLine.className = `nodered-status-line${tone === 'error' ? ' is-error' : tone === 'success' ? ' is-success' : ''}`;
  };

  const renderOutput = (): void => {
    const text = activeMode === 'generate' ? generateOutputText : explainOutputText;
    const emptyHint = activeMode === 'generate'
      ? 'Describe an event-driven workflow and click Generate Flow to produce validated Node-RED flow JSON.'
      : 'Click Explain Active Flows to read your current Node-RED tabs and explain what every node chain does.';
    renderSafeMarkdownInto(outputBox, text, emptyHint);
    copyBtn.classList.toggle('is-hidden', activeMode !== 'explain' || !explainOutputText.trim());
  };

  const updateStreamingControls = (running: boolean): void => {
    runBtn.disabled = running;
    cancelBtn.classList.toggle('is-hidden', !running);
    runBtn.textContent = activeMode === 'generate'
      ? (running ? 'Generating…' : 'Generate Flow')
      : (running ? 'Explaining…' : 'Explain Active Flows');
  };

  const switchMode = (nextMode: NodeRedAiMode): void => {
    if (activeMode === 'generate') {
      generatePromptDraft = promptTextarea.value;
    } else {
      explainPromptDraft = promptTextarea.value;
    }

    activeMode = nextMode;
    generateTabBtn.classList.toggle('is-active', activeMode === 'generate');
    generateTabBtn.setAttribute('aria-selected', String(activeMode === 'generate'));
    explainTabBtn.classList.toggle('is-active', activeMode === 'explain');
    explainTabBtn.setAttribute('aria-selected', String(activeMode === 'explain'));

    if (activeMode === 'generate') {
      promptTextarea.value = generatePromptDraft;
      promptTextarea.placeholder = 'Describe the Node-RED automation flow to build (e.g. "Every 5 minutes check a local HTTP status endpoint, format JSON summary, and log to debug")…';
      chipsRow.classList.remove('is-hidden');
      outputBox.classList.add('is-compact');
      jsonSection.classList.remove('is-hidden');
    } else {
      promptTextarea.value = explainPromptDraft;
      promptTextarea.placeholder = 'Optional question about your active flows (e.g. "Which nodes run on a schedule?" or leave blank for a full walkthrough)…';
      chipsRow.classList.add('is-hidden');
      outputBox.classList.remove('is-compact');
      jsonSection.classList.add('is-hidden');
    }

    updateStreamingControls(activeAbortController !== null);
    renderOutput();
  };

  const openDrawer = (mode?: NodeRedAiMode): void => {
    if (mode && mode !== activeMode) {
      switchMode(mode);
    }
    drawerOpen = true;
    drawer.classList.add('is-open');
    drawer.setAttribute('aria-hidden', 'false');
    backdrop.classList.add('is-open');
    triggerBtn.setAttribute('aria-expanded', 'true');
  };

  const closeDrawer = (): void => {
    drawerOpen = false;
    drawer.classList.remove('is-open');
    drawer.setAttribute('aria-hidden', 'true');
    backdrop.classList.remove('is-open');
    triggerBtn.setAttribute('aria-expanded', 'false');
  };

  const handleIframeLoad = (): void => {
    if (iframe.src && iframe.src !== 'about:blank') {
      bootOverlay.classList.add('is-hidden');
    }
  };
  iframe.addEventListener('load', handleIframeLoad);

  const bootEmbeddedEditor = async (attempt = 0): Promise<void> => {
    if (options.skipIframeBoot || destroyed) return;
    try {
      const info = await fetchNodeRedRuntimeInfo();
      if (info.ok && typeof info.editorUrl === 'string' && info.editorUrl) {
        resolvedEditorUrl = info.editorUrl;
        iframe.src = info.editorUrl;
        return;
      }
      if (info.error) {
        bootText.textContent = info.error;
      }
    } catch {
      // Runtime still starting up; retry cleanly.
    }
    if (attempt < 60 && !destroyed) {
      bootPollTimer = setTimeout(() => {
        void bootEmbeddedEditor(attempt + 1);
      }, 250);
    }
  };

  if (!options.skipIframeBoot) {
    void bootEmbeddedEditor(0);
  }

  const runActiveMode = async (): Promise<void> => {
    if (activeAbortController) return;

    const mode = activeMode;
    const promptText = promptTextarea.value.trim();

    if (mode === 'generate' && !promptText) {
      setStatus('Describe the automation flow you want to build, or paste flow JSON below.', 'neutral');
      promptTextarea.focus();
      return;
    }

    const runEpoch = accountEpoch;
    const controller = new AbortController();
    activeAbortController = controller;
    updateStreamingControls(true);
    setStatus('');

    if (mode === 'generate') {
      generateOutputText = '';
    } else {
      explainOutputText = '';
    }
    renderOutput();

    try {
      let activeFlows: readonly Record<string, unknown>[] = [];
      try {
        const flowsResp = await fetchActiveNodeRedFlows();
        if (flowsResp.ok && Array.isArray(flowsResp.flows)) {
          activeFlows = flowsResp.flows;
        }
      } catch {
        // Proceed even if runtime snapshot is momentarily unavailable.
      }

      if (isStaleRun(runEpoch) || controller.signal.aborted) {
        return;
      }

      const result = await runNodeRedAiStream({
        mode,
        promptText,
        activeFlows,
        signal: controller.signal,
        requireRuntime: options.requireRuntime,
        onDelta: (accumulated) => {
          if (isStaleRun(runEpoch)) return;
          if (mode === 'generate') {
            generateOutputText = accumulated;
          } else {
            explainOutputText = accumulated;
          }
          if (activeMode === mode) {
            renderOutput();
          }
        },
      });

      if (isStaleRun(runEpoch)) {
        return;
      }

      if (result.status === 'connection-required') {
        // Nimi Center handles guidance; show zero redundant error toast.
        return;
      }

      if (result.status === 'canceled') {
        if (mode === 'generate' && result.text) {
          generateOutputText = result.text;
        } else if (mode === 'explain' && result.text) {
          explainOutputText = result.text;
        }
        renderOutput();
        return;
      }

      if (result.status === 'failed') {
        if (mode === 'generate') {
          generateOutputText = result.text || result.message;
          setStatus(result.message, 'error');
        } else {
          explainOutputText = result.text
            ? `${result.text}\n\n(${result.message})`
            : result.message;
        }
        renderOutput();
        return;
      }

      if (mode === 'explain') {
        explainOutputText = result.text;
        renderOutput();
      } else {
        generateOutputText = result.text;
        renderOutput();
        if (result.flowCandidate) {
          flowJsonEditor.value = result.flowCandidate.formattedJson;
          const warnNote = result.flowCandidate.warnings.length > 0
            ? ` (${result.flowCandidate.warnings.length} minor adjustment${result.flowCandidate.warnings.length === 1 ? '' : 's'})`
            : '';
          setStatus(
            `Validated flow "${result.flowCandidate.flow.label}" (${result.flowCandidate.nodeCount} nodes)${warnNote}. Review below and click Deploy Flow to Node-RED.`,
            'success',
          );
        } else {
          setStatus('No valid Node-RED flow JSON block was extracted. You can edit or paste JSON directly below.', 'error');
        }
      }
    } finally {
      if (activeAbortController === controller) {
        activeAbortController = null;
        if (!destroyed) {
          updateStreamingControls(false);
        }
      }
    }
  };

  const cancelActiveStream = (): void => {
    activeAbortController?.abort();
  };

  triggerBtn.addEventListener('click', () => {
    if (drawerOpen) {
      closeDrawer();
    } else {
      openDrawer();
    }
  });
  closeBtn.addEventListener('click', closeDrawer);
  backdrop.addEventListener('click', closeDrawer);
  generateTabBtn.addEventListener('click', () => switchMode('generate'));
  explainTabBtn.addEventListener('click', () => switchMode('explain'));
  runBtn.addEventListener('click', () => void runActiveMode());
  cancelBtn.addEventListener('click', cancelActiveStream);

  copyBtn.addEventListener('click', async () => {
    if (!explainOutputText.trim()) return;
    try {
      await navigator.clipboard.writeText(explainOutputText);
      copyBtn.textContent = 'Copied';
      setTimeout(() => {
        copyBtn.textContent = 'Copy';
      }, 1400);
    } catch {
      // Clipboard may be unavailable in headless environments.
    }
  });

  clearJsonBtn.addEventListener('click', () => {
    flowJsonEditor.value = '';
    setStatus('');
  });

  validateBtn.addEventListener('click', () => {
    const check = validateFlowJsonText(flowJsonEditor.value);
    if (check.valid) {
      flowJsonEditor.value = `${JSON.stringify(check.flow, null, 2)}\n`;
      setStatus(
        `Valid Node-RED flow "${check.flow.label}" (${check.nodeCount} node${check.nodeCount === 1 ? '' : 's'}).`,
        'success',
      );
    } else {
      setStatus(check.error, 'error');
    }
  });

  applyBtn.addEventListener('click', async () => {
    const check = validateFlowJsonText(flowJsonEditor.value);
    if (!check.valid) {
      setStatus(check.error, 'error');
      return;
    }

    applyBtn.disabled = true;
    try {
      const response = await deployNodeRedFlow(check.flow);
      if (!response.ok || !response.id) {
        setStatus(response.error || 'Failed to deploy flow to Node-RED.', 'error');
        return;
      }
      flowJsonEditor.value = `${JSON.stringify(check.flow, null, 2)}\n`;
      setStatus(`Deployed "${check.flow.label}" to Node-RED (tab ${response.id}).`, 'success');

      if (!options.skipIframeBoot) {
        let baseUrl = resolvedEditorUrl;
        if (!baseUrl) {
          try {
            const info = await fetchNodeRedRuntimeInfo();
            if (info.ok && info.editorUrl) {
              baseUrl = info.editorUrl;
              resolvedEditorUrl = info.editorUrl;
            }
          } catch {
            // Keep existing iframe src if runtime-info lookup fails.
          }
        }
        if (baseUrl) {
          const nextUrl = new URL(baseUrl);
          nextUrl.searchParams.set('r', String(Date.now()));
          nextUrl.hash = `flow/${encodeURIComponent(response.id)}`;
          iframe.src = nextUrl.toString();
        }
      }
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Failed to deploy flow to Node-RED.', 'error');
    } finally {
      applyBtn.disabled = false;
    }
  });

  openDirBtn.addEventListener('click', () => {
    void openNodeRedDataDir().catch(() => undefined);
  });

  const handleKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape' && drawerOpen) {
      closeDrawer();
    } else if (event.altKey && !event.ctrlKey && !event.metaKey && event.code === 'KeyA') {
      event.preventDefault();
      if (drawerOpen) {
        closeDrawer();
      } else {
        openDrawer();
      }
    }
  };
  window.addEventListener('keydown', handleKeyDown);

  // Passive scope lifecycle: NEVER wipe flows or JSON drafts on transient scope: null.
  // Only cancel in-flight AI streams on disconnect, and clear transient AI prose on explicit sign-out/revocation/account switch.
  const detachScopeLifecycle = attachNodeRedScopeLifecycle(
    document.querySelector('nimi-shell'),
    {
      onTransientDisconnect: () => {
        cancelActiveStream();
      },
      onAccountRevoked: () => {
        accountEpoch += 1;
        const pending = activeAbortController;
        activeAbortController = null;
        pending?.abort();
        generateOutputText = '';
        explainOutputText = '';
        setStatus('');
        updateStreamingControls(false);
        renderOutput();
      },
    },
  );

  renderOutput();

  return {
    openDrawer,
    closeDrawer,
    getMode: () => activeMode,
    getGenerateOutputText: () => generateOutputText,
    getExplainOutputText: () => explainOutputText,
    getFlowJsonDraft: () => flowJsonEditor.value,
    destroy: () => {
      accountEpoch += 1;
      destroyed = true;
      const pending = activeAbortController;
      activeAbortController = null;
      pending?.abort();
      detachScopeLifecycle();
      if (bootPollTimer) clearTimeout(bootPollTimer);
      window.removeEventListener('keydown', handleKeyDown);
      iframe.removeEventListener('load', handleIframeLoad);
    },
  };
}
