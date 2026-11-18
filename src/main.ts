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
const phasesEl = $<HTMLElement>('phases');
const barEl = $<HTMLElement>('bar');
const liveEl = $<HTMLElement>('live');
const workDetail = $<HTMLElement>('work-detail');
const barFill = $<HTMLElement>('bar-fill');
const errorBox = $<HTMLElement>('error');
const result = $<HTMLElement>('result');
const audioEl = $<HTMLAudioElement>('audio');
const transcriptEl = $<HTMLElement>('transcript');
const statsEl = $<HTMLElement>('stats');
const reviewText = $<HTMLElement>('review-text');
const newBtn = $<HTMLButtonElement>('new');

let file: File | null = null;
let device: 'webgpu' | 'wasm' = 'wasm';
let fp16 = false;

/* ---------- Detección de WebGPU ---------- */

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

  if (device === 'webgpu' && fp16) {
    deviceNote.textContent = 'Este navegador puede usar la tarjeta gráfica (WebGPU).';
  } else if (device === 'webgpu') {
    deviceNote.textContent =
      'Este navegador puede usar la tarjeta gráfica, pero sin precisión media (fp16). ' +
      'El modelo Grande pesará el doble; conviene el Mediano.';
    deviceNote.classList.add('warn');
  } else {
    deviceNote.textContent =
      'Este navegador no tiene WebGPU, así que se usará solo el procesador. Va a ser lento: ' +
      'usa el modelo Mediano o el Pequeño. Chrome o Edge actualizados sí tienen WebGPU.';
    deviceNote.classList.add('warn');
  }
}

/* ---------- Selector de modelo ---------- */

function renderModels() {
  const saved = localStorage.getItem('modelo') as ModelKey | null;
  const fallback: ModelKey = device === 'webgpu' && fp16 ? 'turbo' : 'small';
  const selected = MODELS.some((m) => m.key === saved) ? saved : fallback;

  modelsBox.innerHTML = '';
  for (const m of MODELS) {
    const label = document.createElement('label');
    label.className = 'model';
    label.innerHTML = `
      <input type="radio" name="model" value="${m.key}" ${m.key === selected ? 'checked' : ''} />
      <span><span class="name">${m.name}</span><span class="cached" hidden>descargado</span></span>
      <span class="size">${m.size}</span>
      <span class="desc">${m.note}</span>`;
    modelsBox.append(label);
    void isCached(m.id).then((yes) => {
      if (yes) label.querySelector<HTMLElement>('.cached')!.hidden = false;
    });
  }
  modelsBox.addEventListener('change', () => localStorage.setItem('modelo', selectedModel()));
}

