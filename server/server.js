// LUMA local server: static dist/ + POST /api/chat -> Ollama (llama3:latest).
//
// Security posture (loopback only, by design):
// - binds 127.0.0.1 only (PORT env may override the port, default 3100; the
//   bind address is never taken from the environment),
// - rejects any request whose remote address, Host header, or Origin header
//   (when present) is not loopback — this blocks DNS-rebinding style attacks
//   from a browser page on another origin and direct non-local connections,
// - forces the Ollama model server-side (client-supplied model is ignored),
// - validates and size-caps the chat payload before forwarding,
// - sends no CORS headers: the app is same-origin in production (this server)
//   and in dev (Vite proxies /api here), so cross-origin access is not needed.
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const MAX_CHAT_BODY_BYTES = 1024 * 1024;
const MAX_MESSAGES = 200;
const MAX_MESSAGE_CHARS = 16_384;
const DEFAULT_TIMEOUT_MS = 120_000;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

function isLoopbackHostname(hostname) {
  let h = String(hostname || '').toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  return LOOPBACK_HOSTS.has(h);
}

function isLoopbackRemote(address) {
  let a = String(address || '');
  if (a.startsWith('::ffff:')) a = a.slice('::ffff:'.length);
  return LOOPBACK_HOSTS.has(a.toLowerCase());
}

/** Parse a Host header into {hostname, port|null}; null when malformed. */
function parseHostHeader(host) {
  if (typeof host !== 'string' || host.trim() === '') return null;
  const value = host.trim();
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    if (end === -1) return null;
    const hostname = value.slice(0, end + 1);
    const rest = value.slice(end + 1);
    if (rest === '') return { hostname, port: null };
    if (!rest.startsWith(':') || !/^\d+$/.test(rest.slice(1))) return null;
    return { hostname, port: Number(rest.slice(1)) };
  }
  const idx = value.lastIndexOf(':');
  if (idx > 0 && /^\d+$/.test(value.slice(idx + 1))) {
    return { hostname: value.slice(0, idx), port: Number(value.slice(idx + 1)) };
  }
  return { hostname: value, port: null };
}

/** Returns an error string when the request is not allowed, else null. */
function loopbackViolation(req) {
  if (!isLoopbackRemote(req.socket.remoteAddress)) return 'Non-loopback remote address.';
  const host = parseHostHeader(req.headers.host);
  if (!host || !isLoopbackHostname(host.hostname)) return 'Non-loopback Host header.';
  const localPort = req.socket.localPort;
  if (host.port !== null && localPort && host.port !== localPort) return 'Host port does not match this server.';
  const origin = req.headers.origin;
  if (origin !== undefined) {
    if (origin === 'null') return 'Invalid Origin header.';
    let url;
    try {
      url = new URL(origin);
    } catch {
      return 'Invalid Origin header.';
    }
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !isLoopbackHostname(url.hostname)) {
      return 'Non-loopback Origin header.';
    }
  }
  return null;
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  });
  res.end(body);
}

function sendText(res, status, text, headOnly = false) {
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  });
  res.end(headOnly ? undefined : text);
}

async function readBody(req, limit) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limit) {
      const err = new Error('Request body too large.');
      err.status = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function validateMessages(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_MESSAGES) return null;
  const messages = [];
  for (const m of value) {
    if (typeof m !== 'object' || m === null) return null;
    if (m.role !== 'user' && m.role !== 'assistant' && m.role !== 'system') return null;
    if (typeof m.content !== 'string' || m.content.trim().length === 0 || m.content.length > MAX_MESSAGE_CHARS) {
      return null;
    }
    messages.push({ role: m.role, content: m.content });
  }
  return messages;
}

