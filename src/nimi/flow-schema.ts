export interface NodeRedNodeRecord {
  readonly id: string;
  readonly type: string;
  readonly name?: string;
  readonly x?: number;
  readonly y?: number;
  readonly z?: string;
  readonly wires?: readonly (readonly string[])[];
  readonly [key: string]: unknown;
}

export interface NodeRedDeployFlowPayload {
  readonly label: string;
  readonly info?: string;
  readonly disabled?: boolean;
  readonly nodes: readonly NodeRedNodeRecord[];
  readonly configs?: readonly NodeRedNodeRecord[];
}

export type FlowValidationResult =
  | {
      readonly valid: true;
      readonly flow: NodeRedDeployFlowPayload;
      readonly nodeCount: number;
      readonly configCount: number;
      readonly warnings: readonly string[];
    }
  | {
      readonly valid: false;
      readonly error: string;
    };

export interface ActiveFlowTabSummary {
  readonly id: string;
  readonly label: string;
  readonly disabled: boolean;
  readonly info: string;
  readonly nodes: readonly NodeRedNodeRecord[];
}

const KNOWN_CONFIG_NODE_TYPES = new Set([
  'mqtt-broker',
  'tls-config',
  'http proxy',
  'websocket-listener',
  'websocket-client',
  'tcp in',
  'serial-port',
  'sqlitedb',
]);