function selectedModel(): ModelKey {
  return (modelsBox.querySelector<HTMLInputElement>('input:checked')?.value ?? 'turbo') as ModelKey;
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
  drop.classList.add('has-file');
  drop.querySelector<HTMLElement>('.drop-empty')!.hidden = true;
  drop.querySelector<HTMLElement>('.drop-file')!.hidden = false;
  $('file-name').textContent = f.name;
  $('file-meta').textContent = `${formatBytes(f.size)} · haz clic para cambiarlo`;
  startBtn.disabled = false;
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

/* ---------- Etapas y barra de progreso ---------- */

type Phase = 'audio' | 'download' | 'prepare' | 'transcribe';

function phaseEl(phase: Phase) {
  return phasesEl.querySelector<HTMLElement>(`[data-phase="${phase}"]`)!;
}

function resetPhases() {
  for (const li of phasesEl.querySelectorAll<HTMLElement>('li')) {
    li.className = '';
    li.querySelector('.phase-note')!.textContent = '';
  }
}

/** Marca una etapa como activa y todas las anteriores como terminadas. */
function setPhase(phase: Phase, note = '') {
  let reached = false;
  for (const li of phasesEl.querySelectorAll<HTMLElement>('li')) {
    if (li.dataset.phase === phase) {
      reached = true;
      li.className = 'active';
      li.querySelector('.phase-note')!.textContent = note;
    } else if (!reached && li.className !== 'skipped') {
      li.className = 'done';
    }
  }
}

function setPhaseNote(phase: Phase, note: string) {
  phaseEl(phase).querySelector('.phase-note')!.textContent = note;
}

/**
 * En las etapas sin avance medible (leer el audio, preparar el modelo) se muestra
 * cuánto tiempo lleva, para que se note que no está pegado.
 */
let tickTimer = 0;
function startTicker(phase: Phase, prefix = '') {
  stopTicker();
  const t0 = performance.now();
  const tick = () => setPhaseNote(phase, `${prefix}lleva ${formatTime((performance.now() - t0) / 1000)}`);
  tick();
  tickTimer = window.setInterval(tick, 1000);
}
function stopTicker() {
  clearInterval(tickTimer);
}

/** Barra con avance conocido (0 a 1) o, con null, una barra animada sin porcentaje. */
function setBar(fraction: number | null) {
  barEl.classList.toggle('indeterminate', fraction == null);
  barFill.style.width = fraction == null ? '' : `${Math.max(0, Math.min(1, fraction)) * 100}%`;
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
  const model = selectedModel();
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
  resetPhases();
  window.scrollTo({ top: 0 });

  try {
    // 1. Leer el audio.
    setPhase('audio');
    setBar(null);
    startTicker('audio');
    workDetail.textContent =
      `El navegador está abriendo el archivo (${formatBytes(file.size)}). Con una clase de una hora ` +
      'puede tardar hasta un minuto, sobre todo en computadores con poca memoria.';
    const tDecode = performance.now();
    const audio = await decodeAudio(file);
    const decodeMs = performance.now() - tDecode;
    const duration = audio.length / 16000;
    stopTicker();
    setPhaseNote('audio', `${formatTime(duration)} de audio`);

    // 2 y 3. Descargar y preparar el modelo (solo si cambió).
    let loadMs = 0;
    if (!worker || loadedModel !== model) {
      worker?.terminate();
      worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
      const cached = await isCached(modelInfo.id);
      if (cached) {
        phaseEl('download').className = 'skipped';
        setPhase('prepare');
        phaseEl('download').querySelector('.phase-note')!.textContent = 'ya estaba descargado';
        enterPrepare();
      } else {
        setPhase('download', modelInfo.size);
        setBar(0);
        workDetail.textContent = 'Esto pasa solo la primera vez. Después el modelo queda guardado en el navegador.';
      }
      send({ type: 'load', model, device, fp16 });
      let preparing = cached;
      const ready = await until('ready', (msg) => {
        if (msg.type !== 'download' || preparing) return;
        setBar(msg.total ? msg.loaded / msg.total : 0);
        setPhaseNote('download', `${formatBytes(msg.loaded)} de ${formatBytes(msg.total)}`);
        if (msg.total > 0 && msg.loaded >= msg.total) {
          preparing = true;
          setPhase('prepare');
          enterPrepare();
        }
      });
      loadMs = ready.loadMs;
      loadedModel = model;
    } else {
      phaseEl('download').className = 'skipped';
      phaseEl('prepare').className = 'skipped';
    }

    // 4. Transcribir.
    stopTicker();
    setPhase('transcribe', `0:00 de ${formatTime(duration)}`);
    setBar(0);
    workDetail.textContent = 'El texto va apareciendo abajo a medida que avanza.';
    result.hidden = false;
    audioEl.src = URL.createObjectURL(file);
    let lastDone = 0;
    let totalWork = 0;
    // Momento y trabajo hecho cuando terminó el primer tramo con voz. El tiempo restante
    // se calcula desde ahí: el primer tramo incluye costos de arranque que no se repiten.
    let ref: { t: number; work: number } | null = null;
    const showProgress = (seconds: number, doneWork: number) => {
      setBar(seconds / duration);
      let eta = '';
      if (ref && doneWork - ref.work > 20 && totalWork > 0) {
        const rate = (doneWork - ref.work) / ((performance.now() - ref.t) / 1000);
        eta = ` · quedan unos ${formatMinutes((totalWork - doneWork) / rate)}`;
      } else if (totalWork - doneWork > 1) {
        eta = ' · calculando cuánto falta…';
      }
      setPhaseNote('transcribe', `${formatTime(seconds)} de ${formatTime(duration)}${eta}`);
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
        liveEl.textContent = '…' + msg.text.trim().slice(-140);
      }
    });

    working.hidden = true;
    newBtn.hidden = false;
    const words = segments.reduce((n, s) => n + s.words.length, 0);
    const speed = duration / (done.ms / 1000);
    statsEl.textContent =
      `${formatTime(duration)} de audio transcritos en ${formatTime(done.ms / 1000)} ` +
      `(${speed.toFixed(1).replace('.', ',')}× tiempo real) · ${words.toLocaleString('es')} palabras · ` +
      `modelo ${modelInfo.name.toLowerCase()} en ${device === 'webgpu' ? 'tarjeta gráfica' : 'procesador'}` +
      (loadMs ? ` · preparación ${formatTime(loadMs / 1000)}` : '');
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
    stopTicker();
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

function enterPrepare() {
  setBar(null);
  startTicker('prepare');
  workDetail.textContent =
    'El modelo se está cargando en la tarjeta gráfica. Puede tardar uno o dos minutos y el ' +
    'computador puede ponerse lento mientras tanto. Es normal.';
}

function explainError(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  if (/decode|EncodingError|Unable to decode/i.test(text)) {
    return 'El navegador no pudo leer ese archivo. Prueba convertirlo a MP3 o WAV.';
  }
  if (/memory|allocation|out of memory|OOM/i.test(text)) {
    return 'Se acabó la memoria. Prueba con un modelo más chico o cierra otras pestañas.';
  }
  if (/fetch|network|Failed to load/i.test(text)) {
    return 'No se pudo descargar el modelo. Revisa la conexión a internet.';
  }
  return text;
}

window.addEventListener('beforeunload', (e) => {
  if (running) e.preventDefault();
});

/* Empezar otra transcripción. */
newBtn.addEventListener('click', () => {
  if (!exported && !confirm('La transcripción actual se va a borrar. ¿Seguro? Puedes copiarla o descargarla antes.')) {
    return;
  }
  audioEl.pause();
  result.hidden = true;
  setup.hidden = false;
  file = null;
  fileInput.value = '';
  drop.classList.remove('has-file');
  drop.querySelector<HTMLElement>('.drop-empty')!.hidden = false;
  drop.querySelector<HTMLElement>('.drop-file')!.hidden = true;
  startBtn.disabled = true;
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
  w.title = doubt ? `El modelo no estaba seguro de esta palabra (${Math.round(p * 100)} %)` : '';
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
  if (running) {
    reviewText.textContent =
      n === 0 ? 'Transcribiendo…' : `Transcribiendo… Por ahora hay ${n === 1 ? '1 palabra' : `${n} palabras`} para revisar.`;
  } else if (n === 0) {
    reviewText.textContent =
      'El modelo estuvo seguro de todas las palabras. Igual puedes hacer clic en cualquier palabra para escuchar ese momento.';
  } else {
    reviewText.innerHTML =
      `<strong>${n === 1 ? '1 palabra' : `${n} palabras`} para revisar.</strong> ` +
      'Están subrayadas porque el modelo no estaba seguro de haberlas oído bien. ' +
      (pos >= 0 ? `Vas en la ${pos + 1} de ${n}.` : 'Usa «Siguiente» para escucharlas una por una.');
  }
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
  btn.textContent = 'Copiado';
  setTimeout(() => (btn.textContent = 'Copiar texto'), 1500);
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
