import assert from 'node:assert/strict';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { createComfyClient } from './comfy.js';
import { createMemoryDb } from './db.js';
import { createLumaServer } from './server.js';

let luma, stub, stubCalls = [], stubStatus = 200;
let lumaPort, tmpRoot, distDir, outputsDir, fakeDb, savedProjectId;
let comfyMode = 'ok';
const comfyCalls = [];
const PNG_STUB = 'PNG-STUB-BYTES';
const fakeComfy = {
  async health() { return true; },
  async generate(args) {
    comfyCalls.push(args);
    if (comfyMode === 'fail') {
      const e = new Error('ComfyUI is busy (stub)');
      e.status = 502;
      throw e;
    }
    return { bytes: Buffer.from(PNG_STUB), promptId: 'stub-prompt-1', sourceFilename: 'stub.png', mode: args.mode };
  },
};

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

  outputsDir = path.join(tmpRoot, 'outputs');
  await mkdir(outputsDir, { recursive: true });
  fakeDb = createMemoryDb();
  luma = createLumaServer({
    distDir,
    ollamaBaseUrl: `http://127.0.0.1:${stubPort}`,
    db: fakeDb,
    comfy: fakeComfy,
    outputsDir,
  });
  lumaPort = await listen(luma);
});

after(async () => {
  await close(luma);
  await close(stub);
});

