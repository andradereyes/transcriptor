import './style.css';
import { decodeAudio } from './audio';
import { MODELS, type FromWorker, type ModelKey, type Segment, type ToWorker } from './types';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const fileInput = $<HTMLInputElement>('file');
const drop = $<HTMLLabelElement>('drop');
const startBtn = $<HTMLButtonElement>('start');
const deviceNote = $<HTMLParagraphElement>('device-note');
const modelsBox = $<HTMLDivElement>('models');
const setup = $<HTMLElement>('setup');
const working = $<HTMLElement>('working');
const workTitle = $<HTMLElement>('work-title');
const workDetail = $<HTMLElement>('work-detail');
const workPercent = $<HTMLElement>('work-percent');
const barEl = $<HTMLElement>('bar');
const barFill = $<HTMLElement>('bar-fill');
const liveEl = $<HTMLElement>('live');
const errorBox = $<HTMLElement>('error');
const result = $<HTMLElement>('result');
const audioEl = $<HTMLAudioElement>('audio');
const transcriptEl = $<HTMLElement>('transcript');
const statsEl = $<HTMLElement>('stats');
const reviewText = $<HTMLElement>('review-text');
const newBtn = $<HTMLButtonElement>('new');

const CHECK_ICON =
  '<svg viewBox="0 0 24 24"><path d="M9.5 16.2 5.3 12a1 1 0 1 0-1.4 1.4l4.9 4.9a1 1 0 0 0 1.4 0L20.1 8.4A1 1 0 1 0 18.7 7l-9.2 9.2Z"/></svg>';

let file: File | null = null;
let device: 'webgpu' | 'wasm' = 'wasm';
let fp16 = false;
let selected: ModelKey = 'turbo';

/* ---------- Qué puede usar este navegador ---------- */

async function detectDevice() {
  try {
    const adapter = await navigator.gpu?.requestAdapter();
    if (adapter) {
      device = 'webgpu';
      fp16 = adapter.features.has('shader-f16');
    }
  } catch {
    /* sin WebGPU */
  }
  if (device !== 'webgpu') {
    deviceNote.hidden = false;
    deviceNote.textContent = 'En este navegador va a ser lento. Funciona mejor en Chrome en un computador.';
  }
}

/* ---------- Modelos ---------- */

function renderModels() {
  const saved = localStorage.getItem('modelo') as ModelKey | null;
  const fallback: ModelKey = device === 'webgpu' && fp16 ? 'turbo' : 'small';
  selected = MODELS.some((m) => m.key === saved) ? saved! : fallback;

  modelsBox.innerHTML = '';
  for (const m of MODELS) {
    const chip = document.createElement('button');
    chip.className = 'chip';
    chip.setAttribute('role', 'radio');
    chip.dataset.key = m.key;
    chip.innerHTML = `<span class="label">${m.name}</span><span class="meta">${m.size}</span>`;
    chip.addEventListener('click', () => {
      selected = m.key;
      localStorage.setItem('modelo', m.key);
      updateChips();
    });
    modelsBox.append(chip);
    void isCached(m.id).then((yes) => {
      if (yes) chip.querySelector('.meta')!.innerHTML = `${CHECK_ICON} Descargado`;
    });
  }
  updateChips();
}

function updateChips() {
  for (const chip of modelsBox.querySelectorAll<HTMLElement>('.chip')) {
    const on = chip.dataset.key === selected;
    chip.classList.toggle('on', on);
    chip.setAttribute('aria-checked', String(on));
  }
}

async function isCached(id: string): Promise<boolean> {
  try {
    const cache = await caches.open('transformers-cache');
    const keys = await cache.keys();
    return keys.some((r) => r.url.includes(`${id}/`) && r.url.includes('encoder_model'));
  } catch {
    return false;
  }
}

/* ---------- Archivo ---------- */

