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
      const clean = cleanProjectInput(patch, { partial: true });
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
      const updated = { ...doc, ...cleanProjectInput(patch, { partial: true }), updatedAt: new Date() };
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
