// MongoDB persistence for LUMA projects and generations.
//
// Default connection: mongodb://127.0.0.1:27017/luma (loopback only; a
// non-loopback MONGODB_URI is refused). The stored project shape mirrors the
// .luma.json format exactly ({name, colors, chat}) plus timestamps, so
// import/export and MongoDB stay interchangeable.
//
// The same interface is implemented by createMemoryDb() for tests, so the
// server routes never depend on a live mongod to be exercised.
import { MongoClient, ObjectId } from 'mongodb';

export const DEFAULT_COLORS = { bg: '#130a2e', panel: '#1f1247', accent: '#8a5cf6', glow: '#ffe3b0' };
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

export function newId() {
  return new ObjectId().toHexString();
}

export function isValidId(id) {
  return typeof id === 'string' && /^[0-9a-fA-F]{24}$/.test(id);
}

function isLoopbackHostname(hostname) {
  let h = String(hostname || '').toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  return LOOPBACK_HOSTS.has(h);
}

function cleanColors(value) {
  const src = typeof value === 'object' && value !== null ? value : {};
  const out = {};
  for (const [k, d] of Object.entries(DEFAULT_COLORS)) {
    out[k] = typeof src[k] === 'string' && /^#[0-9a-f]{6}$/i.test(src[k]) ? src[k] : d;
  }
  return out;
}

function cleanChat(value) {
  return (Array.isArray(value) ? value : [])
    .filter(
      (m) =>
        typeof m === 'object' && m !== null &&
        (m.role === 'user' || m.role === 'assistant') &&
        typeof m.content === 'string',
    )
    .slice(-200)
    .map((m) => ({ role: m.role, content: m.content }));
}

/** Capacity/generation profiles sized for an 8 GiB VRAM GPU (SD1.5 class). */
export const GENERATION_PROFILES = {
  eco: { profile: 'eco', width: 512, height: 512, steps: 15, maxConcurrent: 2 },
  balanced: { profile: 'balanced', width: 1024, height: 768, steps: 25, maxConcurrent: 1 },
  detail: { profile: 'detail', width: 1280, height: 960, steps: 35, maxConcurrent: 1 },
};
export const SETTINGS_BOUNDS = {
  minDim: 64,
  maxDim: 2048,
  steps: [1, 40],
  maxConcurrent: [1, 2],
};

export function defaultSettings() {
  return { ...GENERATION_PROFILES.balanced };
}

function settingsError(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

/**
 * Validate/merge capacity settings over `base`. Selecting a profile supplies
 * defaults for any field not explicitly provided. Out-of-bounds values throw
 * a 400 error (surfaced by the routes). Bounds suit an 8 GiB VRAM GPU.
 */
export function cleanSettings(input, base = defaultSettings()) {
  if (input === undefined) return { ...base };
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw settingsError('settings must be an object.');
  }
  const out = { ...base };
  if ('profile' in input) {
    const profile = GENERATION_PROFILES[input.profile];
    if (!profile) {
      throw settingsError(`settings.profile must be one of: ${Object.keys(GENERATION_PROFILES).join(', ')}.`);
    }
    out.profile = input.profile;
    for (const k of ['width', 'height', 'steps', 'maxConcurrent']) {
      if (!(k in input)) out[k] = profile[k];
    }
  }
  for (const k of ['width', 'height']) {
    if (k in input) out[k] = input[k];
    const v = out[k];
    if (!Number.isInteger(v) || v < SETTINGS_BOUNDS.minDim || v > SETTINGS_BOUNDS.maxDim || v % 8 !== 0) {
      throw settingsError(`settings.${k} must be a multiple of 8 between ${SETTINGS_BOUNDS.minDim} and ${SETTINGS_BOUNDS.maxDim}.`);
    }
  }
  if ('steps' in input) out.steps = input.steps;
  if (!Number.isInteger(out.steps) || out.steps < SETTINGS_BOUNDS.steps[0] || out.steps > SETTINGS_BOUNDS.steps[1]) {
    throw settingsError(`settings.steps must be an integer between ${SETTINGS_BOUNDS.steps[0]} and ${SETTINGS_BOUNDS.steps[1]}.`);
  }
  if ('maxConcurrent' in input) out.maxConcurrent = input.maxConcurrent;
  const [ccMin, ccMax] = SETTINGS_BOUNDS.maxConcurrent;
  if (!Number.isInteger(out.maxConcurrent) || out.maxConcurrent < ccMin || out.maxConcurrent > ccMax) {
    throw settingsError(`settings.maxConcurrent must be an integer between ${ccMin} and ${ccMax}.`);
  }
  return out;
}

/** Sanitise a full project input (POST) or a partial patch (PATCH). */
export function cleanProjectInput(input, { partial = false } = {}) {
  const src = typeof input === 'object' && input !== null ? input : {};
  const out = {};
  if (!partial || 'name' in src) {
    out.name = String(src.name || 'Untitled').slice(0, 60);
  }
  if (!partial || 'colors' in src) {
    out.colors = cleanColors(src.colors);
  }
  if (!partial || 'chat' in src) {
    out.chat = cleanChat(src.chat);
  }
  if (!partial) {
    out.settings = cleanSettings(src.settings);
  }
  return out;
}

function iso(value) {
  if (value instanceof Date) return value.toISOString();
  return typeof value === 'string' ? value : new Date().toISOString();
}

export function serializeProject(doc) {
  return {
    id: String(doc._id),
    name: doc.name,
    colors: doc.colors,
    chat: doc.chat,
    settings: doc.settings ? cleanSettings(doc.settings) : defaultSettings(),
    createdAt: iso(doc.createdAt),
    updatedAt: iso(doc.updatedAt),
  };
}