function setFile(f: File | undefined) {
  if (!f) return;
  file = f;
  drop.querySelector<HTMLElement>('.drop-empty')!.hidden = true;
  drop.querySelector<HTMLElement>('.drop-file')!.hidden = false;
  $('file-name').textContent = f.name;
  $('file-meta').textContent = `${formatBytes(f.size)} · toca para cambiarlo`;
  startBtn.disabled = false;
}

function clearFile() {
  file = null;
  fileInput.value = '';
  drop.querySelector<HTMLElement>('.drop-empty')!.hidden = false;
  drop.querySelector<HTMLElement>('.drop-file')!.hidden = true;
  startBtn.disabled = true;
}

fileInput.addEventListener('change', () => setFile(fileInput.files?.[0]));
drop.addEventListener('dragover', (e) => {
  e.preventDefault();
  drop.classList.add('over');
});
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', (e) => {
  e.preventDefault();
  drop.classList.remove('over');
  setFile(e.dataTransfer?.files[0]);
});

/* ---------- Progreso ---------- */

/**
 * Cambia lo que muestra la tarjeta de progreso. `fraction` en null deja la barra
 * animada sin porcentaje, para las etapas en que no se puede medir el avance.
 */
function setStage(title: string, detail: string, fraction: number | null) {
  workTitle.textContent = title;
  workDetail.textContent = detail;
  barEl.classList.toggle('indeterminate', fraction == null);
  if (fraction == null) {
    barFill.style.width = '';
    workPercent.textContent = '';
  } else {
    const f = Math.max(0, Math.min(1, fraction));
    barFill.style.width = `${f * 100}%`;
    workPercent.textContent = `${Math.floor(f * 100)} %`;
  }
}

/* ---------- Transcripción ---------- */

let worker: Worker | null = null;
let loadedModel: ModelKey | null = null;
let segments: Segment[] = [];
let running = false;
let exported = false;

function send(msg: ToWorker, transfer: Transferable[] = []) {
  worker!.postMessage(msg, transfer);
}

/** Espera mensajes del worker hasta que llegue uno del tipo indicado. */
function until<T extends FromWorker['type']>(
  type: T,
  onOther: (msg: FromWorker) => void,
): Promise<Extract<FromWorker, { type: T }>> {
  return new Promise((resolve, reject) => {
    worker!.onmessage = (e: MessageEvent<FromWorker>) => {
      const msg = e.data;
      if (msg.type === type) resolve(msg as Extract<FromWorker, { type: T }>);
      else if (msg.type === 'error') reject(new Error(msg.message));
      else onOther(msg);
    };
    worker!.onerror = (e) => reject(new Error(e.message || 'El proceso de transcripción se cerró.'));
  });
}

startBtn.addEventListener('click', () => void run());

