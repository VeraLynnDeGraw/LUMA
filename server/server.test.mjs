import assert from 'node:assert/strict';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { createLumaServer } from './server.js';

let luma, stub, stubCalls = [], stubStatus = 200;
let lumaPort, tmpRoot, distDir;

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

/** Raw request helper so tests can forge Host/Origin headers (fetch forbids Host). */
function raw(port, { method = 'GET', path: p = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: '127.0.0.1', port, method, path: p, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () =>
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }),
      );
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

before(async () => {
  tmpRoot = await mkdtemp(path.join(tmpdir(), 'luma-test-'));
  distDir = path.join(tmpRoot, 'dist');
  await mkdir(distDir, { recursive: true });
  await writeFile(path.join(distDir, 'index.html'), '<!doctype html><title>LUMA test</title>app');
  await writeFile(path.join(tmpRoot, 'secret.txt'), 'TOP SECRET');

  stub = createHttpServer(async (req, res) => {
    if (req.url !== '/api/chat') {
      res.writeHead(404, { 'content-type': 'application/json' });
      return res.end('{}');
    }
    let rawBody = '';
    for await (const c of req) rawBody += c;
    stubCalls.push(JSON.parse(rawBody));
    res.writeHead(stubStatus, { 'content-type': 'application/json' });
    res.end(JSON.stringify(stubStatus === 200
      ? { model: 'llama3:latest', message: { role: 'assistant', content: 'pong from stub' }, done: true }
      : { error: 'stub failure' }));
  });
  const stubPort = await listen(stub);

  luma = createLumaServer({ distDir, ollamaBaseUrl: `http://127.0.0.1:${stubPort}` });
  lumaPort = await listen(luma);
});

after(async () => {
  await close(luma);
  await close(stub);
});

test('health and static index are served to loopback clients', async () => {
  const health = await raw(lumaPort, { path: '/api/health' });
  assert.equal(health.status, 200);
  assert.deepEqual(JSON.parse(health.body), { ok: true, model: 'llama3:latest' });

  const index = await raw(lumaPort, { path: '/' });
  assert.equal(index.status, 200);
  assert.match(index.body, /LUMA test/);
});

test('POST /api/chat forwards messages to Ollama with the forced model and returns {reply}', async () => {
  stubCalls = [];
  const res = await raw(lumaPort, {
    method: 'POST',
    path: '/api/chat',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'evil-model', messages: [{ role: 'user', content: 'ping' }] }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), { reply: 'pong from stub' });
  assert.equal(stubCalls.length, 1);
  assert.equal(stubCalls[0].model, 'llama3:latest', 'client-supplied model must be ignored');
  assert.deepEqual(stubCalls[0].messages, [{ role: 'user', content: 'ping' }]);
  assert.equal(stubCalls[0].stream, false);
});

test('non-loopback Host is rejected (403) before reaching Ollama', async () => {
  stubCalls = [];
  const res = await raw(lumaPort, {
    method: 'POST',
    path: '/api/chat',
    headers: { 'content-type': 'application/json', host: 'evil.example' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'ping' }] }),
  });
  assert.equal(res.status, 403);
  assert.equal(stubCalls.length, 0);
});

test('non-loopback Origin is rejected; loopback dev origin (5173) is allowed', async () => {
  stubCalls = [];
  const bad = await raw(lumaPort, {
    method: 'POST',
    path: '/api/chat',
    headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'ping' }] }),
  });
  assert.equal(bad.status, 403);
  assert.equal(stubCalls.length, 0);

  const ok = await raw(lumaPort, {
    method: 'POST',
    path: '/api/chat',
    headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:5173' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'ping' }] }),
  });
  assert.equal(ok.status, 200);
  assert.equal(stubCalls.length, 1);
});

test('chat validation: 415 wrong content type, 400 bad JSON/messages, 413 oversized, 405 wrong method', async () => {
  const wrongType = await raw(lumaPort, {
    method: 'POST', path: '/api/chat', headers: { 'content-type': 'text/plain' }, body: '{}',
  });
  assert.equal(wrongType.status, 415);

  const badJson = await raw(lumaPort, {
    method: 'POST', path: '/api/chat', headers: { 'content-type': 'application/json' }, body: '{nope',
  });
  assert.equal(badJson.status, 400);

  const badMessages = await raw(lumaPort, {
    method: 'POST', path: '/api/chat', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'root', content: 'x' }] }),
  });
  assert.equal(badMessages.status, 400);

  const empty = await raw(lumaPort, {
    method: 'POST', path: '/api/chat', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [] }),
  });
  assert.equal(empty.status, 400);

  const huge = JSON.stringify({ messages: [{ role: 'user', content: 'x'.repeat(1024 * 1024) }] });
  const tooBig = await raw(lumaPort, {
    method: 'POST', path: '/api/chat', headers: { 'content-type': 'application/json' }, body: huge,
  });
  assert.equal(tooBig.status, 413);

  const wrongMethod = await raw(lumaPort, { method: 'GET', path: '/api/chat' });
  assert.equal(wrongMethod.status, 405);
});

test('unknown /api routes 404 and path traversal cannot escape dist/', async () => {
  const unknown = await raw(lumaPort, { path: '/api/nope' });
  assert.equal(unknown.status, 404);

  const traversal = await raw(lumaPort, { path: '/%2e%2e/secret.txt' });
  assert.notEqual(traversal.status, 200);
  assert.ok(!traversal.body.includes('TOP SECRET'));
  // sanity: the secret really exists outside dist, so the check above is meaningful
  assert.match(await readFile(path.join(tmpRoot, 'secret.txt'), 'utf8'), /TOP SECRET/);
});

test('upstream Ollama failure maps to 502', async () => {
  stubStatus = 500;
  try {
    const res = await raw(lumaPort, {
      method: 'POST', path: '/api/chat', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'ping' }] }),
    });
    assert.equal(res.status, 502);
  } finally {
    stubStatus = 200;
  }
});

test('unreachable Ollama maps to 502', async () => {
  const deadPort = await new Promise((resolve) => {
    const s = createHttpServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
  const isolated = createLumaServer({ distDir, ollamaBaseUrl: `http://127.0.0.1:${deadPort}`, timeoutMs: 2000 });
  const port = await listen(isolated);
  try {
    const res = await raw(port, {
      method: 'POST', path: '/api/chat', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'ping' }] }),
    });
    assert.equal(res.status, 502);
    assert.match(JSON.parse(res.body).error, /Could not reach Ollama/);
  } finally {
    await close(isolated);
  }
});
