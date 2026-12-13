import { useEffect, useRef, useState } from 'react';
import type { ChangeEvent, FormEvent, KeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import {
  IMAGE_PLAN_PRESETS,
  createProjectApi,
  deleteProjectApi,
  fetchGenerations,
  fetchHealth,
  fetchProjects,
  generateImage,
  imagePlanSystemPrompt,
  sendChat,
  updateProjectApi,
  type LumaHealth,
} from './api';
import {
  DEF,
  GENERATION_PROFILES,
  KEY,
  clean,
  cleanSettings,
  defaultSettings,
  loadInitial,
  toInternal,
  toPersisted,
  uid,
} from './storage';
import type { Generation, GenerationSettings, InternalProject, Project } from './types';

interface EphemeralLine {
  id: string;
  who: 'You' | 'LUMA';
  text: string;
  projectKey: string;
}

interface OrbState {
  mx: number;
  my: number;
  x: number;
  y: number;
  last: number;
  spinX: number;
  spinY: number;
  vx: number;
  vy: number;
  drag: { x: number; y: number } | null;
  pulse: number;
  hover: number;
  over: boolean;
}

/**
 * Faithful React port of reference/luma-design.html. Project state is kept in
 * a ref (mirroring the reference's mutable `projects` array) and mirrored into
 * React state for rendering; `show()`, `save()`, `paint()` and `add()` below
 * follow the reference script step for step.
 */
export default function App() {
  const [initial] = useState(loadInitial);
  const projectsRef = useRef<InternalProject[]>(initial.projects);
  const curRef = useRef(0);
  const canSaveRef = useRef(initial.canSave);
  const busyRef = useRef(false);

  const [projects, setProjects] = useState<InternalProject[]>(initial.projects);
  const [cur, setCur] = useState(0);
  const [status, setStatus] = useState(initial.status);
  const [name, setName] = useState(initial.projects[0].name);
  const [armed, setArmed] = useState(false);
  const [msg, setMsg] = useState('');
  // Active image-planning style (matches scripts/luma_menu.py modes). Session-only:
  // it shapes the outbound system prompt and is never stored in the project.
  // Default to the open/tag-free Custom preset: plain scene descriptions pass
  // through without style buzzwords unless the user explicitly picks a preset.
  const [imageMode, setImageMode] = useState<string>(() =>
    IMAGE_PLAN_PRESETS.some((pr) => pr.id === 'custom') ? 'custom' : (IMAGE_PLAN_PRESETS[0]?.id ?? 'custom'),
  );
  const [selectedGenId, setSelectedGenId] = useState<string | null>(null);
  const [tab, setTab] = useState<'canvas' | 'files' | 'code'>('canvas');
  const [health, setHealth] = useState<LumaHealth | null>(null);
  const [generations, setGenerations] = useState<Generation[]>([]);
  const [generating, setGenerating] = useState(false);
  const [genNote, setGenNote] = useState('');
  const [chatExpanded, setChatExpanded] = useState(false);
  const [draftSettings, setDraftSettings] = useState<GenerationSettings>(() => defaultSettings());
  const syncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [ephemeral, setEphemeral] = useState<EphemeralLine[]>([]);

  const orbRef = useRef<HTMLCanvasElement>(null);
  const bunnyRef = useRef<SVGSVGElement>(null);
  const eyesRef = useRef<SVGGElement>(null);
  const logRef = useRef<HTMLDivElement>(null);
  const msgRef = useRef<HTMLInputElement>(null);
  const calmRef = useRef(
    typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  );
  const orbStateRef = useRef<OrbState>({
    mx: 0, my: 0, x: 0, y: 0, last: 0,
    spinX: .35, spinY: 0, vx: 0, vy: 0,
    drag: null, pulse: -1e9, hover: 0, over: false,
  });

  const current = projects[cur] ?? projects[0];

  // Reference: const save = () => { if (!canSave) return; try { localStorage.setItem(KEY, …) } catch { status(…) } }
  function save(list: InternalProject[]) {
    if (!canSaveRef.current) return;
    try {
      localStorage.setItem(KEY, JSON.stringify(list.map(toPersisted)));
    } catch {
      setStatus('Couldn’t save in this browser. Export to keep your work.');
    }
  }

  function commit(next: InternalProject[]) {
    projectsRef.current = next;
    setProjects(next);
    save(next);
  }

  // MongoDB sync (best-effort; localStorage remains the offline fallback).
  function syncProject(proj: InternalProject, patch?: Partial<Project>) {
    const payload: Project = {
      name: patch?.name ?? proj.name,
      colors: patch?.colors ?? proj.colors,
      chat: patch?.chat ?? proj.chat,
      settings: patch?.settings ?? proj.settings,
    };
    if (proj.mongoId) {
      updateProjectApi(proj.mongoId, payload).catch(() => {});
    } else {
      createProjectApi(payload)
        .then((created) => {
          commit(projectsRef.current.map((x) => (x.key === proj.key ? { ...x, mongoId: created.id } : x)));
        })
        .catch(() => {});
    }
  }

  function scheduleSync(proj: InternalProject, patch: Partial<Project>) {
    if (syncTimerRef.current) clearTimeout(syncTimerRef.current);
    syncTimerRef.current = setTimeout(() => syncProject(proj, patch), 500);
  }

  // Reference: function show() { …; armed = false; …; paint(); }
  // The log render (greeting + stored chat) and paint() effect below are its other halves.
  function show(index: number, list: InternalProject[] = projectsRef.current) {
    curRef.current = index;
    setCur(index);
    setName(list[index].name);
    setEphemeral([]);
    setArmed(false);
  }

  // Reference: const add = p => { projects.push(clean(p)); cur = projects.length - 1; save(); show(); };
  function add(p: unknown) {
    const created = toInternal(p);
    const next = [...projectsRef.current, created];
    commit(next);
    show(next.length - 1, next);
    syncProject(created);
  }

  // Reference: paint() — set the --* custom properties from the current project's colors.
  // (Colour inputs are controlled from the same values, as paint() also sets them.)
  useEffect(() => {
    if (!current) return;
    Object.entries(current.colors).forEach(([k, v]) => {
      document.documentElement.style.setProperty('--' + k, v);
    });
  }, [current]);

  // Reference line() scrolls the log to the bottom on every append.
  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [current?.key, current?.chat, ephemeral]);

  // Health indicators (MongoDB / ComfyUI / Ollama), refreshed every 15s.
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const h = await fetchHealth();
        if (!cancelled) setHealth(h);
      } catch {
        if (!cancelled) setHealth({ ok: false, model: 'llama3:latest', mongo: 'down', comfyui: 'down' });
      }
    };
    void load();
    const t = setInterval(() => { void load(); }, 15000);
    return () => { cancelled = true; clearInterval(t); };
  }, []);

  // Initial MongoDB sync: adopt server projects when present, otherwise push
  // the localStorage projects up. Mongo down -> stay purely local.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      let serverProjects;
      try {
        serverProjects = await fetchProjects();
      } catch {
        return;
      }
      if (cancelled) return;
      if (serverProjects.length === 0) {
        const withIds: InternalProject[] = [];
        for (const proj of projectsRef.current) {
          try {
            const created = await createProjectApi({ name: proj.name, colors: proj.colors, chat: proj.chat, settings: proj.settings });
            withIds.push({ ...proj, mongoId: created.id });
          } catch {
            withIds.push(proj);
          }
        }
        if (!cancelled) commit(withIds);
      } else {
        const internal = serverProjects.map((proj) => ({ ...toInternal(proj), mongoId: proj.id }));
        const curProj = projectsRef.current[curRef.current];
        let idx = internal.findIndex((proj) => proj.mongoId === curProj?.mongoId);
        if (idx < 0) idx = Math.min(curRef.current, internal.length - 1);
        commit(internal);
        show(idx, internal);
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (current) setDraftSettings(cleanSettings(current.settings));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current?.key, current?.mongoId, current?.settings]);

  // Generations gallery for the active (Mongo-synced) project.
  useEffect(() => {
    const id = current?.mongoId;
    if (!id) {
      setGenerations([]);
      return;
    }
    let cancelled = false;
    fetchGenerations(id)
      .then((g) => { if (!cancelled) setGenerations(g); })
      .catch(() => { if (!cancelled) setGenerations([]); });
    return () => { cancelled = true; };
  }, [current?.mongoId]);

  function handleListChange(e: ChangeEvent<HTMLSelectElement>) {
    show(Number(e.target.value));
  }

  function handleNew() {
    add({
      name: 'Project ' + (projectsRef.current.length + 1),
      colors: projectsRef.current[curRef.current].colors,
    });
  }

  function handleRename() {
    const newName = name.trim() || 'Untitled';
    const next = projectsRef.current.map((p, i) => (i === curRef.current ? { ...p, name: newName } : p));
    commit(next);
    show(curRef.current, next);
    syncProject(next[curRef.current], { name: newName });
  }

  function handleDelete() {
    if (!armed) {
      setArmed(true);
      return;
    }
    const deleted = projectsRef.current[curRef.current];
    let next = projectsRef.current.filter((_, i) => i !== curRef.current);
    if (!next.length) next = [toInternal(clean({}))];
    commit(next);
    show(0, next);
    if (deleted?.mongoId) deleteProjectApi(deleted.mongoId).catch(() => {});
    if (!projectsRef.current[0]?.mongoId) syncProject(projectsRef.current[0]);
  }

  function handleColorInput(k: string, value: string) {
    const next = projectsRef.current.map((p, i) =>
      i === curRef.current ? { ...p, colors: { ...p.colors, [k]: value } } : p,
    );
    commit(next);
    scheduleSync(next[curRef.current], { colors: next[curRef.current].colors });
  }

  function applySettings() {
    const cleaned = cleanSettings(draftSettings);
    const next = projectsRef.current.map((proj, i) =>
      i === curRef.current ? { ...proj, settings: cleaned } : proj,
    );
    commit(next);
    setDraftSettings(cleaned);
    syncProject(next[curRef.current], { settings: cleaned });
    setStatus(`Generation settings saved (${cleaned.profile}, ${cleaned.width}x${cleaned.height}, ${cleaned.steps} steps).`);
  }

  function handleReset() {
    const next = projectsRef.current.map((p, i) =>
      i === curRef.current ? { ...p, colors: { ...DEF } } : p,
    );
    commit(next);
    syncProject(next[curRef.current], { colors: { ...DEF } });
  }

  function handleExport() {
    const project = toPersisted(projectsRef.current[curRef.current]);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(
      new Blob([JSON.stringify({ format: 'luma-project', version: 1, project }, null, 2)], {
        type: 'application/json',
      }),
    );
    a.download = (project.name.replace(/[^a-z0-9]+/gi, '-') || 'project') + '.luma.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  async function handleImport(e: ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    if (!f) return;
    try {
      if (f.size > 2e6) throw new Error('too big');
      const d = (await JSON.parse(await f.text())) as { format?: unknown; version?: unknown; project?: unknown };
      if (d.format !== 'luma-project' || d.version !== 1 || !d.project) throw new Error('not a luma project');
      add(d.project);
      setStatus('Imported as a new project.');
    } catch {
      setStatus('That isn’t a LUMA project file under 2 MB.');
    }
    e.target.value = '';
  }

  async function handleChatSubmit(e: FormEvent) {
    e.preventDefault();
    const text = msg.trim();
    const p = projectsRef.current[curRef.current];
    if (!text || busyRef.current) return;
    busyRef.current = true;
    setMsg('');
    const thinkingId = uid();
    setEphemeral((prev) => [
      ...prev,
      { id: uid(), who: 'You', text, projectKey: p.key },
      { id: thinkingId, who: 'LUMA', text: 'thinking…', projectKey: p.key },
    ]);
    try {
      const reply = await sendChat([
        { role: 'system', content: imagePlanSystemPrompt(imageMode) },
        ...p.chat,
        { role: 'user', content: text },
      ]);
      if (projectsRef.current.some((proj) => proj.key === p.key)) {
        const next = projectsRef.current.map((proj) =>
          proj.key === p.key
            ? { ...proj, chat: [...proj.chat, { role: 'user' as const, content: text }, { role: 'assistant' as const, content: reply }] }
            : proj,
        );
        commit(next);
        const savedProj = next.find((proj) => proj.key === p.key);
        if (savedProj) syncProject(savedProj);
        if (projectsRef.current[curRef.current]?.key === p.key) show(curRef.current, next);
      }
    } catch {
      setEphemeral((prev) =>
        prev.map((l) => (l.id === thinkingId ? { ...l, text: 'I’m not connected to a model yet.' } : l)),
      );
    }
    busyRef.current = false;
  }

  // Extract the Positive/Negative sections from the latest planner reply.
  function plannedPromptFrom(chat: InternalProject['chat']): { positive: string; negative: string } | null {
    const section = (text: string, name: string): string => {
      const clean = text.replace(/\*\*/g, '');
      const lines = clean.split('\n');
      const start = lines.findIndex((l) => l.trim().toLowerCase().startsWith(name.toLowerCase()));
      if (start < 0) return '';
      const firstLine = lines[start];
      const at = firstLine.toLowerCase().indexOf(name.toLowerCase());
      const first = firstLine.slice(at + name.length).replace(/^[:\s]+/, '').trim();
      const parts = first ? [first] : [];
      const header = /^(concept|positive prompt|composition|lighting|negative)\b/i;
      for (let i = start + 1; i < lines.length; i++) {
        if (header.test(lines[i].trim())) break;
        if (lines[i].trim()) parts.push(lines[i].trim());
      }
      return parts.join(' ').replace(/^["']|["']$/g, '').trim();
    };
    for (let i = chat.length - 1; i >= 0; i--) {
      const m = chat[i];
      if (m.role !== 'assistant') continue;
      const positive = section(m.content, 'Positive Prompt');
      if (positive) {
        return { positive: positive.slice(0, 4000), negative: section(m.content, 'Negative').slice(0, 2000) };
      }
    }
    const lastAssistant = [...chat].reverse().find((m) => m.role === 'assistant');
    if (lastAssistant) return { positive: lastAssistant.content.slice(0, 4000), negative: '' };
    const lastUser = [...chat].reverse().find((m) => m.role === 'user');
    return lastUser ? { positive: lastUser.content.slice(0, 4000), negative: '' } : null;
  }

  async function handleGenerate() {
    const proj = projectsRef.current[curRef.current];
    if (!proj || generating) return;
    const planned = plannedPromptFrom(proj.chat);
    if (!planned) {
      setGenNote('Ask the planner for an image plan first.');
      return;
    }
    if (!proj.mongoId) {
      setGenNote('MongoDB is down - generation needs a synced project.');
      return;
    }
    setGenerating(true);
    setGenNote('Generating image in ComfyUI... (can take a minute)');
    try {
      const cs = proj.settings;
      const size = {
        width: cs?.width ?? 1024,
        height: cs?.height ?? (imageMode === 'sticker' ? 1024 : 768),
      };
      const gen = await generateImage({
        projectId: proj.mongoId,
        mode: imageMode,
        positivePrompt: planned.positive,
        negativePrompt: planned.negative,
        ...size,
        steps: cs?.steps,
        maxConcurrent: cs?.maxConcurrent,
      });
      setGenNote(`Generated (${gen.mode}) - seed ${gen.seed}`);
      try {
        setGenerations(await fetchGenerations(proj.mongoId));
      } catch {
        /* gallery refreshes on next poll/navigation */
      }
      setTab('canvas');
    } catch (e) {
      setGenNote(e instanceof Error ? e.message : 'Generation failed.');
    } finally {
      setGenerating(false);
    }
  }

  // ---- Orb canvas + pointer-following bunny (reference script, lines 146-240) ----
  useEffect(() => {
    const orb = orbRef.current;
    const bunny = bunnyRef.current;
    if (!orb || !bunny) return;
    const ctx = orb.getContext('2d');
    if (!ctx) return;
    const g: CanvasRenderingContext2D = ctx;
    const S = orbStateRef.current;
    const calm = calmRef.current;
    const C = 180, TAU = Math.PI * 2;
    const circle = (cx: number, cy: number, r: number) => { g.beginPath(); g.arc(cx, cy, r, 0, TAU); };
    const halo = (cx: number, cy: number, r: number, color: string, alpha: number) => {
      const h = g.createRadialGradient(cx, cy, 0, cx, cy, r);
      h.addColorStop(0, color + 'ff'); h.addColorStop(1, color + '00');
      g.globalAlpha = alpha; g.fillStyle = h; circle(cx, cy, r); g.fill(); g.globalAlpha = 1;
    };
    // points on the surface: the front is bright, the far side hidden
    function surface(R: number, color: string) {
      const yaw = S.spinY + S.x * .9, pitch = S.spinX - S.y * .9;
      const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
      g.fillStyle = color;
      const dot = (px: number, py: number, pz: number, size: number) => {
        const x1 = px * cy + pz * sy, z1 = pz * cy - px * sy, y1 = py * cp - z1 * sp, z2 = py * sp + z1 * cp;
        if (z2 <= 0) return;
        g.globalAlpha = .15 + .75 * z2;
        circle(C + x1 * R, C + y1 * R, size * (.4 + .6 * z2)); g.fill();
      };
      for (let ring = 0; ring < 6; ring++) for (let i = 0; i < 120; i++) { // six great circles
        const a = i / 120 * TAU, turn = ring * Math.PI / 6, u = Math.cos(a), v = Math.sin(a);
        ring < 3 ? dot(u * Math.cos(turn * 2), v, u * Math.sin(turn * 2), 1.2)
                 : dot(u, v * Math.cos(turn * 2 + .5), v * Math.sin(turn * 2 + .5), 1.2);
      }
      g.globalAlpha = 1;
    }
    function draw(t: number) {
      const { accent, glow } = (projectsRef.current[curRef.current] ?? projectsRef.current[0]).colors;
      const k = calm ? 1 : 1 - Math.exp(-Math.min(50, t - S.last) / 320); S.last = t;
      S.x += (S.mx - S.x) * k; S.y += (S.my - S.y) * k;
      const s = calm ? 0 : t;
      g.clearRect(0, 0, 360, 360);
      g.save(); g.translate(C, C); g.rotate(s / 16000 + S.x * .4); g.strokeStyle = accent; g.lineWidth = 1.3;
      const r = 52;
      for (let a = -2; a <= 2; a++) for (let b = -2; b <= 2; b++) {
        if (Math.abs(a + b) > 2) continue;
        g.globalAlpha = .25 + .18 * Math.sin(s / 900 - Math.hypot(a + b / 2, b * .866) * 1.6);
        circle((a + b / 2) * r, b * r * .866, r); g.stroke();
      }
      g.globalAlpha = .6; circle(0, 0, 3 * r); g.stroke(); g.restore();
      halo(C, C, 122, glow, .22);
      g.save(); g.translate(C, C + 112); g.scale(1, .2); halo(0, 0, 90, '#000000', .8); g.restore(); // shadow under the ball
      S.hover += ((S.over ? 1 : 0) - S.hover) * .12;
      if (!S.drag) { S.spinY += S.vy + (calm ? 0 : .003); S.spinX += S.vx; S.vx *= .96; S.vy *= .96; }
      const age = (performance.now() - S.pulse) / 600;
      if (age < 1 && !calm) { g.strokeStyle = glow; g.lineWidth = 2; g.globalAlpha = 1 - age; circle(C, C, 96 + age * 70); g.stroke(); g.globalAlpha = 1; }
      const R = 92 + S.hover * 8, lx = C - 30 + S.x * 34, ly = C - 34 + S.y * 34; // light source follows the mouse
      // sphere body: bright toward the light, dark at the far edge
      const body = g.createRadialGradient(lx, ly, 4, C, C, R);
      body.addColorStop(0, '#ffffff'); body.addColorStop(.16, glow); body.addColorStop(.5, accent); body.addColorStop(1, '#0b0420');
      g.fillStyle = body; circle(C, C, R); g.fill();
      g.save(); circle(C, C, R); g.clip();
      g.globalCompositeOperation = 'lighter';
      for (let i = 0; i < 4; i++) { // light drifting inside the glass
        const a = s / (2600 + i * 700) * (i % 2 ? -1 : 1) + i * 1.7;
        halo(C + Math.cos(a) * 44 - S.x * 14, C + Math.sin(a * 1.3) * 44 - S.y * 14, 40, i % 2 ? glow : accent, .14);
      }
      halo(C - S.x * 30 + 26, C - S.y * 30 + 50, 50, accent, .35); // bounce light underneath
      surface(R * .98, '#ffffff');
      g.restore();
      const rim = g.createRadialGradient(C, C, R * .8, C, C, R);
      rim.addColorStop(0, accent + '00'); rim.addColorStop(.95, accent + '66'); rim.addColorStop(1, '#ffffff99');
      g.fillStyle = rim; circle(C, C, R); g.fill();
      g.save(); g.translate(lx - 6, ly - 8); g.rotate(-.7); g.scale(1, .55); halo(0, 0, 30, '#ffffff', .95); g.restore(); // glint
      raf = requestAnimationFrame(draw);
    }
    let raf = requestAnimationFrame(draw);

    const eyes = eyesRef.current;
    const ears = bunny.querySelectorAll('.ear');
    const onPointerMove = (e: PointerEvent) => {
      const o = orb.getBoundingClientRect(), b = bunny.getBoundingClientRect();
      S.mx = Math.max(-1, Math.min(1, (e.clientX - o.x - o.width / 2) / 400));
      S.my = Math.max(-1, Math.min(1, (e.clientY - o.y - o.height / 2) / 400));
      const dx = e.clientX - b.x - b.width / 2, dy = e.clientY - b.y - b.height / 2, d = Math.hypot(dx, dy) || 1, q = Math.min(3, d / 40);
      if (eyes) eyes.style.transform = `translate(${dx / d * q}px, ${dy / d * q}px)`;
      ears.forEach((ear, i) => {
        (ear as SVGGElement).style.transform = d < 120 ? `rotate(${i ? -7 : 7}deg)` : '';
      });
    };
    addEventListener('pointermove', onPointerMove);
    return () => {
      cancelAnimationFrame(raf);
      removeEventListener('pointermove', onPointerMove);
    };
  }, []);

  // Reference orb pointer handlers: spin — drag to throw the ball; it keeps rolling and slows down.
  function orbPointerDown(e: ReactPointerEvent<HTMLCanvasElement>) {
    const S = orbStateRef.current;
    S.drag = { x: e.clientX, y: e.clientY }; S.vx = S.vy = 0; S.pulse = performance.now();
    e.currentTarget.setPointerCapture(e.pointerId);
    e.currentTarget.style.cursor = 'grabbing';
  }

  function orbPointerMove(e: ReactPointerEvent<HTMLCanvasElement>) {
    const S = orbStateRef.current;
    if (!S.drag) return;
    S.vy = (e.clientX - S.drag.x) * .012; S.vx = (e.clientY - S.drag.y) * -.012;
    S.spinY += S.vy; S.spinX += S.vx; S.drag = { x: e.clientX, y: e.clientY };
  }

  function orbPointerUp(e: ReactPointerEvent<HTMLCanvasElement>) {
    orbStateRef.current.drag = null;
    e.currentTarget.style.cursor = 'grab';
  }

  const hop = () => {
    const bunny = bunnyRef.current;
    if (bunny && !calmRef.current) {
      bunny.animate(
        [{ transform: 'none' }, { transform: 'translateY(-20px)' }, { transform: 'none' }],
        450,
      );
    }
    msgRef.current?.focus();
  };

  function bunnyKeyDown(e: KeyboardEvent<SVGSVGElement>) {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      hop();
    }
  }

  if (!current) return null;
  const visibleEphemeral = ephemeral.filter((l) => l.projectKey === current.key);
  const selectedGen = generations.find((g) => g.id === selectedGenId) ?? null;

  return (
    <div className="app">
      <aside className="panel col">
        <details id="settings">
          <summary aria-label="Settings" title="Settings">⚙</summary>
          <div className="row" id="colors" style={{ marginTop: 8, justifyContent: 'center' }}>
            <label>Night <input type="color" data-k="bg" value={current.colors.bg} onInput={(e) => handleColorInput('bg', e.currentTarget.value)} /></label>
            <label>Panel <input type="color" data-k="panel" value={current.colors.panel} onInput={(e) => handleColorInput('panel', e.currentTarget.value)} /></label>
            <label>Accent <input type="color" data-k="accent" value={current.colors.accent} onInput={(e) => handleColorInput('accent', e.currentTarget.value)} /></label>
            <label>Glow <input type="color" data-k="glow" value={current.colors.glow} onInput={(e) => handleColorInput('glow', e.currentTarget.value)} /></label>
            <button id="reset" type="button" onClick={handleReset}>Reset colours</button>
          </div>
        </details>
        <canvas
          id="orb"
          ref={orbRef}
          width="360"
          height="360"
          role="img"
          aria-label="Glowing orb"
          style={{ width: 190, height: 190, margin: 'auto', cursor: 'grab', touchAction: 'none' }}
          onPointerEnter={() => { orbStateRef.current.over = true; }}
          onPointerLeave={() => { orbStateRef.current.over = false; }}
          onPointerDown={orbPointerDown}
          onPointerMove={orbPointerMove}
          onPointerUp={orbPointerUp}
          onPointerCancel={orbPointerUp}
        />
        <h1>LUMA</h1>

        <div style={{ marginTop: 'auto', display: 'flex', gap: 8, alignItems: 'flex-end' }}>
          <svg
            id="bunny"
            ref={bunnyRef}
            tabIndex={0}
            role="button"
            aria-label="Make the bunny hop"
            width="90"
            height="98"
            viewBox="0 0 120 130"
            onClick={hop}
            onKeyDown={bunnyKeyDown}
          >
            <g fill="#d9ccff">
              <g className="ear"><ellipse cx="47" cy="32" rx="8" ry="28" transform="rotate(-14 47 32)" /></g>
              <g className="ear"><ellipse cx="70" cy="32" rx="8" ry="28" transform="rotate(12 70 32)" /></g>
              <circle cx="59" cy="66" r="23" />
              <ellipse cx="59" cy="103" rx="30" ry="25" />
            </g>
            <g id="eyes" ref={eyesRef} fill="#2a1a57">
              <circle cx="50" cy="64" r="3" />
              <circle cx="68" cy="64" r="3" />
            </g>
            <path d="M59 72l-4-3h8z" fill="#f29ac4" />
            <path d="M64 89a16 16 0 1 0 11 27 13 13 0 0 1-11-27z" style={{ fill: 'var(--glow)' }} />
          </svg>
          <div style={{ flex: 1, minWidth: 0, border: '1px solid var(--line)', borderRadius: '14px 14px 14px 4px', padding: 8 }}>
            <div id="log" ref={logRef} aria-live="polite" style={{ maxHeight: chatExpanded ? 520 : 220, overflow: 'auto', overflowWrap: 'anywhere' }}>
              <p>LUMA: Hello. What shall we make?</p>
              {current.chat.map((m, i) => (
                <p key={i}>{m.role === 'user' ? 'You' : 'LUMA'}: {m.content}</p>
              ))}
              {visibleEphemeral.map((l) => (
                <p key={l.id}>{l.who}: {l.text}</p>
              ))}
            </div>
            <div className="row preset-row" role="group" aria-label="Image planning style">
              <span className="preset-label">Style:</span>
              {IMAGE_PLAN_PRESETS.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className="preset-button"
                  aria-pressed={imageMode === preset.id}
                  aria-label={`Image planning style: ${preset.label}`}
                  title={`${preset.label} preset`}
                  onClick={() => setImageMode(preset.id)}
                >
                  {preset.label}
                </button>
              ))}
            </div>
            <form id="chat" className="row" style={{ flexWrap: 'nowrap', marginTop: 6 }} onSubmit={handleChatSubmit}>
              <input
                ref={msgRef}
                id="msg"
                aria-label="Message"
                placeholder="Message LUMA"
                autoComplete="off"
                style={{ flex: 1, minWidth: 0 }}
                value={msg}
                onChange={(e) => setMsg(e.target.value)}
              />
              <button>Send</button>
            </form>
            <div className="row" style={{ marginTop: 6 }}>
              <button type="button" onClick={handleGenerate} disabled={generating}>
                {generating ? 'Generating...' : 'Generate Image'}
              </button>
              <button
                type="button"
                aria-pressed={chatExpanded}
                onClick={() => setChatExpanded((v) => !v)}
                title={chatExpanded ? 'Shrink the chat transcript' : 'Expand the chat transcript'}
              >
                {chatExpanded ? 'Compact Chat' : 'Expand Chat'}
              </button>
              {genNote && (
                <span role="status" style={{ fontSize: 12, opacity: 0.85 }}>{genNote}</span>
              )}
            </div>
          </div>
        </div>
      </aside>

      <main className="col">
        <section className="panel col">
          <h2>Saved projects</h2>
          <div className="row">
            <select id="list" aria-label="Project" value={cur} onChange={handleListChange}>
              {projects.map((p, i) => (
                <option key={p.key} value={i}>{p.name}</option>
              ))}
            </select>
            <input id="name" aria-label="Project name" maxLength={60} placeholder="Project name" value={name} onChange={(e) => setName(e.target.value)} />
            <button id="new" type="button" onClick={handleNew}>New</button>
            <button id="rename" type="button" onClick={handleRename}>Rename</button>
            <button id="del" type="button" onClick={handleDelete}>{armed ? 'Click again to delete' : 'Delete'}</button>
          </div>
          <div className="row">
            <button id="export" type="button" onClick={handleExport}>Export project</button>
            <label className="file">Import project{' '}
              <input type="file" id="import" accept=".json" style={{ maxWidth: 190 }} onChange={handleImport} />
            </label>
          </div>
          <div className="row" aria-label="Generation capacity settings">
            <label>Profile{' '}
              <select
                aria-label="Generation profile"
                value={draftSettings.profile}
                onChange={(e) => {
                  const prof = GENERATION_PROFILES[e.target.value];
                  if (prof) setDraftSettings({ ...prof });
                }}
              >
                {Object.values(GENERATION_PROFILES).map((prof) => (
                  <option key={prof.profile} value={prof.profile}>{prof.profile}</option>
                ))}
              </select>
            </label>
            {(['width', 'height', 'steps', 'maxConcurrent'] as const).map((k) => (
              <label key={k}>{k}{' '}
                <input
                  type="number"
                  aria-label={`Generation ${k}`}
                  style={{ width: 64 }}
                  value={draftSettings[k]}
                  min={k === 'width' || k === 'height' ? 64 : 1}
                  max={k === 'width' || k === 'height' ? 2048 : k === 'steps' ? 40 : 2}
                  step={k === 'width' || k === 'height' ? 8 : 1}
                  onChange={(e) => setDraftSettings((d) => ({ ...d, [k]: Number(e.target.value) }))}
                />
              </label>
            ))}
            <button type="button" onClick={applySettings}>Apply settings</button>
          </div>
          <p id="status" role="status">{status}</p>
        </section>
        <section className="panel tabs">
          <input type="radio" name="t" id="t1" checked={tab === 'canvas'} onChange={() => setTab('canvas')} /><label htmlFor="t1">Canvas</label>
          <input type="radio" name="t" id="t2" checked={tab === 'files'} onChange={() => setTab('files')} /><label htmlFor="t2">Files</label>
          <input type="radio" name="t" id="t3" checked={tab === 'code'} onChange={() => setTab('code')} /><label htmlFor="t3">Code</label>
          <div className="view v1">
            {generations.length > 0 ? (
              <div style={{ width: '100%' }}>
                {selectedGen && (
                  <div className="preview">
                    <div className="row" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
                      <button type="button" onClick={() => setSelectedGenId(null)}>← Back to gallery</button>
                      <span>
                        {selectedGen.mode} · seed {selectedGen.seed} · {selectedGen.width}x{selectedGen.height}
                        {selectedGen.steps ? ` · ${selectedGen.steps} steps` : ''} · {new Date(selectedGen.createdAt).toLocaleString()}
                      </span>
                    </div>
                    <img className="preview-img" src={selectedGen.imageUrl} alt={selectedGen.positivePrompt} />
                    <div className="preview-meta">
                      <p><b>Prompt:</b> {selectedGen.positivePrompt}</p>
                      {selectedGen.negativePrompt && <p><b>Negative:</b> {selectedGen.negativePrompt}</p>}
                      <p>
                        <small>{selectedGen.filename} · </small>
                        <a href={selectedGen.imageUrl} target="_blank" rel="noreferrer">Open full size</a>
                      </p>
                    </div>
                  </div>
                )}
                <div className="gallery">
                  {generations.map((g) => (
                    <figure
                      key={g.id}
                      className={`gallery-item${g.id === selectedGenId ? ' selected' : ''}`}
                      title="Click to preview large"
                      onClick={() => setSelectedGenId(g.id)}
                    >
                      <img src={g.imageUrl} alt={g.positivePrompt} />
                      <figcaption>
                        {g.mode} · seed {g.seed} · {new Date(g.createdAt).toLocaleDateString()}{' '}
                        <button
                          type="button"
                          onClick={(e) => { e.stopPropagation(); setSelectedGenId(g.id); }}
                        >
                          View large
                        </button>
                      </figcaption>
                    </figure>
                  ))}
                </div>
              </div>
            ) : (
              'No image yet.'
            )}
          </div>
          <div className="view v2" style={{ textAlign: 'left' }}>
            <div>
              <p><b>Workflows</b></p>
              <ul>
                {IMAGE_PLAN_PRESETS.map((pr) => (
                  <li key={pr.id}>workflows/{pr.id}.json <small>{pr.label} template{pr.id === 'custom' ? ' (neutral/open)' : ''}</small></li>
                ))}
              </ul>
              <p style={{ marginTop: 10 }}><b>Generated outputs</b></p>
              {generations.length > 0 ? (
                <ul>
                  {generations.map((g) => (
                    <li key={g.id}>
                      <a href={g.imageUrl} target="_blank" rel="noreferrer">{g.filename}</a>
                      <small>{g.mode} · seed {g.seed} · {new Date(g.createdAt).toLocaleString()}</small>
                    </li>
                  ))}
                </ul>
              ) : (
                <p>None generated for this project yet.</p>
              )}
              <p style={{ marginTop: 10 }}><b>Saved prompts</b></p>
              {generations.length > 0 ? (
                <ul>
                  {generations.map((g) => (
                    <li key={g.id}>{g.positivePrompt}<small>{g.mode} · {g.width}x{g.height} · seed {g.seed}</small></li>
                  ))}
                </ul>
              ) : (
                <p>No saved prompts yet - chat with the planner, then Generate Image.</p>
              )}
            </div>
          </div>
          <div className="view v3">
            {generations[0] ? (
              <pre className="gen-code">{JSON.stringify({
                mode: generations[0].mode,
                positivePrompt: generations[0].positivePrompt,
                negativePrompt: generations[0].negativePrompt,
                width: generations[0].width,
                height: generations[0].height,
                seed: generations[0].seed,
                workflow: `workflows/${generations[0].mode}.json`,
                image: generations[0].imageUrl,
              }, null, 2)}</pre>
            ) : (
              'Code view isn’t connected yet.'
            )}
          </div>
        </section>
      </main>

      <aside className="col">
        <section className="panel"><h2>Agents</h2>Not connected yet.</section>
        <section className="panel"><h2>Activity</h2>Nothing recorded yet.</section>
        <section className="panel"><h2>Resources</h2>
          <ul>
            <li>{'MongoDB: '}<small>{health ? `${health.mongo} · 127.0.0.1:27017` : 'checking...'}</small></li>
            <li>{'ComfyUI: '}<small>{health ? `${health.comfyui} · 127.0.0.1:8188` : 'checking...'}</small></li>
            <li>{'Ollama: '}<small>{health ? `${health.model} · 127.0.0.1:11434` : 'checking...'}</small></li>
          </ul>
        </section>
      </aside>
    </div>
  );
}