async function run() {
  if (!file || running) return;
  running = true;
  exported = false;
  const model = selected;
  const modelInfo = MODELS.find((m) => m.key === model)!;

  setup.hidden = true;
  errorBox.hidden = true;
  result.hidden = true;
  newBtn.hidden = true;
  working.hidden = false;
  liveEl.hidden = true;
  segments = [];
  segViews.length = 0;
  currentPara = null;
  nowEl = null;
  focused = null;
  transcriptEl.innerHTML = '';
  statsEl.textContent = '';
  window.scrollTo({ top: 0 });

  try {
    // 1. Abrir el audio.
    setStage('Abriendo el audio', file.name, null);
    const tDecode = performance.now();
    const audio = await decodeAudio(file);
    const decodeMs = performance.now() - tDecode;
    const duration = audio.length / 16000;

    // 2. Descargar y preparar el modelo (solo si cambió).
    let loadMs = 0;
    if (!worker || loadedModel !== model) {
      worker?.terminate();
      worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
      let preparing = await isCached(modelInfo.id);
      if (preparing) setStage('Preparando', 'Puede tardar un minuto', null);
      else setStage('Descargando el modelo', `0 MB de ${modelInfo.size}`, 0);
      send({ type: 'load', model, device, fp16 });
      const ready = await until('ready', (msg) => {
        if (msg.type !== 'download' || preparing) return;
        if (msg.total > 0 && msg.loaded >= msg.total) {
          preparing = true;
          setStage('Preparando', 'Puede tardar un minuto', null);
        } else {
          setStage(
            'Descargando el modelo',
            `${formatBytes(msg.loaded)} de ${formatBytes(msg.total)}`,
            msg.total ? msg.loaded / msg.total : 0,
          );
        }
      });
      loadMs = ready.loadMs;
      loadedModel = model;
    }

    // 3. Transcribir.
    setStage('Transcribiendo', `0:00 de ${formatTime(duration)}`, 0);
    result.hidden = false;
    audioEl.src = URL.createObjectURL(file);
    let lastDone = 0;
    let totalWork = 0;
    // El tiempo restante se calcula desde que termina el primer tramo con voz: ese
    // primero incluye costos de arranque, y los silencios se saltan casi sin costo.
    let ref: { t: number; work: number } | null = null;
    const showProgress = (seconds: number, doneWork: number) => {
      let left = '';
      if (ref && doneWork - ref.work > 20 && totalWork > 0) {
        const rate = (doneWork - ref.work) / ((performance.now() - ref.t) / 1000);
        left = ` · quedan ${formatMinutes((totalWork - doneWork) / rate)}`;
      }
      setStage('Transcribiendo', `${formatTime(seconds)} de ${formatTime(duration)}${left}`, seconds / duration);
    };
    send({ type: 'transcribe', audio }, [audio.buffer]);
    const done = await until('done', (msg) => {
      if (msg.type === 'progress') {
        appendSegments(msg.segments);
        lastDone = msg.doneSeconds;
        totalWork = msg.totalWork;
        if (!ref && msg.doneWork > 0) ref = { t: performance.now(), work: msg.doneWork };
        showProgress(msg.doneSeconds, msg.doneWork);
        liveEl.hidden = true;
      } else if (msg.type === 'live') {
        showProgress(Math.max(lastDone, msg.seconds), msg.doneWork);
        liveEl.hidden = !msg.text.trim();
        liveEl.textContent = '…' + msg.text.trim().slice(-160);
      }
    });

    working.hidden = true;
    newBtn.hidden = false;
    const words = segments.reduce((n, s) => n + s.words.length, 0);
    const speed = duration / (done.ms / 1000);
    statsEl.textContent =
      `${formatTime(duration)} de audio en ${formatTime(done.ms / 1000)} ` +
      `(${speed.toFixed(1).replace('.', ',')}×) · ${words.toLocaleString('es')} palabras · ` +
      `${modelInfo.name.toLowerCase()} · ${device === 'webgpu' ? 'GPU' : 'CPU'}`;
    console.info('Tiempos (ms)', { decodeMs, loadMs, transcribeMs: done.ms, duration });
    console.table(
      done.timings.map((t) => ({
        'audio (s)': t.audioS,
        tokens: t.tokens,
        intentos: t.tries,
        'primer token (ms)': t.firstStepMs,
        'total (ms)': t.totalMs,
        'ms por token': Math.round((t.totalMs - t.firstStepMs) / Math.max(1, t.tokens - 1)),
      })),
    );
    updateReview();
  } catch (err) {
    console.error(err);
    working.hidden = true;
    setup.hidden = false;
    errorBox.hidden = false;
    $('error-text').textContent = explainError(err);
    worker?.terminate();
    worker = null;
    loadedModel = null;
  } finally {
    running = false;
  }
}

function explainError(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  if (/decode|EncodingError|Unable to decode/i.test(text)) {
    return 'No se pudo abrir ese archivo. Prueba con un MP3 o WAV.';
  }
  if (/memory|allocation|out of memory|OOM/i.test(text)) {
    return 'Se acabó la memoria. Prueba con un modelo más liviano o cierra otras pestañas.';
  }
  if (/fetch|network|Failed to load/i.test(text)) {
    return 'No se pudo descargar el modelo. Revisa la conexión.';
  }
  return text;
}

