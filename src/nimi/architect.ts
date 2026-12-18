import {
  isNimiConnectionRequiredResult,
  requireNimiRuntime,
  type NimiRequireRuntimeBlockedResult,
} from '@nimiplatform/app-shell';
import type { NimiLocalAppTextMessage } from '@nimiplatform/sdk';
import {
  extractFlowJsonFromAiOutput,
  formatActiveFlowsDigest,
  type NodeRedDeployFlowPayload,
} from './flow-schema.js';

export const ARCHITECT_SLOT_ID = 'architect';

export type NodeRedAiMode = 'generate' | 'explain';

export interface ExtractedFlowCandidate {
  readonly flow: NodeRedDeployFlowPayload;
  readonly formattedJson: string;
  readonly nodeCount: number;
  readonly warnings: readonly string[];
}

export type NodeRedAiRunResult =
  | {
      readonly status: 'completed';
      readonly text: string;
      readonly flowCandidate: ExtractedFlowCandidate | null;
    }
  | {
      readonly status: 'canceled';
      readonly text: string;
    }
  | {
      readonly status: 'connection-required';
      readonly blocked: NimiRequireRuntimeBlockedResult;
    }
  | {
      readonly status: 'failed';
      readonly message: string;
      readonly text: string;
    };

export function buildGenerateFlowMessages(
  userRequest: string,
  activeFlows: readonly Record<string, unknown>[] = [],
): NimiLocalAppTextMessage[] {
  const existingTabs = activeFlows
    .filter((node) => node['type'] === 'tab' && typeof node['label'] === 'string')
    .map((node) => String(node['label']).trim())
    .filter(Boolean);

  const systemText = [
    'You are the Node-RED AI Flow Architect embedded inside Node-RED Desktop.',
    'Generate a clean, immediately deployable Node-RED flow tab from the user\'s automation description.',
    '',
    'Strict Node-RED POST /flow JSON Schema Rules:',
    '- Output ONE short summary sentence followed by a SINGLE fenced ```json block.',
    '- The JSON object MUST have the shape: { "label": "<Tab Name>", "info": "<Short description>", "nodes": [ ... ] }.',
    '- Do NOT include a node with `"type": "tab"` inside `"nodes"` (the top-level `"label"` creates the tab).',
    '- Use ONLY built-in Node-RED core node types: inject, debug, function, switch, change, template, delay, trigger, http request, http in, http response, json, split, join, comment, file, file in, mqtt in, mqtt out, websocket in, websocket out.',
    '- Every node MUST include: `"id"` (unique short string like "n1", "n2"), `"type"`, `"name"`, numeric `"x"` and `"y"` arranged cleanly left-to-right (e.g. x=160, 400, 640, 880; y=160 or 260), and `"wires"` (`string[][]`, e.g. `[["n2"]]` for 1 output or `[]` for terminal nodes).',
    '- Useful node fields:',
    '  * `inject`: `props: [{ "p": "payload" }]`, `repeat: "300"` (seconds, e.g. 300 for 5 minutes) or `""`, `crontab: ""`, `once: false`, `payload: ""`, `payloadType: "date"`.',
    '  * `http request`: `method: "GET"`, `ret: "obj"` (or `"txt"`), `url: "http://127.0.0.1:..."`, `paytoqs: "ignore"`.',
    '  * `function`: `func: "msg.payload = ...;\\nreturn msg;"`, `outputs: 1`, `noerr: 0`, `initialize: ""`, `finalize: ""`, `libs: []`.',
    '  * `debug`: `active: true`, `tosidebar: true`, `console: false`, `tostatus: true`, `complete: "payload"`, `targetType: "msg"`, `wires: []`.',
    '- Choose a distinct tab label (existing tabs: ' + (existingTabs.length > 0 ? existingTabs.join(', ') : 'none') + ').',
  ].join('\n');

  return [
    { role: 'system', text: systemText },
    { role: 'user', text: userRequest.trim() },
  ];
}