test('health and static index are served to loopback clients', async () => {
  const health = await raw(lumaPort, { path: '/api/health' });
  assert.equal(health.status, 200);
  assert.deepEqual(JSON.parse(health.body), { ok: true, model: 'llama3:latest', mongo: 'up', comfyui: 'up' });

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

test('projects CRUD over stubbed Mongo storage (cleaning + validation)', async () => {
  const created = await raw(lumaPort, {
    method: 'POST', path: '/api/projects', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'Alpha',
      colors: { bg: '#000000' },
      chat: [{ role: 'user', content: 'hi' }, { role: 'bad', content: 'drop me' }],
      injected: 'nope',
    }),
  });
  assert.equal(created.status, 201);
  const project = JSON.parse(created.body).project;
  assert.match(project.id, /^[0-9a-f]{24}$/);
  assert.equal(project.colors.bg, '#000000');
  assert.equal(project.colors.accent, '#8a5cf6', 'missing colour falls back to default');
  assert.equal(project.chat.length, 1, 'non user/assistant chat entries are dropped');
  assert.equal(project.injected, undefined);
  savedProjectId = project.id;
  assert.deepEqual(project.settings, { profile: 'balanced', width: 1024, height: 768, steps: 25, maxConcurrent: 1 });

  const list = await raw(lumaPort, { path: '/api/projects' });
  assert.equal(list.status, 200);
  assert.ok(JSON.parse(list.body).projects.some((x) => x.id === savedProjectId));

  const patched = await raw(lumaPort, {
    method: 'PATCH', path: `/api/projects/${savedProjectId}`,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Beta' }),
  });
  assert.equal(patched.status, 200);
  assert.equal(JSON.parse(patched.body).project.name, 'Beta');

  const patchSettings = (settings) => raw(lumaPort, {
    method: 'PATCH', path: `/api/projects/${savedProjectId}`,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ settings }),
  });
  const eco = JSON.parse((await patchSettings({ profile: 'eco' })).body).project;
  assert.deepEqual(eco.settings, { profile: 'eco', width: 512, height: 512, steps: 15, maxConcurrent: 2 });
  const detail = JSON.parse((await patchSettings({ profile: 'detail', width: 640 })).body).project;
  assert.equal(detail.settings.width, 640, 'explicit field overrides profile default');
  assert.equal(detail.settings.height, 960);
  assert.equal(detail.settings.steps, 35);
  assert.equal((await patchSettings({ width: 100 })).status, 400, 'width must be multiple of 8 in 64..2048');
  assert.equal((await patchSettings({ steps: 41 })).status, 400, 'steps capped at 40 (8 GiB VRAM)');
  assert.equal((await patchSettings({ maxConcurrent: 3 })).status, 400, 'concurrency capped at 2 (8 GiB VRAM)');
  assert.equal((await patchSettings({ profile: 'huge' })).status, 400, 'unknown profile');

  const badId = await raw(lumaPort, {
    method: 'PATCH', path: '/api/projects/nope',
    headers: { 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(badId.status, 400);

  const missing = await raw(lumaPort, { method: 'DELETE', path: `/api/projects/${'0'.repeat(24)}` });
  assert.equal(missing.status, 404);

  const gens = await raw(lumaPort, { path: `/api/projects/${savedProjectId}/generations` });
  assert.equal(gens.status, 200);
  assert.deepEqual(JSON.parse(gens.body).generations, []);
});

test('POST /api/generate validates, writes PNG, records generation; outputs are traversal-safe', async () => {
  const post = (body, headers = { 'content-type': 'application/json' }) =>
    raw(lumaPort, { method: 'POST', path: '/api/generate', headers, body: JSON.stringify(body) });
  const base = { projectId: savedProjectId, mode: 'surreal', positivePrompt: 'a lighthouse', width: 1024, height: 768, seed: 42 };

  assert.equal((await post({ ...base, mode: 'bogus' })).status, 400);
  assert.equal((await post({ ...base, projectId: 'x' })).status, 400);
  assert.equal((await post({ ...base, positivePrompt: '  ' })).status, 400);
  assert.equal((await post({ ...base, width: 100 })).status, 400, 'width must be a multiple of 8');
  assert.equal((await post({ ...base, projectId: 'f'.repeat(24) })).status, 404, 'unknown project');
  assert.equal((await raw(lumaPort, { method: 'POST', path: '/api/generate', headers: { 'content-type': 'text/plain' }, body: '{}' })).status, 415);

  const resetSettings = await raw(lumaPort, {
    method: 'PATCH', path: `/api/projects/${savedProjectId}`,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ settings: { profile: 'balanced' } }),
  });
  assert.equal(resetSettings.status, 200, resetSettings.body);

  const okRes = await post(base);
  assert.equal(okRes.status, 201, okRes.body);
  const gen = JSON.parse(okRes.body);
  assert.equal(gen.seed, 42);
  assert.equal(gen.mode, 'surreal');
  assert.match(gen.imageUrl, /^\/api\/outputs\/[0-9a-f]{24}\.png$/);

  const img = await raw(lumaPort, { path: gen.imageUrl });
  assert.equal(img.status, 200);
  assert.equal(img.headers['content-type'], 'image/png');
  assert.equal(img.body, PNG_STUB);

  const gens = await raw(lumaPort, { path: `/api/projects/${savedProjectId}/generations` });
  const records = JSON.parse(gens.body).generations;
  assert.equal(records.length, 1);
  assert.equal(records[0].positivePrompt, 'a lighthouse');
  assert.equal(records[0].seed, 42);
  assert.equal(records[0].steps, 25, 'default balanced profile steps recorded');

  // Capacity settings on the project drive a request that omits dimensions/steps.
  const ecoPatch = await raw(lumaPort, {
    method: 'PATCH', path: `/api/projects/${savedProjectId}`,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ settings: { profile: 'eco' } }),
  });
  assert.equal(ecoPatch.status, 200, ecoPatch.body);
  comfyCalls.length = 0;
  const settingsDriven = await post({ projectId: savedProjectId, mode: 'surreal', positivePrompt: 'settings driven' });
  assert.equal(settingsDriven.status, 201, settingsDriven.body);
  assert.equal(comfyCalls.length, 1);
  assert.equal(comfyCalls[0].width, 512);
  assert.equal(comfyCalls[0].height, 512);
  assert.equal(comfyCalls[0].steps, 15);
  assert.equal(comfyCalls[0].maxConcurrent, 2);
  assert.equal((await post({ ...base, steps: 99 })).status, 400, 'steps override validated');
  assert.equal((await post({ ...base, maxConcurrent: 9 })).status, 400, 'maxConcurrent override validated');
  const gens2 = JSON.parse((await raw(lumaPort, { path: `/api/projects/${savedProjectId}/generations` })).body).generations;
  assert.equal(gens2.length, 2);
  assert.equal(gens2[0].steps, 15, 'latest generation carries eco steps');

  const traversal = await raw(lumaPort, { path: '/api/outputs/..%2fsecret.txt' });
  assert.notEqual(traversal.status, 200);
  assert.ok(!traversal.body.includes('TOP SECRET'));
  const traversal2 = await raw(lumaPort, { path: '/api/outputs/%2e%2e%2f%2e%2e%2fsecret.txt' });
  assert.notEqual(traversal2.status, 200);
  const missingFile = await raw(lumaPort, { path: '/api/outputs/deadbeefcafe.png' });
  assert.equal(missingFile.status, 404);

  comfyMode = 'fail';
  try {
    const failed = await post(base);
    assert.equal(failed.status, 502);
    assert.match(JSON.parse(failed.body).error, /busy/);
  } finally {
    comfyMode = 'ok';
  }
});