export function createLumaServer(options = {}) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const distDir = path.resolve(options.distDir || path.join(here, '..', 'dist'));
  const ollamaBaseUrl = String(options.ollamaBaseUrl || process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434');
  let parsedBase;
  try {
    parsedBase = new URL(ollamaBaseUrl);
  } catch {
    throw new Error(`Invalid OLLAMA_BASE_URL: ${ollamaBaseUrl}`);
  }
  if (
    (parsedBase.protocol !== 'http:' && parsedBase.protocol !== 'https:') ||
    !isLoopbackHostname(parsedBase.hostname)
  ) {
    throw new Error('OLLAMA_BASE_URL must be a loopback URL (this server never calls out to non-local hosts).');
  }
  const ollamaModel = String(options.ollamaModel || process.env.OLLAMA_MODEL || 'llama3:latest');
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  async function handleChat(req, res) {
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST');
      return sendJson(res, 405, { error: 'Method not allowed. Use POST.' });
    }
    const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (contentType !== 'application/json') {
      return sendJson(res, 415, { error: 'Expected Content-Type: application/json.' });
    }
    let raw;
    try {
      raw = await readBody(req, MAX_CHAT_BODY_BYTES);
    } catch (err) {
      return sendJson(res, err.status || 400, { error: err.message || 'Could not read the request body.' });
    }
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      return sendJson(res, 400, { error: 'Request body is not valid JSON.' });
    }
    const messages = validateMessages(data?.messages);
    if (!messages) {
      return sendJson(res, 400, {
        error: 'Expected {messages: [{role: "user"|"assistant"|"system", content: string}, …]} (1–200 messages).',
      });
    }

    let upstream;
    try {
      upstream = await fetch(`${ollamaBaseUrl.replace(/\/$/, '')}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: ollamaModel, messages, stream: false }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        return sendJson(res, 504, { error: `Ollama did not reply within ${Math.round(timeoutMs / 1000)}s.` });
      }
      return sendJson(res, 502, { error: `Could not reach Ollama at ${ollamaBaseUrl}. Is “ollama serve” running?` });
    }
    if (!upstream.ok) {
      return sendJson(res, 502, { error: `Ollama returned HTTP ${upstream.status}.` });
    }
    let payload;
    try {
      payload = await upstream.json();
    } catch {
      return sendJson(res, 502, { error: 'Ollama replied with invalid JSON.' });
    }
    const reply = payload?.message?.content;
    if (typeof reply !== 'string' || reply.length === 0) {
      return sendJson(res, 502, { error: 'Ollama replied, but the reply had no text in it.' });
    }
    // The reference client expects exactly this shape: {reply: string}.
    return sendJson(res, 200, { reply });
  }

  async function handleStatic(req, res, pathname) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('allow', 'GET, HEAD');
      return sendJson(res, 405, { error: 'Method not allowed.' });
    }
    const headOnly = req.method === 'HEAD';
    let decoded;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return sendText(res, 400, 'Bad request path.', headOnly);
    }
    const rel = path.normalize(decoded.replace(/^\/+/, ''));
    const candidate = path.join(distDir, rel === '.' ? '' : rel);
    if (candidate !== distDir && !candidate.startsWith(distDir + path.sep)) {
      return sendText(res, 403, 'Forbidden.', headOnly);
    }

    const indexPath = path.join(distDir, 'index.html');
    let filePath = candidate;
    try {
      const info = await stat(candidate);
      if (!info.isFile()) filePath = indexPath;
    } catch {
      // SPA fallback: extensionless routes serve the app; missing assets 404.
      if (path.extname(rel) === '') {
        filePath = indexPath;
      } else {
        return sendText(res, 404, 'Not found.', headOnly);
      }
    }

    let body;
    try {
      body = await readFile(filePath);
    } catch {
      return sendText(
        res,
        503,
        'LUMA is not built yet. Run “npm run build” (production) or “npm run dev” (Vite, port 5173), then reload.',
        headOnly,
      );
    }
    const ext = path.extname(filePath).toLowerCase();
    const isAsset = candidate.startsWith(path.join(distDir, 'assets') + path.sep);
    res.writeHead(200, {
      'content-type': MIME[ext] || 'application/octet-stream',
      'content-length': body.length,
      'cache-control': isAsset ? 'public, max-age=31536000, immutable' : 'no-cache',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    });
    res.end(headOnly ? undefined : body);
  }

  const server = createServer(async (req, res) => {
    try {
      const violation = loopbackViolation(req);
      if (violation) return sendJson(res, 403, { error: violation });

      let pathname;
      try {
        pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
      } catch {
        return sendJson(res, 400, { error: 'Bad request URL.' });
      }

      if (pathname === '/api/chat') return await handleChat(req, res);
      if (pathname === '/api/health') {
        if (req.method !== 'GET') {
          res.setHeader('allow', 'GET');
          return sendJson(res, 405, { error: 'Method not allowed. Use GET.' });
        }
        return sendJson(res, 200, { ok: true, model: ollamaModel });
      }
      if (pathname === '/api' || pathname.startsWith('/api/')) {
        return sendJson(res, 404, { error: 'Not found.' });
      }
      return await handleStatic(req, res, pathname);
    } catch (err) {
      if (!res.headersSent) return sendJson(res, 500, { error: 'Internal server error.' });
      res.destroy(err);
    }
  });

  return server;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const portRaw = process.env.PORT || '3100';
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(`Invalid PORT: ${portRaw}`);
    process.exit(1);
  }
  let server;
  try {
    server = createLumaServer();
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
  server.on('error', (err) => {
    console.error(`LUMA server failed: ${err.message}`);
    process.exit(1);
  });
  server.listen(port, '127.0.0.1', () => {
    console.log(`LUMA listening on http://127.0.0.1:${port} (Ollama llama3:latest via 127.0.0.1:11434)`);
  });
}