window.addEventListener('beforeunload', (e) => {
  if (running) e.preventDefault();
});

/* Empezar otra transcripción. */
newBtn.addEventListener('click', () => {
  if (!exported && !confirm('¿Empezar otra? Esta transcripción se va a borrar.')) return;
  audioEl.pause();
  result.hidden = true;
  setup.hidden = false;
  clearFile();
  window.scrollTo({ top: 0, behavior: 'smooth' });
});

/* ---------- Texto ---------- */

interface SegView {
  seg: Segment;
  el: HTMLElement;
}
const segViews: SegView[] = [];
let currentPara: HTMLElement | null = null;
let paraStart = 0;
let threshold = 0.5;

function appendSegments(newSegments: Segment[]) {
  for (const seg of newSegments) {
    const prev = segments.at(-1);
    segments.push(seg);
    // Párrafo nuevo si hay una pausa larga o el párrafo ya es largo.
    const gap = prev ? seg.start - prev.end : Infinity;
    if (!currentPara || gap > 1.5 || seg.start - paraStart > 50 || seg.warning) {
      currentPara = newParagraph(seg.start);
      paraStart = seg.start;
    }
    const text = currentPara.querySelector('p')!;
    if (seg.warning && !currentPara.querySelector('.warning')) {
      const w = document.createElement('div');
      w.className = 'warning';
      w.textContent = seg.warning;
      text.before(w);
    }

    const span = document.createElement('span');
    span.className = 'seg';
    span.dataset.start = String(seg.start);
    seg.words.forEach((word, i) => {
      let t = word.text;
      // La primera palabra del párrafo va sin espacio inicial.
      if (i === 0 && text.childNodes.length === 0) t = t.trimStart();
      const lead = t.match(/^\s+/)?.[0] ?? '';
      if (lead) span.append(lead);
      const w = document.createElement('span');
      w.className = 'w';
      w.textContent = t.slice(lead.length);
      w.dataset.p = word.p.toFixed(3);
      markWord(w);
      span.append(w);
    });
    text.append(span);
    segViews.push({ seg, el: span });
  }
  updateReview();
}

function markWord(w: HTMLElement) {
  const p = Number(w.dataset.p);
  const doubt = p < threshold;
  w.classList.toggle('doubt', doubt);
  w.title = doubt ? 'Puede estar mal oída' : '';
}

function newParagraph(start: number): HTMLElement {
  const para = document.createElement('div');
  para.className = 'para';
  const ts = document.createElement('button');
  ts.className = 'ts';
  ts.textContent = formatTime(start);
  ts.dataset.start = String(start);
  ts.title = 'Escuchar desde aquí';
  const body = document.createElement('div');
  body.className = 'para-text';
  body.append(document.createElement('p'));
  para.append(ts, body);
  transcriptEl.append(para);
  return para;
}

/* Clic en una palabra o en la hora: el audio salta a ese momento. */
transcriptEl.addEventListener('click', (e) => {
  const target = e.target as HTMLElement;
  const holder = target.closest<HTMLElement>('[data-start]');
  if (!holder) return;
  if (target.classList.contains('w')) focusWord(target, false);
  playFrom(Number(holder.dataset.start));
});

function playFrom(t: number) {
  audioEl.currentTime = Math.max(0, t - 0.2);
  void audioEl.play();
}

/* Resaltar el tramo que está sonando. */
let nowEl: HTMLElement | null = null;
audioEl.addEventListener('timeupdate', () => {
  const t = audioEl.currentTime;
  let lo = 0;
  let hi = segViews.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (segViews[mid].seg.start <= t) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  const v = found >= 0 && t < segViews[found].seg.end + 0.3 ? segViews[found].el : null;
  if (v !== nowEl) {
    nowEl?.classList.remove('now');
    v?.classList.add('now');
    nowEl = v;
  }
});

