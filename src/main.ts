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
const errorBox = $<HTMLElement>('error');
const result = $<HTMLElement>('result');
const audioEl = $<HTMLAudioElement>('audio');
const transcriptEl = $<HTMLElement>('transcript');
const statsEl = $<HTMLElement>('stats');
const reviewCount = $<HTMLElement>('review-count');
const reviewBtn = $<HTMLButtonElement>('review');
const pop = $<HTMLElement>('pop');
const popInput = $<HTMLInputElement>('pop-input');
const popOk = $<HTMLButtonElement>('pop-ok');
const popHint = $<HTMLElement>('pop-hint');
const newBtn = $<HTMLButtonElement>('new');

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
    const el = document.createElement('div');
    el.className = 'model';
    el.tabIndex = 0;
    el.setAttribute('role', 'radio');
    el.dataset.key = m.key;
    el.innerHTML = `<span class="label">${m.name}</span><span class="meta">${m.size}</span>`;
    const choose = () => {
      selected = m.key;
      localStorage.setItem('modelo', m.key);
      updateModels();
    };
    el.addEventListener('click', choose);
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        choose();
      }
    });
    modelsBox.append(el);
    void refreshModelMeta(el, m.id, m.size);
  }
  updateModels();
}

/** Muestra el tamaño del modelo o, si ya está descargado, «Descargado · Borrar». */
async function refreshModelMeta(el: HTMLElement, id: string, size: string) {
  const meta = el.querySelector<HTMLElement>('.meta')!;
  if (!(await isCached(id))) {
    meta.textContent = size;
    return;
  }
  meta.textContent = 'Descargado';
  const del = document.createElement('button');
  del.className = 'del';
  del.textContent = 'Borrar';
  del.title = `Libera ${size}`;
  del.addEventListener('click', async (e) => {
    e.stopPropagation();
    if (!confirm(`¿Borrar este modelo? Libera ${size}. Se vuelve a descargar si lo usas otra vez.`)) return;
    await deleteModel(id);
    await refreshModelMeta(el, id, size);
  });
  meta.append(del);
}

function updateModels() {
  for (const el of modelsBox.querySelectorAll<HTMLElement>('.model')) {
    const on = el.dataset.key === selected;
    el.classList.toggle('on', on);
    el.setAttribute('aria-checked', String(on));
  }
}

/** Transformers.js guarda los archivos en la caché del navegador, con la URL de Hugging Face. */
function isModelUrl(url: string, id: string) {
  return url.includes(`/${id}/resolve/`);
}

async function isCached(id: string): Promise<boolean> {
  try {
    const cache = await caches.open('transformers-cache');
    const keys = await cache.keys();
    return keys.some((r) => isModelUrl(r.url, id) && r.url.includes('encoder_model'));
  } catch {
    return false;
  }
}