export function serializeGeneration(doc) {
  return {
    id: String(doc._id),
    projectId: String(doc.projectId),
    mode: doc.mode,
    positivePrompt: doc.positivePrompt,
    negativePrompt: doc.negativePrompt,
    width: doc.width,
    height: doc.height,
    seed: doc.seed,
    steps: doc.steps ?? null,
    filename: doc.filename,
    imageUrl: doc.imageUrl,
    comfyPromptId: doc.comfyPromptId ?? null,
    createdAt: iso(doc.createdAt),
  };
}

function mongoDownError(uri, cause) {
  const err = new Error(`MongoDB unavailable at ${uri}: ${cause?.message || cause}`);
  err.status = 503;
  return err;
}

export function createDb(options = {}) {
  const uri = String(options.uri || process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/luma');
  let parsed;
  try {
    parsed = new URL(uri);
  } catch {
    throw new Error(`Invalid MONGODB_URI: ${uri}`);
  }
  if (!isLoopbackHostname(parsed.hostname)) {
    throw new Error('MONGODB_URI must be a loopback URL (this server never connects to non-local hosts).');
  }
  const timeoutMs = options.timeoutMs ?? 2000;
  let client = null;
  let dbPromise = null;

  async function connect() {
    if (!dbPromise) {
      dbPromise = (async () => {
        client = new MongoClient(uri, {
          serverSelectionTimeoutMS: timeoutMs,
          connectTimeoutMS: timeoutMs,
        });
        await client.connect();
        const dbName = parsed.pathname.replace(/^\//, '') || 'luma';
        return client.db(dbName);
      })().catch((e) => {
        dbPromise = null;
        throw mongoDownError(uri, e);
      });
    }
    return dbPromise;
  }

  async function projectsCol() {
    return (await connect()).collection('projects');
  }
  async function generationsCol() {
    return (await connect()).collection('generations');
  }

  return {
    async ping() {
      try {
        await (await connect()).command({ ping: 1 });
        return true;
      } catch {
        return false;
      }
    },
    async listProjects() {
      const docs = await (await projectsCol())
        .find({}, { sort: { createdAt: 1, _id: 1 } })
        .toArray();
      return docs.map(serializeProject);
    },
    async createProject(input) {
      const now = new Date();
      const doc = { ...cleanProjectInput(input), createdAt: now, updatedAt: now };
      const res = await (await projectsCol()).insertOne(doc);
      return serializeProject({ ...doc, _id: res.insertedId });
    },
    async getProject(id) {
      const doc = await (await projectsCol()).findOne({ _id: new ObjectId(id) });
      return doc ? serializeProject(doc) : null;
    },
    async updateProject(id, patch) {
      const existing = await (await projectsCol()).findOne({ _id: new ObjectId(id) });
      if (!existing) return null;
      const clean = cleanProjectInput(patch, { partial: true });
      if (patch && typeof patch === 'object' && 'settings' in patch) {
        clean.settings = cleanSettings(patch.settings, existing.settings || defaultSettings());
      }
      const doc = await (await projectsCol()).findOneAndUpdate(
        { _id: new ObjectId(id) },
        { $set: { ...clean, updatedAt: new Date() } },
        { returnDocument: 'after' },
      );
      return doc ? serializeProject(doc) : null;
    },
    async deleteProject(id) {
      const res = await (await projectsCol()).deleteOne({ _id: new ObjectId(id) });
      return res.deletedCount === 1;
    },
    async createGeneration(doc) {
      const toInsert = { ...doc };
      if (toInsert._id) toInsert._id = new ObjectId(toInsert._id);
      if (toInsert.projectId && isValidId(String(toInsert.projectId))) {
        toInsert.projectId = new ObjectId(toInsert.projectId);
      }
      if (!toInsert.createdAt) toInsert.createdAt = new Date();
      const res = await (await generationsCol()).insertOne(toInsert);
      return serializeGeneration({ ...toInsert, _id: res.insertedId });
    },
    async listGenerations(projectId) {
      const docs = await (await generationsCol())
        .find({ projectId: new ObjectId(projectId) }, { sort: { createdAt: -1 } })
        .toArray();
      return docs.map(serializeGeneration);
    },
    async close() {
      if (client) await client.close().catch(() => {});
      client = null;
      dbPromise = null;
    },
  };
}

/** In-memory implementation of the same interface, used by the test suite. */
export function createMemoryDb() {
  const projects = new Map();
  const generations = new Map();
  return {
    async ping() {
      return true;
    },
    async listProjects() {
      return [...projects.values()].map(serializeProject);
    },
    async createProject(input) {
      const now = new Date();
      const doc = { _id: newId(), ...cleanProjectInput(input), createdAt: now, updatedAt: now };
      projects.set(doc._id, doc);
      return serializeProject(doc);
    },
    async getProject(id) {
      const doc = projects.get(id);
      return doc ? serializeProject(doc) : null;
    },
    async updateProject(id, patch) {
      const doc = projects.get(id);
      if (!doc) return null;
      const clean = cleanProjectInput(patch, { partial: true });
      if (patch && typeof patch === 'object' && 'settings' in patch) {
        clean.settings = cleanSettings(patch.settings, doc.settings || defaultSettings());
      }
      const updated = { ...doc, ...clean, updatedAt: new Date() };
      projects.set(id, updated);
      return serializeProject(updated);
    },
    async deleteProject(id) {
      return projects.delete(id);
    },
    async createGeneration(doc) {
      const stored = { _id: doc._id || newId(), createdAt: doc.createdAt || new Date(), ...doc };
      generations.set(stored._id, stored);
      return serializeGeneration(stored);
    },
    async listGenerations(projectId) {
      return [...generations.values()]
        .filter((g) => String(g.projectId) === String(projectId))
        .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
        .map(serializeGeneration);
    },
    async close() {},
  };
}