/* ---------- Revisión de palabras dudosas ---------- */

let focused: HTMLElement | null = null;

function doubts() {
  return [...transcriptEl.querySelectorAll<HTMLElement>('.w.doubt')];
}

function updateReview() {
  const list = doubts();
  const n = list.length;
  const pos = focused ? list.indexOf(focused) : -1;
  if (n === 0) {
    reviewText.textContent = running ? '' : 'Nada que revisar';
  } else {
    reviewText.innerHTML =
      `<strong>${n} por revisar</strong>` + (pos >= 0 ? ` · ${pos + 1} de ${n}` : '');
  }
  reviewText.title = 'Subrayadas: palabras que el modelo no está seguro de haber oído bien';
  $<HTMLButtonElement>('next-doubt').disabled = n === 0;
  $<HTMLButtonElement>('prev-doubt').disabled = n === 0;
}

function focusWord(w: HTMLElement, scroll = true) {
  focused?.classList.remove('focus');
  w.classList.add('focus');
  focused = w;
  if (scroll) w.scrollIntoView({ block: 'center', behavior: 'smooth' });
  updateReview();
}

function step(dir: 1 | -1) {
  const list = doubts();
  if (list.length === 0) return;
  let idx = focused ? list.indexOf(focused) : -1;
  if (idx === -1 && dir === -1) idx = 0;
  const next = list[(idx + dir + list.length) % list.length];
  focusWord(next);
  playFrom(Number(next.closest<HTMLElement>('[data-start]')!.dataset.start));
}

$('next-doubt').addEventListener('click', () => step(1));
$('prev-doubt').addEventListener('click', () => step(-1));

/* Cuántas palabras marcar. */
for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-threshold]')) {
  btn.addEventListener('click', () => {
    threshold = Number(btn.dataset.threshold);
    for (const b of document.querySelectorAll('[data-threshold]')) b.classList.toggle('on', b === btn);
    for (const w of transcriptEl.querySelectorAll<HTMLElement>('.w')) markWord(w);
    if (focused && !focused.classList.contains('doubt')) {
      focused.classList.remove('focus');
      focused = null;
    }
    updateReview();
  });
}

/* ---------- Copiar y descargar ---------- */

function plainText(withTimes: boolean): string {
  return [...transcriptEl.querySelectorAll<HTMLElement>('.para')]
    .map((p) => {
      const text = p.querySelector('p')!.textContent!.trim();
      return withTimes ? `[${p.querySelector('.ts')!.textContent}] ${text}` : text;
    })
    .join('\n\n');
}

$('copy').addEventListener('click', async (e) => {
  const btn = e.currentTarget as HTMLButtonElement;
  await navigator.clipboard.writeText(plainText(false));
  exported = true;
  const label = btn.querySelector('span')!;
  label.textContent = 'Copiado';
  setTimeout(() => (label.textContent = 'Copiar'), 1500);
});

$('download').addEventListener('click', () => {
  const blob = new Blob([plainText(true) + '\n'], { type: 'text/plain;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = (file?.name.replace(/\.[^.]+$/, '') ?? 'transcripcion') + '.txt';
  a.click();
  URL.revokeObjectURL(a.href);
  exported = true;
});

/* ---------- Formato ---------- */

function formatTime(s: number): string {
  s = Math.max(0, Math.round(s));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

function formatMinutes(s: number): string {
  if (s < 90) return `${Math.max(1, Math.round(s))} s`;
  return `${Math.round(s / 60)} min`;
}

function formatBytes(b: number): string {
  if (b < 1024 * 1024) return `${Math.round(b / 1024)} KB`;
  if (b < 1024 ** 3) return `${Math.round(b / 1024 ** 2)} MB`;
  return `${(b / 1024 ** 3).toFixed(2).replace('.', ',')} GB`;
}

/* ---------- Inicio ---------- */

void detectDevice().then(renderModels);
