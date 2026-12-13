import type { GenerationSettings, InternalProject, Project } from './types';

/** Ported from reference/luma-design.html: storage key, defaults and clean(). */
export const KEY = 'luma-projects';

export const DEF = { bg: '#130a2e', panel: '#1f1247', accent: '#8a5cf6', glow: '#ffe3b0' };

/** Mirror of server/db.js bounds/profiles (8 GiB VRAM-safe generation caps). */
export const GENERATION_PROFILES: Record<string, GenerationSettings> = {
  eco: { profile: 'eco', width: 512, height: 512, steps: 15, maxConcurrent: 2 },
  balanced: { profile: 'balanced', width: 1024, height: 768, steps: 25, maxConcurrent: 1 },
  detail: { profile: 'detail', width: 1280, height: 960, steps: 35, maxConcurrent: 1 },
};

export function defaultSettings(): GenerationSettings {
  return { ...GENERATION_PROFILES.balanced };
}

export function cleanSettings(value: unknown): GenerationSettings {
  const base = defaultSettings();
  if (typeof value !== 'object' || value === null) return base;
  const src = value as Record<string, unknown>;
  const out: GenerationSettings = { ...base };
  if (typeof src.profile === 'string' && src.profile in GENERATION_PROFILES) {
    Object.assign(out, GENERATION_PROFILES[src.profile]);
  }
  const dim = (v: unknown, fallback: number) =>
    typeof v === 'number' && Number.isInteger(v) && v >= 64 && v <= 2048 && v % 8 === 0 ? v : fallback;
  const bounded = (v: unknown, fallback: number, min: number, max: number) =>
    typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : fallback;
  out.width = dim(src.width, out.width);
  out.height = dim(src.height, out.height);
  out.steps = bounded(src.steps, out.steps, 1, 40);
  out.maxConcurrent = bounded(src.maxConcurrent, out.maxConcurrent, 1, 2);
  return out;
}

export function uid(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Keeps only well-formed data, for both stored and imported projects.
 * (Reference: const clean = p => ({name: ..., colors: ..., chat: ...}))
 */
export function clean(p: unknown): Project {
  const src = (typeof p === 'object' && p !== null ? p : {}) as Record<string, unknown>;
  const colorsSrc = (typeof src.colors === 'object' && src.colors !== null ? src.colors : {}) as Record<
    string,
    unknown
  >;
  const colors = Object.fromEntries(
    Object.entries(DEF).map(([k, d]) => {
      const v = colorsSrc[k];
      return [k, typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v) ? v : d];
    }),
  ) as unknown as Project['colors'];
  const chat = (Array.isArray(src.chat) ? src.chat : [])
    .filter(
      (m): m is { role: 'user' | 'assistant'; content: string } =>
        typeof m === 'object' &&
        m !== null &&
        ((m as { role?: unknown }).role === 'user' || (m as { role?: unknown }).role === 'assistant') &&
        typeof (m as { content?: unknown }).content === 'string',
    )
    .slice(-200)
    .map((m) => ({ role: m.role, content: m.content }));
  return { name: String(src.name || 'Untitled').slice(0, 60), colors, chat, settings: cleanSettings(src.settings) };
}

export function toInternal(p: unknown): InternalProject {
  return { ...clean(p), key: uid() };
}

/** Strip the in-memory key; the saved/exported shape is the reference `clean` shape. */
export function toPersisted(p: InternalProject): Project {
  return clean(p);
}

export interface InitialLoad {
  projects: InternalProject[];
  canSave: boolean;
  status: string;
}

/**
 * Reference load block:
 *   try { raw = getItem(KEY); if (raw) projects = JSON.parse(raw).map(clean); }
 *   catch { canSave = false; status('Saved projects can’t be read…') }
 *   if (!projects.length) projects = [clean({name: 'My first project'})];
 */
export function loadInitial(): InitialLoad {
  let projects: InternalProject[] = [];
  let canSave = true;
  let status = '';
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) throw new Error('stored projects are not a list');
      projects = parsed.map(toInternal);
    }
  } catch {
    canSave = false;
    status = 'Saved projects can’t be read. Saving is off, so nothing gets overwritten.';
  }
  if (!projects.length) projects = [toInternal({ name: 'My first project' })];
  return { projects, canSave, status };
}
