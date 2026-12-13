// ComfyUI integration: submit a workflow, poll history, fetch the PNG.
//
// Base URL defaults to http://127.0.0.1:8188 (loopback only - a non-loopback
// COMFYUI_BASE_URL is refused). Workflow templates live in workflows/.
// Checkpoint and node mapping are configurable via environment:
//   COMFY_CHECKPOINT       checkpoint filename in ComfyUI/models/checkpoints
//   COMFY_POSITIVE_NODE    CLIPTextEncode node id for the positive prompt
//   COMFY_NEGATIVE_NODE    CLIPTextEncode node id for the negative prompt
//   COMFY_SEED_NODE        KSampler node id receiving the seed
//   COMFY_LATENT_NODE      EmptyLatentImage node id receiving width/height
//   COMFY_Latent_NODE      (alias of COMFY_LATENT_NODE)
//   COMFY_CHECKPOINT_NODE  CheckpointLoaderSimple node id
//   COMFY_TIMEOUT_MS       overall generation timeout (default 180000)
//   COMFY_POLL_MS          history poll interval (default 1000)
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const COMFY_MODES = ['realistic', 'surreal', 'sticker', 'custom'];
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

function isLoopbackHostname(hostname) {
  let h = String(hostname || '').toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  return LOOPBACK_HOSTS.has(h);
}

