import type { ChatEntry, Generation, Project } from './types';
import presetData from '../presets.json';

/**
 * Reference chat call: POST /api/chat with {messages}, expecting {reply: string}.
 * The local server (server/server.js) forwards to Ollama llama3:latest and
 * returns the reply text in that shape. Throws on any failure; the caller
 * shows the reference fallback line.
 *
 * Image-planning presets have a single source of truth: presets.json at the
 * repo root, shared with scripts/luma_menu.py. The active preset only shapes
 * the outbound system prompt; stored messages stay clean user/assistant pairs.
 *
 * Extension hook: presets.json also carries `agents` and `resources`
 * registries (descriptors only for now). Adding an agent or a resource
 * adapter later means adding an entry there plus its handler; the web UI and
 * TUI read the same lists.
 */
export interface ImagePlanPreset {
  id: string;
  label: string;
  instruction: string;
}

export interface AgentDef {
  id: string;
  label: string;
}

export interface ResourceDef {
  id: string;
  label: string;
  endpoint?: string;
}

interface PresetData {
  systemIntro: string;
  planFormat: string;
  presets: ImagePlanPreset[];
  agents: AgentDef[];
  resources: ResourceDef[];
}

const data = presetData as PresetData;

export const IMAGE_PLAN_PRESETS: ImagePlanPreset[] = data.presets;
export const IMAGE_PLAN_MODES: string[] = data.presets.map((p) => p.id);
/** Registry of agent descriptors (extension hook; see presets.json). */
export const AGENTS: AgentDef[] = data.agents;
/** Registry of resource-adapter descriptors (extension hook; see presets.json). */
export const RESOURCES: ResourceDef[] = data.resources;

export type ImagePlanMode = string;

/** Concise system prompt prepended to outbound chat messages for a preset id. */
export function imagePlanSystemPrompt(mode: string): string {
  const preset =
    IMAGE_PLAN_PRESETS.find((p) => p.id === mode) ?? IMAGE_PLAN_PRESETS[IMAGE_PLAN_PRESETS.length - 1];
  const instruction = preset?.instruction ?? '';
  return [data.systemIntro, instruction, data.planFormat].filter(Boolean).join(' ');
}

/** Outbound-only message shape: stored projects keep clean user/assistant entries. */
export type ChatApiMessage = ChatEntry | { role: 'system'; content: string };

async function apiJson<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, init);
  } catch {
    throw new Error('Could not reach the LUMA server (127.0.0.1:3100).');
  }
  let data: unknown = null;
  try {
    data = (await res.json()) as unknown;
  } catch {
    /* handled below */
  }
  if (!res.ok) {
    const message =
      typeof data === 'object' && data !== null && 'error' in data && typeof data.error === 'string'
        ? data.error
        : `Request failed (${res.status}).`;
    throw new Error(message);
  }
  return data as T;
}

export interface MongoProject extends Project {
  id: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface LumaHealth {
  ok: boolean;
  model: string;
  mongo: 'up' | 'down';
  comfyui: 'up' | 'down';
}

export function fetchHealth(): Promise<LumaHealth> {
  return apiJson<LumaHealth>('/api/health');
}

export async function fetchProjects(): Promise<MongoProject[]> {
  const data = await apiJson<{ projects: MongoProject[] }>('/api/projects');
  return Array.isArray(data.projects) ? data.projects : [];
}

export async function createProjectApi(project: Project): Promise<MongoProject> {
  const data = await apiJson<{ project: MongoProject }>('/api/projects', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(project),
  });
  return data.project;
}

export async function updateProjectApi(id: string, patch: Partial<Project>): Promise<MongoProject> {
  const data = await apiJson<{ project: MongoProject }>(`/api/projects/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  return data.project;
}

export async function deleteProjectApi(id: string): Promise<void> {
  await apiJson<{ ok: boolean }>(`/api/projects/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export async function fetchGenerations(projectId: string): Promise<Generation[]> {
  const data = await apiJson<{ generations: Generation[] }>(
    `/api/projects/${encodeURIComponent(projectId)}/generations`,
  );
  return Array.isArray(data.generations) ? data.generations : [];
}

export interface GenerateRequest {
  projectId: string;
  mode: string;
  positivePrompt: string;
  negativePrompt: string;
  width: number;
  height: number;
  seed?: number;
  steps?: number;
  maxConcurrent?: number;
}

export function generateImage(req: GenerateRequest): Promise<{ id: string; imageUrl: string; seed: number; mode: string }> {
  return apiJson('/api/generate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(req),
  });
}

export async function sendChat(messages: ChatApiMessage[]): Promise<string> {
  const res = await fetch('/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages }),
  });
  const d: unknown = await res.json();
  if (!res.ok || typeof d !== 'object' || d === null || typeof (d as { reply?: unknown }).reply !== 'string') {
    throw new Error('chat failed');
  }
  return (d as { reply: string }).reply;
}