test('comfy client submits workflow, polls history, downloads image (stub ComfyUI)', async () => {
  let submitted = null;
  const stubComfy = createHttpServer(async (req, res) => {
    if (req.url === '/system_stats') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end('{"system": {}}');
    }
    if (req.url === '/prompt' && req.method === 'POST') {
      let body = '';
      for await (const c of req) body += c;
      submitted = JSON.parse(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ prompt_id: 'pid-123' }));
    }
    if (req.url.startsWith('/history/')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        'pid-123': {
          status: { status_str: 'success' },
          outputs: { 9: { images: [{ filename: 'out_00001.png', subfolder: '', type: 'output' }] } },
        },
      }));
    }
    if (req.url.startsWith('/view?')) {
      res.writeHead(200, { 'content-type': 'image/png' });
      return res.end(PNG_STUB);
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{}');
  });
  const comfyPort = await listen(stubComfy);
  try {
    const client = createComfyClient({
      baseUrl: `http://127.0.0.1:${comfyPort}`,
      checkpoint: 'test-ckpt.safetensors',
      pollIntervalMs: 10,
      timeoutMs: 5000,
    });
    assert.equal(await client.health(), true);
    const out = await client.generate({
      mode: 'sticker', positivePrompt: 'POS', negativePrompt: 'NEG', width: 512, height: 512, seed: 7, steps: 20,
    });
    assert.equal(out.promptId, 'pid-123');
    assert.equal(out.bytes.toString(), PNG_STUB);
    assert.equal(submitted.prompt['6'].inputs.text, 'POS');
    assert.equal(submitted.prompt['7'].inputs.text, 'NEG');
    assert.equal(submitted.prompt['3'].inputs.seed, 7);
    assert.equal(submitted.prompt['4'].inputs.ckpt_name, 'test-ckpt.safetensors');
    assert.equal(submitted.prompt['5'].inputs.width, 512);
    assert.equal(submitted.prompt['3'].inputs.steps, 20, 'steps injected into KSampler');

    const customOut = await client.generate({
      mode: 'custom', positivePrompt: 'a plain lighthouse scene', negativePrompt: '', width: 512, height: 512, seed: 11,
    });
    assert.equal(customOut.mode, 'custom');
    assert.equal(submitted.prompt['6'].inputs.text, 'a plain lighthouse scene', 'custom mode adds no style words to the prompt');
    assert.equal(submitted.prompt['9'].inputs.filename_prefix, 'luma_custom', 'custom mode uses workflows/custom.json');
  } finally {
    await close(stubComfy);
  }
});

test('comfy client queues when maxConcurrent=1 (stub ComfyUI)', async () => {
  let activeNow = 0;
  let maxSeen = 0;
  let counter = 0;
  const stubComfy = createHttpServer(async (req, res) => {
    if (req.url === '/prompt' && req.method === 'POST') {
      let body = '';
      for await (const c of req) body += c;
      activeNow += 1;
      maxSeen = Math.max(maxSeen, activeNow);
      const pid = `pid-q${++counter}`;
      await new Promise((r) => setTimeout(r, 80));
      activeNow -= 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ prompt_id: pid }));
    }
    if (req.url.startsWith('/history/')) {
      const pid = decodeURIComponent(req.url.slice('/history/'.length));
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        [pid]: { status: { status_str: 'success' }, outputs: { 9: { images: [{ filename: 'o.png', subfolder: '', type: 'output' }] } } },
      }));
    }
    if (req.url.startsWith('/view?')) {
      res.writeHead(200, { 'content-type': 'image/png' });
      return res.end(PNG_STUB);
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{}');
  });
  const comfyPort = await listen(stubComfy);
  try {
    const client = createComfyClient({
      baseUrl: `http://127.0.0.1:${comfyPort}`, pollIntervalMs: 10, timeoutMs: 5000,
    });
    const mk = (seed) => client.generate({
      mode: 'realistic', positivePrompt: 'P', negativePrompt: '', width: 512, height: 512, seed, maxConcurrent: 1,
    });
    const results = await Promise.all([mk(1), mk(2)]);
    assert.equal(results.length, 2);
    assert.equal(maxSeen, 1, 'second submission must wait for the first to finish');
  } finally {
    await close(stubComfy);
  }
});