export function buildExplainFlowsMessages(
  activeFlows: readonly Record<string, unknown>[],
  focusPrompt = '',
): NimiLocalAppTextMessage[] {
  const digest = formatActiveFlowsDigest(activeFlows);
  const systemText = [
    'You are the Node-RED AI Flow Architect.',
    'Explain the user\'s active Node-RED tabs and node chains accurately based strictly on the live workspace snapshot below.',
    'Rules:',
    '- Describe every tab, its trigger(s), each processing/routing step in wire order, and where output is sent.',
    '- Never invent nodes, endpoints, or side effects not present in the snapshot.',
    '- Point out any disconnected nodes, disabled tabs, or obvious issues briefly if present.',
    '- Keep the explanation crisp using markdown headings and tight bullets (~150–300 words).',
    '',
    'Live Node-RED Workspace Snapshot:',
    digest,
  ].join('\n');

  const userText = focusPrompt.trim()
    || 'Explain what each active tab and node chain in my Node-RED workspace does.';

  return [
    { role: 'system', text: systemText },
    { role: 'user', text: userText },
  ];
}

export interface RunNodeRedAiStreamOptions {
  readonly mode: NodeRedAiMode;
  readonly promptText: string;
  readonly activeFlows?: readonly Record<string, unknown>[];
  readonly signal?: AbortSignal;
  readonly onDelta?: (accumulatedText: string) => void;
  readonly requireRuntime?: typeof requireNimiRuntime;
}

export async function runNodeRedAiStream(
  options: RunNodeRedAiStreamOptions,
): Promise<NodeRedAiRunResult> {
  const requireRuntime = options.requireRuntime ?? requireNimiRuntime;
  const featureName = options.mode === 'generate'
    ? 'AI Flow Architect'
    : 'Explain Active Flows';

  const runtimeResult = await requireRuntime({
    feature: featureName,
    action: 'ai',
    slotId: ARCHITECT_SLOT_ID,
  });

  if (isNimiConnectionRequiredResult(runtimeResult)) {
    return {
      status: 'connection-required',
      blocked: runtimeResult,
    };
  }

  if (!runtimeResult.ok) {
    return {
      status: 'failed',
      message: 'Nimi Runtime is unavailable.',
      text: '',
    };
  }

  const { scope } = runtimeResult;
  if (options.signal?.aborted || scope.signal.aborted) {
    return { status: 'canceled', text: '' };
  }

  const activeFlows = options.activeFlows ?? [];
  const messages = options.mode === 'generate'
    ? buildGenerateFlowMessages(options.promptText, activeFlows)
    : buildExplainFlowsMessages(activeFlows, options.promptText);

  const stream = await scope.client.ai.text.streamTurn({
    selection: { slotId: ARCHITECT_SLOT_ID },
    messages,
    temperature: options.mode === 'generate' ? 0.15 : 0.3,
    maxTokens: options.mode === 'generate' ? 2400 : 1400,
  });

  let accumulated = '';
  let canceled = false;

  const cancelStream = (): void => {
    if (canceled) return;
    canceled = true;
    void Promise.resolve(stream.cancel()).catch(() => undefined);
  };

  options.signal?.addEventListener('abort', cancelStream, { once: true });
  scope.signal.addEventListener('abort', cancelStream, { once: true });

  try {
    for await (const event of stream) {
      if (canceled || options.signal?.aborted || scope.signal.aborted) {
        cancelStream();
        return { status: 'canceled', text: accumulated };
      }

      if (event.type === 'delta') {
        accumulated += event.text;
        options.onDelta?.(accumulated);
      } else if (event.type === 'failed') {
        return {
          status: 'failed',
          message: event.actionHint || event.reasonCode || 'AI generation failed.',
          text: accumulated,
        };
      } else if (event.type === 'completed') {
        break;
      }
    }

    if (canceled || options.signal?.aborted || scope.signal.aborted) {
      return { status: 'canceled', text: accumulated };
    }

    const flowCandidate = options.mode === 'generate'
      ? extractFlowJsonFromAiOutput(accumulated)
      : null;

    return {
      status: 'completed',
      text: accumulated,
      flowCandidate,
    };
  } catch (error) {
    if (canceled || options.signal?.aborted || scope.signal.aborted) {
      return { status: 'canceled', text: accumulated };
    }
    return {
      status: 'failed',
      message: error instanceof Error ? error.message : 'AI request failed.',
      text: accumulated,
    };
  } finally {
    options.signal?.removeEventListener('abort', cancelStream);
    scope.signal.removeEventListener('abort', cancelStream);
  }
}