function upstreamError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createComfyClient(options = {}) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const baseUrl = String(
    options.baseUrl || process.env.COMFYUI_BASE_URL || 'http://127.0.0.1:8188',
  ).replace(/\/$/, '');
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error(`Invalid COMFYUI_BASE_URL: ${baseUrl}`);
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !isLoopbackHostname(parsed.hostname)) {
    throw new Error('COMFYUI_BASE_URL must be a loopback URL (this server never calls non-local hosts).');
  }

  const workflowsDir = options.workflowsDir || path.join(here, '..', 'workflows');
  const checkpoint =
    options.checkpoint || process.env.COMFY_CHECKPOINT || 'v1-5-pruned-emaonly.safetensors';
  const nodes = {
    positive: String(options.positiveNode || process.env.COMFY_POSITIVE_NODE || '6'),
    negative: String(options.negativeNode || process.env.COMFY_NEGATIVE_NODE || '7'),
    seed: String(options.seedNode || process.env.COMFY_SEED_NODE || '3'),
    latent: String(
      options.latentNode || process.env.COMFY_LATENT_NODE || process.env.COMFY_Latent_NODE || '5',
    ),
    checkpoint: String(options.checkpointNode || process.env.COMFY_CHECKPOINT_NODE || '4'),
  };
  const timeoutMs = options.timeoutMs ?? Number(process.env.COMFY_TIMEOUT_MS || 180000);
  const pollMs = options.pollIntervalMs ?? Number(process.env.COMFY_POLL_MS || 1000);

  async function fetchJson(urlPath, { method = 'GET', body, timeout = 15000 } = {}) {
    let res;
    try {
      res = await fetch(`${baseUrl}${urlPath}`, {
        method,
        headers: body ? { 'content-type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeout),
      });
    } catch (e) {
      throw upstreamError(502, `Could not reach ComfyUI at ${baseUrl}: ${e.message}`);
    }
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      /* handled by callers */
    }
    return { res, data, text };
  }

  async function health() {
    try {
      const res = await fetch(`${baseUrl}/system_stats`, { signal: AbortSignal.timeout(2000) });
      return res.ok;
    } catch {
      return false;
    }
  }

  async function loadWorkflow(mode) {
    const file = path.join(workflowsDir, `${mode}.json`);
    let raw;
    try {
      raw = await readFile(file, 'utf8');
    } catch {
      // Neutral/open mode falls back to the realistic template only if its
      // own template (workflows/custom.json) has been removed.
      if (mode !== 'custom') {
        throw upstreamError(500, `Missing ComfyUI workflow template: workflows/${mode}.json`);
      }
      raw = await readFile(path.join(workflowsDir, 'realistic.json'), 'utf8').catch(() => {
        throw upstreamError(500, 'Missing ComfyUI workflow templates: workflows/custom.json and workflows/realistic.json');
      });
    }
    try {
      return JSON.parse(raw);
    } catch {
      throw upstreamError(500, `Workflow template workflows/${fileMode}.json is not valid JSON.`);
    }
  }

  function buildWorkflow(template, { positivePrompt, negativePrompt, width, height, seed, steps }) {
    const workflow = structuredClone(template);
    const setInput = (nodeId, key, value) => {
      const node = workflow[nodeId];
      if (!node || typeof node !== 'object') {
        throw upstreamError(500, `Workflow template is missing node "${nodeId}" (check COMFY_*_NODE env).`);
      }
      node.inputs = node.inputs || {};
      node.inputs[key] = value;
    };
    setInput(nodes.checkpoint, 'ckpt_name', checkpoint);
    setInput(nodes.positive, 'text', positivePrompt);
    setInput(nodes.negative, 'text', negativePrompt ?? '');
    setInput(nodes.seed, 'seed', seed);
    if (steps !== undefined) setInput(nodes.seed, 'steps', steps);
    setInput(nodes.latent, 'width', width);
    setInput(nodes.latent, 'height', height);
    return workflow;
  }

  async function runGenerate({ mode, positivePrompt, negativePrompt, width, height, seed, steps }) {
    const template = await loadWorkflow(mode);
    const workflow = buildWorkflow(template, { positivePrompt, negativePrompt, width, height, seed, steps });

    const submitted = await fetchJson('/prompt', { method: 'POST', body: { prompt: workflow } });
    if (!submitted.res.ok || !submitted.data?.prompt_id) {
      throw upstreamError(502, `ComfyUI rejected the prompt (HTTP ${submitted.res.status}): ${submitted.text.slice(0, 200)}`);
    }
    const promptId = submitted.data.prompt_id;

    const deadline = Date.now() + timeoutMs;
    let image = null;
    while (!image) {
      if (Date.now() > deadline) {
        throw upstreamError(504, `ComfyUI timed out after ${Math.round(timeoutMs / 1000)}s (prompt ${promptId}).`);
      }
      let hist;
      try {
        hist = await fetchJson(`/history/${encodeURIComponent(promptId)}`, { timeout: 10000 });
      } catch (e) {
        if (e.status === 502 && Date.now() + pollMs < deadline) {
          await sleep(pollMs);
          continue;
        }
        throw e;
      }
      const entry = hist.data?.[promptId];
      if (entry?.status?.status_str === 'error') {
        throw upstreamError(502, `ComfyUI reported an error for prompt ${promptId}.`);
      }
      const outputs = entry?.outputs || {};
      for (const nodeOut of Object.values(outputs)) {
        const imgs = nodeOut?.images || [];
        if (imgs.length > 0) {
          image = imgs[0];
          break;
        }
      }
      if (!image) await sleep(pollMs);
    }

    const qs = new URLSearchParams({
      filename: image.filename,
      subfolder: image.subfolder || '',
      type: image.type || 'output',
    });
    let viewRes;
    try {
      viewRes = await fetch(`${baseUrl}/view?${qs.toString()}`, {
        signal: AbortSignal.timeout(30000),
      });
    } catch (e) {
      throw upstreamError(502, `Could not download image from ComfyUI: ${e.message}`);
    }
    if (!viewRes.ok) {
      throw upstreamError(502, `ComfyUI /view returned HTTP ${viewRes.status}.`);
    }
    return {
      bytes: Buffer.from(await viewRes.arrayBuffer()),
      promptId,
      sourceFilename: image.filename,
      mode,
    };
  }

  // Concurrency semaphore: at most `maxConcurrent` generations run at once
  // (hard cap 2, suited to an 8 GiB VRAM GPU); extra calls queue in order.
  let active = 0;
  let waiters = [];
  async function acquire(limit) {
    const max = Math.max(1, Math.min(2, Number.isFinite(limit) ? Math.floor(limit) : 1));
    while (active >= max) {
      await new Promise((resolve) => waiters.push(resolve));
    }
    active += 1;
  }
  function release() {
    active = Math.max(0, active - 1);
    const pending = waiters;
    waiters = [];
    pending.forEach((resolve) => resolve());
  }

  async function generate(args) {
    await acquire(args.maxConcurrent);
    try {
      return await runGenerate(args);
    } finally {
      release();
    }
  }

  return { health, loadWorkflow, buildWorkflow, generate, baseUrl, checkpoint, nodes };
}
