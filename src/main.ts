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
const barFill = $<HTMLElement>('bar-fill');
const errorBox = $<HTMLElement>('error');
const result = $<HTMLElement>('result');
const audioEl = $<HTMLAudioElement>('audio');
const transcriptEl = $<HTMLElement>('transcript');
const statsEl = $<HTMLElement>('stats');
const thresholdInput = $<HTMLInputElement>('threshold');
const thresholdValue = $<HTMLOutputElement>('threshold-value');
const doubtCount = $<HTMLElement>('doubt-count');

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

/* ---------- Transcripción ---------- */

let worker: Worker | null = null;
let loadedModel: ModelKey | null = null;
let segments: Segment[] = [];
let running = false;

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

function setBar(fraction: number) {
  barFill.style.width = `${Math.max(0, Math.min(1, fraction)) * 100}%`;
}

startBtn.addEventListener('click', () => void run());

async function run() {
  if (!file || running) return;
  running = true;
  const model = selectedModel();
  const modelInfo = MODELS.find((m) => m.key === model)!;

  setup.hidden = true;
  errorBox.hidden = true;
  result.hidden = true;
  working.hidden = false;
  segments = [];
  segViews.length = 0;
  currentPara = null;
  nowEl = null;
  focused = null;
  transcriptEl.innerHTML = '';

  try {
    // 1. Decodificar el audio.
    workTitle.textContent = 'Leyendo el audio…';
    workDetail.textContent = 'Un archivo de una hora puede tardar unos segundos.';
    setBar(0);
    const tDecode = performance.now();
    const audio = await decodeAudio(file);
    const decodeMs = performance.now() - tDecode;
    const duration = audio.length / 16000;

    // 2. Cargar el modelo (solo si cambió).
    let loadMs = 0;
    if (!worker || loadedModel !== model) {
      worker?.terminate();
      worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
      workTitle.textContent = `Cargando el modelo ${modelInfo.name.toLowerCase()}…`;
      workDetail.textContent = '';
      send({ type: 'load', model, device, fp16 });
      const ready = await until('ready', (msg) => {
        if (msg.type === 'download') {
          setBar(msg.total ? msg.loaded / msg.total : 0);
          workDetail.textContent = `Descargando ${formatBytes(msg.loaded)} de ${formatBytes(msg.total)}. Esto pasa solo la primera vez.`;
        } else if (msg.type === 'status') {
          workDetail.textContent = msg.text;
        }
      });
      loadMs = ready.loadMs;
      loadedModel = model;
    }

    // 3. Transcribir.
    workTitle.textContent = 'Transcribiendo…';
    workDetail.textContent = '';
    setBar(0);
    result.hidden = false;
    audioEl.src = URL.createObjectURL(file);
    const tStart = performance.now();
    send({ type: 'transcribe', audio }, [audio.buffer]);
    const done = await until('done', (msg) => {
      if (msg.type === 'progress') {
        appendSegments(msg.segments);
        setBar(msg.doneSeconds / msg.totalSeconds);
        const elapsed = (performance.now() - tStart) / 1000;
        const rate = msg.doneSeconds / Math.max(elapsed, 0.001);
        const left = (msg.totalSeconds - msg.doneSeconds) / Math.max(rate, 0.001);
        workDetail.textContent =
          `${formatTime(msg.doneSeconds)} de ${formatTime(msg.totalSeconds)} · ` +
          (msg.doneSeconds > 30 ? `quedan unos ${formatMinutes(left)}` : 'calculando el tiempo restante…');
      } else if (msg.type === 'status') {
        workDetail.textContent = msg.text;
      }
    });

    working.hidden = true;
    const words = segments.reduce((n, s) => n + s.words.length, 0);
    statsEl.textContent =
      `Audio de ${formatTime(duration)} · transcrito en ${formatTime(done.ms / 1000)} ` +
      `(${(duration / (done.ms / 1000)).toFixed(1).replace('.', ',')}× tiempo real) · ` +
      `${words.toLocaleString('es')} palabras · modelo ${modelInfo.name.toLowerCase()} en ` +
      `${device === 'webgpu' ? 'tarjeta gráfica' : 'procesador'}` +
      (loadMs ? ` · carga del modelo ${formatTime(loadMs / 1000)}` : '') +
      ` · lectura del audio ${formatTime(decodeMs / 1000)}`;
    console.info('Tiempos (ms)', { decodeMs, loadMs, transcribeMs: done.ms, duration });
  } catch (err) {
    console.error(err);
    working.hidden = true;
    errorBox.hidden = false;
    $('error-text').textContent = explainError(err);
    worker?.terminate();
    worker = null;
    loadedModel = null;
  } finally {
    running = false;
    setup.hidden = false;
  }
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

/* ---------- Texto ---------- */

interface SegView {
  seg: Segment;
  el: HTMLElement;
}
const segViews: SegView[] = [];
let currentPara: HTMLElement | null = null;
let paraStart = 0;

function appendSegments(newSegments: Segment[]) {
  const threshold = Number(thresholdInput.value) / 100;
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
      // Primer palabra del párrafo sin espacio inicial.
      if (i === 0 && text.childNodes.length === 0) t = t.trimStart();
      const lead = t.match(/^\s+/)?.[0] ?? '';
      if (lead) span.append(lead);
      const w = document.createElement('span');
      w.className = 'w';
      w.textContent = t.slice(lead.length);
      w.dataset.p = word.p.toFixed(3);
      if (word.p < threshold) {
        w.classList.add('doubt');
        w.title = `Confianza ${Math.round(word.p * 100)} %`;
      }
      span.append(w);
    });
    text.append(span);
    segViews.push({ seg, el: span });
  }
  updateDoubtCount();
}

function newParagraph(start: number): HTMLElement {
  const para = document.createElement('div');
  para.className = 'para';
  const ts = document.createElement('button');
  ts.className = 'ts';
  ts.textContent = formatTime(start);
  ts.dataset.start = String(start);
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

/* Umbral de palabras dudosas. */
thresholdInput.addEventListener('input', () => {
  const threshold = Number(thresholdInput.value) / 100;
  thresholdValue.textContent = `${thresholdInput.value} %`;
  for (const w of transcriptEl.querySelectorAll<HTMLElement>('.w')) {
    const p = Number(w.dataset.p);
    const doubt = p < threshold;
    w.classList.toggle('doubt', doubt);
    w.title = doubt ? `Confianza ${Math.round(p * 100)} %` : '';
  }
  updateDoubtCount();
});

function updateDoubtCount() {
  const n = transcriptEl.querySelectorAll('.w.doubt').length;
  doubtCount.textContent = n === 1 ? '1 palabra dudosa' : `${n.toLocaleString('es')} palabras dudosas`;
}

/* Ir a la siguiente palabra dudosa. */
let focused: HTMLElement | null = null;
$('next-doubt').addEventListener('click', () => {
  const doubts = [...transcriptEl.querySelectorAll<HTMLElement>('.w.doubt')];
  if (doubts.length === 0) return;
  const idx = focused ? doubts.indexOf(focused) : -1;
  const next = doubts[(idx + 1) % doubts.length];
  focused?.classList.remove('focus');
  next.classList.add('focus');
  focused = next;
  next.scrollIntoView({ block: 'center', behavior: 'smooth' });
  playFrom(Number(next.closest<HTMLElement>('[data-start]')!.dataset.start));
});

/* Copiar y descargar. */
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