const REFERENCE_ID_KEYS = ['broker', 'client', 'tls', 'proxy', 'server', 'config'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function generateNodeRedId(): string {
  const bytes = new Uint8Array(8);
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function isLikelyConfigNode(node: Record<string, unknown>, type: string): boolean {
  if (KNOWN_CONFIG_NODE_TYPES.has(type)) {
    return typeof node['x'] !== 'number' && typeof node['y'] !== 'number';
  }
  const hasCoords = typeof node['x'] === 'number' || typeof node['y'] === 'number';
  const hasWires = Array.isArray(node['wires']);
  return !hasCoords && !hasWires && type !== 'comment';
}

function normalizeNodeList(
  rawNodes: unknown[],
  rawConfigs: unknown[],
  tabLabel: string,
  tabInfo: string,
  tabDisabled: boolean,
  generateId: () => string,
): FlowValidationResult {
  const warnings: string[] = [];
  const operationalInputs: Record<string, unknown>[] = [];
  const configInputs: Record<string, unknown>[] = [];

  for (const item of rawNodes) {
    if (!isRecord(item)) {
      return { valid: false, error: 'Every item in nodes must be a JSON object.' };
    }
    const rawType = typeof item['type'] === 'string' ? item['type'].trim() : '';
    if (!rawType) {
      return { valid: false, error: 'Every Node-RED node requires a non-empty string "type".' };
    }
    if (rawType === 'tab') {
      continue;
    }
    if (rawType === 'subflow') {
      warnings.push('Skipped subflow definition node; POST /flow deploys standard flow tabs.');
      continue;
    }
    if (isLikelyConfigNode(item, rawType)) {
      configInputs.push(item);
    } else {
      operationalInputs.push(item);
    }
  }

  for (const item of rawConfigs) {
    if (!isRecord(item)) {
      return { valid: false, error: 'Every item in configs must be a JSON object.' };
    }
    const rawType = typeof item['type'] === 'string' ? item['type'].trim() : '';
    if (!rawType) {
      return { valid: false, error: 'Every config node requires a non-empty string "type".' };
    }
    if (rawType !== 'tab' && rawType !== 'subflow') {
      configInputs.push(item);
    }
  }

  if (operationalInputs.length === 0) {
    return { valid: false, error: 'Flow must include at least one operational node (e.g. inject, function, debug).' };
  }

  // Assign fresh unique IDs so deploying never triggers Node-RED's "duplicate id" error.
  const idMap = new Map<string, string>();
  const usedIds = new Set<string>();
  const allocateFreshId = (): string => {
    let candidate = generateId();
    while (usedIds.has(candidate)) {
      candidate = generateId();
    }
    usedIds.add(candidate);
    return candidate;
  };

  const allInputs = [...operationalInputs, ...configInputs];
  const assignedIds: string[] = [];
  for (const node of allInputs) {
    const freshId = allocateFreshId();
    assignedIds.push(freshId);
    const oldId = typeof node['id'] === 'string' ? node['id'].trim() : '';
    if (oldId && !idMap.has(oldId)) {
      idMap.set(oldId, freshId);
    }
  }

  const normalizedNodes: NodeRedNodeRecord[] = operationalInputs.map((raw, index) => {
    const freshId = assignedIds[index]!;
    const clone: Record<string, unknown> = { ...raw };
    delete clone['z'];
    clone['id'] = freshId;
    clone['type'] = String(raw['type']).trim();

    // Ensure clean canvas coordinates if missing or non-numeric.
    const defaultX = 160 + (index % 4) * 240;
    const defaultY = 140 + Math.floor(index / 4) * 120;
    clone['x'] = typeof raw['x'] === 'number' && Number.isFinite(raw['x']) ? Math.round(raw['x']) : defaultX;
    clone['y'] = typeof raw['y'] === 'number' && Number.isFinite(raw['y']) ? Math.round(raw['y']) : defaultY;

    // Remap wires and drop dangling unknown targets.
    if (Array.isArray(raw['wires'])) {
      const remappedWires: string[][] = [];
      for (const portTargets of raw['wires']) {
        if (!Array.isArray(portTargets)) {
          remappedWires.push([]);
          continue;
        }
        const cleanedTargets: string[] = [];
        for (const target of portTargets) {
          if (typeof target !== 'string') continue;
          const mapped = idMap.get(target.trim());
          if (mapped && mapped !== freshId) {
            cleanedTargets.push(mapped);
          } else {
            warnings.push(`Dropped unresolved wire target "${target}" on node "${String(clone['name'] || clone['type'])}".`);
          }
        }
        remappedWires.push(cleanedTargets);
      }
      clone['wires'] = remappedWires;
    } else {
      clone['wires'] = [];
    }

    // Remap config node references if present.
    for (const refKey of REFERENCE_ID_KEYS) {
      const refVal = raw[refKey];
      if (typeof refVal === 'string' && idMap.has(refVal.trim())) {
        clone[refKey] = idMap.get(refVal.trim());
      }
    }
    if (Array.isArray(raw['links'])) {
      clone['links'] = raw['links']
        .filter((v): v is string => typeof v === 'string')
        .map((v) => idMap.get(v.trim()))
        .filter((v): v is string => Boolean(v));
    }

    // Ensure debug nodes surface output cleanly in the Debug sidebar.
    if (clone['type'] === 'debug') {
      if (clone['active'] === undefined) clone['active'] = true;
      if (clone['tosidebar'] === undefined) clone['tosidebar'] = true;
      if (clone['complete'] === undefined) clone['complete'] = 'payload';
      if (clone['targetType'] === undefined) clone['targetType'] = 'msg';
    }

    return clone as NodeRedNodeRecord;
  });

  const normalizedConfigs: NodeRedNodeRecord[] = configInputs.map((raw, idx) => {
    const freshId = assignedIds[operationalInputs.length + idx]!;
    const clone: Record<string, unknown> = { ...raw };
    delete clone['z'];
    clone['id'] = freshId;
    clone['type'] = String(raw['type']).trim();
    return clone as NodeRedNodeRecord;
  });

  const payload: NodeRedDeployFlowPayload = {
    label: tabLabel.trim() || 'AI Generated Flow',
    ...(tabInfo.trim() ? { info: tabInfo.trim() } : {}),
    ...(tabDisabled ? { disabled: true } : {}),
    nodes: normalizedNodes,
    ...(normalizedConfigs.length > 0 ? { configs: normalizedConfigs } : {}),
  };

  return {
    valid: true,
    flow: payload,
    nodeCount: normalizedNodes.length,
    configCount: normalizedConfigs.length,
    warnings,
  };
}

/**
 * Validates and normalizes either:
 * 1) A flat Node-RED export array (`[{ type: "tab", label, ... }, { type: "inject", ... }, ...]`), OR
 * 2) A single-flow `POST /flow` object (`{ label, info?, nodes: [...], configs?: [...] }`).
 */
export function validateAndNormalizeFlowInput(
  raw: unknown,
  options: { readonly generateId?: () => string } = {},
): FlowValidationResult {
  const generateId = options.generateId ?? generateNodeRedId;

  if (Array.isArray(raw)) {
    if (raw.length === 0) {
      return { valid: false, error: 'Flow JSON array cannot be empty.' };
    }
    const tabNode = raw.find((item) => isRecord(item) && item['type'] === 'tab') as Record<string, unknown> | undefined;
    const label = typeof tabNode?.['label'] === 'string' && tabNode['label'].trim()
      ? tabNode['label'].trim()
      : 'AI Generated Flow';
    const info = typeof tabNode?.['info'] === 'string' ? tabNode['info'] : '';
    const disabled = tabNode?.['disabled'] === true;
    const nonTabItems = raw.filter((item) => !(isRecord(item) && item['type'] === 'tab'));
    return normalizeNodeList(nonTabItems, [], label, info, disabled, generateId);
  }

  if (isRecord(raw)) {
    if (Array.isArray(raw['nodes'])) {
      const label = typeof raw['label'] === 'string' && raw['label'].trim()
        ? raw['label'].trim()
        : 'AI Generated Flow';
      const info = typeof raw['info'] === 'string' ? raw['info'] : '';
      const disabled = raw['disabled'] === true;
      const configs = Array.isArray(raw['configs']) ? raw['configs'] : [];
      return normalizeNodeList(raw['nodes'], configs, label, info, disabled, generateId);
    }
    if (Array.isArray(raw['flows'])) {
      return validateAndNormalizeFlowInput(raw['flows'], options);
    }
    return {
      valid: false,
      error: 'Flow JSON object must contain a "nodes" array (or provide a Node-RED flow array).',
    };
  }

  return {
    valid: false,
    error: 'Flow JSON must be a Node-RED flow array or a { label, nodes } object.',
  };
}

export function validateFlowJsonText(
  jsonText: string,
  options: { readonly generateId?: () => string } = {},
): FlowValidationResult {
  const trimmed = jsonText.trim();
  if (!trimmed) {
    return { valid: false, error: 'Flow JSON cannot be empty.' };
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return validateAndNormalizeFlowInput(parsed, options);
  } catch (error) {
    return {
      valid: false,
      error: `Invalid JSON syntax: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export function extractFlowJsonFromAiOutput(
  rawOutput: string,
  options: { readonly generateId?: () => string } = {},
): { readonly flow: NodeRedDeployFlowPayload; readonly formattedJson: string; readonly nodeCount: number; readonly warnings: readonly string[] } | null {
  const candidates: string[] = [];
  const fencedMatches = [...rawOutput.matchAll(/```(?:json|jsonc)?\s*\r?\n([\s\S]*?)```/giu)];
  for (const match of fencedMatches) {
    const body = match[1]?.trim();
    if (body) candidates.push(body);
  }

  if (candidates.length === 0) {
    const firstBracket = rawOutput.indexOf('[');
    const firstBrace = rawOutput.indexOf('{');
    const startIdx = firstBracket >= 0 && (firstBrace < 0 || firstBracket < firstBrace)
      ? firstBracket
      : firstBrace;
    if (startIdx >= 0) {
      const endChar = rawOutput[startIdx] === '[' ? ']' : '}';
      const endIdx = rawOutput.lastIndexOf(endChar);
      if (endIdx > startIdx) {
        candidates.push(rawOutput.slice(startIdx, endIdx + 1).trim());
      }
    }
  }

  for (const candidate of candidates) {
    const validation = validateFlowJsonText(candidate, options);
    if (validation.valid) {
      return {
        flow: validation.flow,
        formattedJson: `${JSON.stringify(validation.flow, null, 2)}\n`,
        nodeCount: validation.nodeCount,
        warnings: validation.warnings,
      };
    }
  }

  return null;
}

export function summarizeActiveFlows(flows: readonly Record<string, unknown>[]): readonly ActiveFlowTabSummary[] {
  const tabs: ActiveFlowTabSummary[] = [];
  const nodesByTab = new Map<string, NodeRedNodeRecord[]>();

  for (const raw of flows) {
    if (!isRecord(raw) || typeof raw['type'] !== 'string' || typeof raw['id'] !== 'string') {
      continue;
    }
    if (raw['type'] === 'tab') {
      nodesByTab.set(raw['id'], []);
    }
  }

  const unassigned: NodeRedNodeRecord[] = [];
  for (const raw of flows) {
    if (!isRecord(raw) || typeof raw['type'] !== 'string' || typeof raw['id'] !== 'string') {
      continue;
    }
    if (raw['type'] === 'tab') continue;
    const z = typeof raw['z'] === 'string' ? raw['z'] : '';
    const list = z ? nodesByTab.get(z) : undefined;
    if (list) {
      list.push(raw as NodeRedNodeRecord);
    } else {
      unassigned.push(raw as NodeRedNodeRecord);
    }
  }

  for (const raw of flows) {
    if (!isRecord(raw) || raw['type'] !== 'tab' || typeof raw['id'] !== 'string') {
      continue;
    }
    tabs.push({
      id: raw['id'],
      label: typeof raw['label'] === 'string' && raw['label'].trim() ? raw['label'].trim() : raw['id'],
      disabled: raw['disabled'] === true,
      info: typeof raw['info'] === 'string' ? raw['info'].trim() : '',
      nodes: nodesByTab.get(raw['id']) ?? [],
    });
  }

  if (unassigned.length > 0 && tabs.length === 0) {
    tabs.push({
      id: 'global',
      label: 'Global / Config Nodes',
      disabled: false,
      info: '',
      nodes: unassigned,
    });
  }

  return tabs;
}

export function formatActiveFlowsDigest(flows: readonly Record<string, unknown>[]): string {
  const tabs = summarizeActiveFlows(flows);
  if (tabs.length === 0) {
    return '(No active flows found in Node-RED workspace.)';
  }

  const lines: string[] = [];
  for (const tab of tabs) {
    const statusTag = tab.disabled ? ' [disabled]' : '';
    lines.push(`## Tab: ${tab.label}${statusTag} (${tab.nodes.length} nodes)`);
    if (tab.info) {
      lines.push(`Info: ${tab.info.slice(0, 240)}`);
    }

    const labelById = new Map<string, string>();
    for (const node of tab.nodes) {
      const displayName = typeof node.name === 'string' && node.name.trim()
        ? `${node.name.trim()} (${node.type})`
        : `${node.type}#${node.id.slice(0, 6)}`;
      labelById.set(node.id, displayName);
    }

    for (const node of tab.nodes) {
      const nodeLabel = labelById.get(node.id) ?? node.type;
      const details: string[] = [];
      if (typeof node['repeat'] === 'string' && node['repeat']) {
        details.push(`repeat=${node['repeat']}s`);
      }
      if (typeof node['crontab'] === 'string' && node['crontab']) {
        details.push(`cron=${node['crontab']}`);
      }
      if (typeof node['method'] === 'string' && typeof node['url'] === 'string' && node['url']) {
        details.push(`${node['method']} ${node['url']}`);
      }
      if (typeof node['topic'] === 'string' && node['topic']) {
        details.push(`topic="${node['topic']}"`);
      }
      if (typeof node['func'] === 'string' && node['func'].trim()) {
        const snippet = node['func'].trim().replace(/\s+/gu, ' ').slice(0, 180);
        details.push(`func="${snippet}"`);
      }

      const targets: string[] = [];
      if (Array.isArray(node.wires)) {
        for (const port of node.wires) {
          if (!Array.isArray(port)) continue;
          for (const targetId of port) {
            if (typeof targetId === 'string') {
              targets.push(labelById.get(targetId) ?? targetId);
            }
          }
        }
      }

      const detailSuffix = details.length > 0 ? ` [${details.join('; ')}]` : '';
      const wireSuffix = targets.length > 0 ? ` -> ${targets.join(', ')}` : '';
      lines.push(`- ${nodeLabel}${detailSuffix}${wireSuffix}`);
    }
    lines.push('');
  }

  return lines.join('\n').trim();
}
