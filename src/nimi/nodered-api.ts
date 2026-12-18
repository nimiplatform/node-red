import type { NodeRedDeployFlowPayload } from './flow-schema.js';

export interface NodeRedRuntimeInfoResponse {
  readonly ok: boolean;
  readonly editorUrl?: string;
  readonly port?: number;
  readonly userDir?: string;
  readonly error?: string;
}

export interface NodeRedFlowsApiResponse {
  readonly ok: boolean;
  readonly rev?: string;
  readonly flows?: readonly Record<string, unknown>[];
  readonly error?: string;
}

export interface NodeRedDeployApiResponse {
  readonly ok: boolean;
  readonly id?: string;
  readonly error?: string;
}

export async function fetchNodeRedRuntimeInfo(): Promise<NodeRedRuntimeInfoResponse> {
  const response = await fetch('/api/nimi-nodered/runtime-info', {
    method: 'GET',
    cache: 'no-store',
  });
  return (await response.json()) as NodeRedRuntimeInfoResponse;
}

export async function fetchActiveNodeRedFlows(): Promise<NodeRedFlowsApiResponse> {
  const response = await fetch('/api/nimi-nodered/flows', {
    method: 'GET',
    cache: 'no-store',
  });
  return (await response.json()) as NodeRedFlowsApiResponse;
}

export async function deployNodeRedFlow(
  payload: NodeRedDeployFlowPayload,
): Promise<NodeRedDeployApiResponse> {
  const response = await fetch('/api/nimi-nodered/flow', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return (await response.json()) as NodeRedDeployApiResponse;
}

export async function openNodeRedDataDir(): Promise<void> {
  await fetch('/api/nimi-nodered/open-data-dir', { method: 'POST' });
}