async function deleteModel(id: string) {
  const cache = await caches.open('transformers-cache');
  for (const r of await cache.keys()) if (isModelUrl(r.url, id)) await cache.delete(r);
  if (loadedModel && MODELS.find((m) => m.key === loadedModel)?.id === id) {
    worker?.terminate();
    worker = null;
    loadedModel = null;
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
  closeEditor();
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
      if (preparing) setStage('Preparando el modelo', 'Puede tardar un minuto', null);
      else setStage('Descargando el modelo', `0 MB de ${modelInfo.size}`, 0);
      send({ type: 'load', model, device, fp16 });
      const ready = await until('ready', (msg) => {
        if (msg.type !== 'download' || preparing) return;
        if (msg.total > 0 && msg.loaded >= msg.total) {
          preparing = true;
          setStage('Preparando el modelo', 'Puede tardar un minuto', null);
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
    setPending(0, '');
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
        setPending(msg.doneSeconds < duration ? msg.doneSeconds : null, '');
      } else if (msg.type === 'live') {
        showProgress(Math.max(lastDone, msg.seconds), msg.doneWork);
        setPending(lastDone, msg.text.trim());
      }
    });

    working.hidden = true;
    setPending(null, '');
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
    setPending(null, '');
    setup.hidden = false;
    errorBox.hidden = false;
    $('error-text').textContent = explainError(err);
    worker?.terminate();
    worker = null;
    loadedModel = null;
  } finally {
    running = false;
    updateReview();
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
  closeEditor();
  result.hidden = true;
  setup.hidden = false;
  clearFile();
  renderModels();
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
/** Bajo esta probabilidad, la palabra se marca para revisar. */
const THRESHOLD = 0.5;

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

/**
 * Párrafo gris al final con lo que el modelo está escribiendo en este momento.
 * Con `start` en null se quita.
 */
let pendingEl: HTMLElement | null = null;
function setPending(start: number | null, text: string) {
  if (start == null) {
    pendingEl?.remove();
    pendingEl = null;
    return;
  }
  if (!pendingEl) {
    pendingEl = document.createElement('div');
    pendingEl.className = 'pending';
    pendingEl.innerHTML = '<span class="ts"></span><p></p>';
  }
  pendingEl.querySelector('.ts')!.textContent = formatTime(start);
  const p = pendingEl.querySelector('p')!;
  if (text) {
    p.className = '';
    p.textContent = text;
  } else if (p.className !== 'skeleton') {
    // Mientras el modelo procesa el tramo y aún no escribe nada.
    p.className = 'skeleton';
    p.innerHTML = '<i></i><i></i><i></i>';
  }
  transcriptEl.append(pendingEl); // siempre al final
}

function markWord(w: HTMLElement) {
  const p = Number(w.dataset.p);
  w.classList.toggle('doubt', p < THRESHOLD && !w.dataset.checked);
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
  if (pendingEl) pendingEl.before(para);
  else transcriptEl.append(para);
  return para;
}

/* Clic en una palabra o en la hora: el audio salta a ese momento. */
transcriptEl.addEventListener('click', (e) => {
  const target = e.target as HTMLElement;
  const holder = target.closest<HTMLElement>('[data-start]');
  if (!holder) return;
  if (target.classList.contains('w')) openEditor(target, false);
  else playFrom(Number(holder.dataset.start));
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

/* ---------- Revisión y corrección ---------- */

let focused: HTMLElement | null = null;
let reviewing = false;

function doubts() {
  return [...transcriptEl.querySelectorAll<HTMLElement>('.w.doubt')];
}

function updateReview() {
  const n = doubts().length;
  reviewCount.innerHTML =
    n === 0
      ? running
        ? ''
        : 'Sin palabras dudosas'
      : `<span class="swatch">${n}</span> ${n === 1 ? 'palabra dudosa' : 'palabras dudosas'}`;
  reviewBtn.hidden = n === 0 || running;
}

/** La siguiente palabra dudosa después de `from`, dando la vuelta al final. */
function nextDoubt(from: HTMLElement | null): HTMLElement | null {
  const all = [...transcriptEl.querySelectorAll<HTMLElement>('.w')];
  const start = from ? all.indexOf(from) + 1 : 0;
  for (let i = 0; i < all.length; i++) {
    const w = all[(start + i) % all.length];
    if (w.classList.contains('doubt') && w !== from) return w;
  }
  return null;
}

/** Abre el recuadro bajo la palabra para escucharla y corregirla. */
function openEditor(w: HTMLElement, review: boolean) {
  focused?.classList.remove('focus');
  focused = w;
  reviewing = review;
  w.classList.add('focus');
  popInput.value = w.textContent ?? '';
  updatePopButton();
  const n = doubts().length;
  popHint.textContent = review
    ? `Corrígela si está mal. Enter para seguir · quedan ${n}`
    : 'Corrígela si está mal. Enter para guardar · Esc para cerrar';
  pop.hidden = false;
  placeEditor();
  w.scrollIntoView({ block: 'center', behavior: 'smooth' });
  setTimeout(placeEditor, 350);
  popInput.focus({ preventScroll: true });
  popInput.select();
  playWord(w);
}

function placeEditor() {
  if (!focused || pop.hidden) return;
  const r = focused.getBoundingClientRect();
  const width = pop.offsetWidth;
  const left = Math.min(Math.max(12, r.left + r.width / 2 - width / 2), window.innerWidth - width - 12);
  pop.style.left = `${left + window.scrollX}px`;
  pop.style.top = `${r.bottom + window.scrollY + 8}px`;
}
window.addEventListener('resize', placeEditor);

function closeEditor() {
  pop.hidden = true;
  focused?.classList.remove('focus');
  focused = null;
  reviewing = false;
}

function playWord(w: HTMLElement) {
  playFrom(Number(w.closest<HTMLElement>('[data-start]')!.dataset.start));
}

function updatePopButton() {
  const changed = focused && popInput.value.trim() !== (focused.textContent ?? '').trim();
  popOk.textContent = changed ? 'Guardar' : 'Está bien';
}

/** Guarda lo escrito (o confirma la palabra) y, si se está revisando, pasa a la siguiente. */
function confirmWord() {
  const w = focused;
  if (!w) return;
  const value = popInput.value.trim();
  if (value !== (w.textContent ?? '').trim()) {
    if (value === '') {
      // Borrar la palabra junto con el espacio que la antecede.
      const prev = w.previousSibling;
      if (prev?.nodeType === Node.TEXT_NODE) prev.textContent = prev.textContent!.replace(/\s+$/, '');
      w.remove();
    } else {
      w.textContent = value;
      w.classList.add('edited');
    }
  }
  w.dataset.checked = '1';
  w.classList.remove('doubt');
  const wasReviewing = reviewing;
  closeEditor();
  updateReview();
  if (wasReviewing) {
    const next = nextDoubt(w.isConnected ? w : null);
    if (next) openEditor(next, true);
    else audioEl.pause();
  }
}

popInput.addEventListener('input', updatePopButton);
popInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    confirmWord();
  } else if (e.key === 'Escape') {
    closeEditor();
  }
});
popOk.addEventListener('click', confirmWord);
$('pop-play').addEventListener('click', () => focused && playWord(focused));
reviewBtn.addEventListener('click', () => {
  const first = nextDoubt(null);
  if (first) openEditor(first, true);
});
document.addEventListener('pointerdown', (e) => {
  const t = e.target as HTMLElement;
  if (!pop.hidden && !pop.contains(t) && !t.classList.contains('w')) closeEditor();
});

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
  setTimeout(() => (btn.textContent = 'Copiar'), 1500);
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
