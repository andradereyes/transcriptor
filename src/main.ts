import '@fontsource-variable/bricolage-grotesque';
import '@fontsource-variable/figtree';
import './style.css';
import { SAMPLE_RATE, decodeAudio, readFile, splitAtPauses, toPcm, toWav, type Pcm } from './audio';
import { toDocx, toSrt } from './export';
import { canDecodeInPieces, decodeMp4InPieces, isMp4 } from './decode';
import { BUNDLE_EXT, encodeMp3, isBundle, makeBundle, readBundle } from './bundle';
import { deleteSaved, getAudio, listSaved, putAudio, putSaved, type Saved, type SavedSegment } from './history';
import { MODELS, type FromWorker, type ModelKey, type Segment, type ToWorker } from './types';
import { StageBackground } from './bg';
import { Waveform, computePeaks } from './wave';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const fileInput = $<HTMLInputElement>('file');
const dropBox = $<HTMLElement>('drop');
const fileNameEl = $<HTMLElement>('file-name');
const clockEl = $<HTMLElement>('clock');
const startBtn = $<HTMLButtonElement>('start');
const deviceNote = $<HTMLParagraphElement>('device-note');
const modelsBox = $<HTMLDivElement>('models');
const workTitle = $<HTMLElement>('work-title');
const workDetail = $<HTMLElement>('work-detail');
const workPercent = $<HTMLElement>('work-percent');
const errorBox = $<HTMLElement>('error');
const audioEl = $<HTMLAudioElement>('audio');
const playBtn = $<HTMLButtonElement>('play');
const speedBtn = $<HTMLButtonElement>('speed');
const transcriptEl = $<HTMLElement>('transcript');
const statsEl = $<HTMLElement>('stats');
const reviewCount = $<HTMLElement>('review-count');
const reviewBtn = $<HTMLButtonElement>('review');
const newBtn = $<HTMLButtonElement>('new');
const pop = $<HTMLElement>('pop');
const popInput = $<HTMLInputElement>('pop-input');
const popOk = $<HTMLButtonElement>('pop-ok');
const popHint = $<HTMLElement>('pop-hint');
const popAllWrap = $<HTMLElement>('pop-all-wrap');
const popAll = $<HTMLInputElement>('pop-all');
const popAllText = $<HTMLElement>('pop-all-text');

const wave = new Waveform($<HTMLCanvasElement>('wave'));
const stageBg = new StageBackground($<HTMLCanvasElement>('stage-bg'));

/**
 * Cambia la página con una transición suave cuando el navegador lo permite (el panel
 * se desliza a su nueva posición). Sin soporte, o con «reducir movimiento», cambia directo.
 */
function transition(change: () => void) {
  type VT = { ready: Promise<void>; finished: Promise<void>; updateCallbackDone: Promise<void> };
  const doc = document as Document & { startViewTransition?: (cb: () => void) => VT };
  if (doc.startViewTransition && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    const vt = doc.startViewTransition(change);
    // Si empieza otra transición antes de terminar, esta se salta: no es un error.
    const ignore = () => {};
    vt.ready.catch(ignore);
    vt.finished.catch(ignore);
    vt.updateCallbackDone.catch(ignore);
  } else change();
}

/* ---------- Estado de la página ---------- */

type State = 'empty' | 'opening' | 'ready' | 'preparing' | 'working' | 'done';

/** Título de la pestaña: «Transcriptor – 23%», «Transcriptor – Lista»… (null: solo el nombre). */
function setTabTitle(suffix: string | null) {
  const title = suffix ? `Transcriptor – ${suffix}` : 'Transcriptor';
  if (document.title !== title) document.title = title;
}

function setState(state: State) {
  if (state === 'empty' || state === 'ready') setTabTitle(null);
  else if (state === 'preparing') setTabTitle('Preparando');
  // Sin transición de vista aquí: bloquearía los clics durante medio segundo. Los cambios
  // de etapa ya entran con fundidos de CSS; la transición se usa solo cuando el panel sube.
  document.body.dataset.state = state;
  wave.mode = state === 'ready' ? 'select' : state === 'working' || state === 'done' ? 'play' : 'none';
  wave.redraw();
  // El fondo se ve siempre, pero solo se mueve al inicio y con el audio listo: mientras
  // se abre el audio, se prepara el modelo o se transcribe, queda quieto para no quitarle
  // procesador. En equipos sin tarjeta gráfica no se mueve nunca.
  stageBg.set(true, device === 'webgpu' && (state === 'empty' || state === 'ready'));
}

function state(): State {
  return document.body.dataset.state as State;
}

/** Título, detalle y porcentaje del panel mientras trabaja. */
function setStage(title: string, detail: string, percent: number | null) {
  workTitle.textContent = title;
  workDetail.textContent = detail;
  workPercent.textContent = percent == null ? '' : `${Math.floor(percent * 100)}%`;
}

let file: File | null = null;
/** Copia del audio en WAV para reproducirlo con la posición exacta (ver toWav). */
let wavUrl = '';
/** Audio decodificado del archivo elegido. Se entrega al worker al transcribir. */
let audioData: Pcm | null = null;
let duration = 0;
let device: 'webgpu' | 'wasm' = 'wasm';
let fp16 = false;
let recommended: ModelKey = 'turbo';
/** iPhone o iPad. */
let ios = false;
let selected: ModelKey = 'turbo';
/** Tramos que se procesan a la vez. Está en prueba: solo con ?lote=N en la dirección. */
let batch = 1;

/* ---------- Qué puede usar este dispositivo ---------- */

/**
 * Elige el modelo recomendado. Es una estimación: el navegador no dice cuánta memoria
 * tiene la tarjeta gráfica, pero sí si hay aceleración y de qué marca es.
 * Las gráficas Intel suelen ser integradas y comparten la memoria del computador.
 */
async function detectDevice() {
  let vendor = '';
  try {
    const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' });
    if (adapter) {
      device = 'webgpu';
      fp16 = adapter.features.has('shader-f16');
      vendor = (adapter.info?.vendor ?? '').toLowerCase();
      gpuVendor = vendor;
    }
  } catch {
    /* sin WebGPU */
  }
  const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 8;
  // iPhone y iPad (el iPad se presenta como Mac, pero tiene pantalla táctil): Safari
  // le da poca memoria a cada pestaña, así que el modelo grande puede cerrarla.
  ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  // En iPhone/iPad sin aceleración todo corre en el procesador, con aún menos memoria: el más liviano.
  if (ios) recommended = device === 'webgpu' ? 'small' : 'base';
  else if (device === 'webgpu' && fp16 && vendor !== 'intel' && memory >= 8) recommended = 'turbo';
  else if (device === 'webgpu' || memory >= 8) recommended = 'small';
  else recommended = 'base';

  const forced = Number(new URLSearchParams(location.search).get('lote'));
  if (forced >= 1 && forced <= 8) batch = Math.floor(forced);

  deviceNote.hidden = device === 'webgpu';
  setState(state()); // el fondo se mueve o no según el dispositivo
}

/* ---------- Modelos ---------- */

function renderModels() {
  const saved = localStorage.getItem('modelo') as ModelKey | null;
  selected = MODELS.some((m) => m.key === saved) ? saved! : recommended;

  modelsBox.innerHTML = '';
  for (const m of MODELS) {
    const el = document.createElement('div');
    el.className = 'model';
    el.tabIndex = 0;
    el.setAttribute('role', 'radio');
    el.dataset.key = m.key;
    el.innerHTML =
      `<span class="label">${m.name}<span class="eta"></span></span>` +
      (m.key === recommended ? '<span class="tag">Recomendado</span>' : '') +
      `<span class="meta">${m.hint}</span>`;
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
    void refreshModelMeta(el, m.id, m.hint);
  }
  updateModels();
  updateEstimates();
}

/* ---------- Cuánto va a demorar cada modelo ----------
 * Velocidad en segundos de audio por segundo de proceso. Al principio es una estimación
 * según el equipo; después de cada transcripción se guarda la velocidad real de ese
 * modelo en este equipo, y con eso se ajustan también las de los otros modelos. */

let gpuVendor = '';

/** Hilos del procesador para el modelo en CPU. En iPhone y iPad, dos, por la memoria. */
function threadCount(): number {
  if (localStorage.getItem('hilos') === '1') return 1;
  if (ios) return 2;
  return Math.min(4, Math.max(1, Math.ceil((navigator.hardwareConcurrency || 2) / 2)));
}

/** Velocidades de partida, aproximadas (×tiempo real). */
function defaultSpeed(model: ModelKey): number {
  if (device === 'webgpu') {
    const intel = gpuVendor === 'intel' || ios;
    return { turbo: intel ? 1 : 3, small: intel ? 2.5 : 5, base: intel ? 5 : 10 }[model];
  }
  const threads = crossOriginIsolated ? threadCount() : 1;
  return { turbo: 0.12, small: 0.4, base: 1.2 }[model] * Math.pow(threads / 2, 0.7);
}

function speedKey() {
  return `velocidad-voz:${device}:${device === 'wasm' ? threadCount() : gpuVendor || 'gpu'}`;
}

function measuredSpeeds(): Partial<Record<ModelKey, number>> {
  try {
    return JSON.parse(localStorage.getItem(speedKey()) ?? '{}');
  } catch {
    return {};
  }
}

/** Velocidad esperada: la medida si existe; si no, la de partida ajustada por lo medido. */
function expectedSpeed(model: ModelKey): number {
  const measured = measuredSpeeds();
  if (measured[model]) return measured[model]!;
  const ratios = (Object.keys(measured) as ModelKey[]).map((k) => measured[k]! / defaultSpeed(k));
  const factor = ratios.length ? ratios.reduce((a, b) => a + b, 0) / ratios.length : 1;
  return defaultSpeed(model) * factor;
}

/** Guarda la velocidad real de una transcripción (si fue suficientemente larga). */
function recordSpeed(model: ModelKey, audioSeconds: number, ms: number) {
  if (audioSeconds < 45 || ms < 1000) return;
  const speed = audioSeconds / (ms / 1000);
  const measured = measuredSpeeds();
  const old = measured[model];
  measured[model] = old ? old * 0.5 + speed * 0.5 : speed;
  localStorage.setItem(speedKey(), JSON.stringify(measured));
}

/**
 * Partes del audio con voz (segundos). Los silencios se saltan casi sin costo, así que
 * la estimación y la velocidad medida cuentan solo esto. Null: no se sabe (todo cuenta).
 */
let voicedRanges: { from: number; to: number }[] | null = null;

function computeVoiced(pcm: Pcm) {
  try {
    voicedRanges = splitAtPauses(pcm)
      .chunks.filter((c) => !c.silent && c.end - c.start >= SAMPLE_RATE / 2)
      .map((c) => ({ from: c.start / SAMPLE_RATE, to: c.end / SAMPLE_RATE }));
  } catch {
    voicedRanges = null;
  }
}

/** Segundos con voz entre `a` y `b`. */
function voicedBetween(a: number, b: number): number {
  if (!voicedRanges) return Math.max(0, b - a);
  return voicedRanges.reduce((n, r) => n + Math.max(0, Math.min(b, r.to) - Math.max(a, r.from)), 0);
}

/** Cuánto audio con voz se va a transcribir con lo elegido ahora. */
function audioToTranscribe(): number {
  if (!duration) return 0;
  const parts = appendMode ? missingParts(selection) : [selection ?? { start: 0, end: duration }];
  return parts.reduce((n, r) => n + voicedBetween(r.start, r.end), 0);
}

function formatEstimate(s: number): string {
  if (s < 60) return 'menos de 1 min';
  const min = Math.round(s / 60);
  if (min < 60) return `≈ ${min} min`;
  const h = Math.floor(min / 60);
  const m = Math.round((min % 60) / 5) * 5;
  return m === 60 ? `≈ ${h + 1} h` : `≈ ${h} h${m ? ` ${m} min` : ''}`;
}

/** Pone en cada modelo cuánto demoraría transcribir lo elegido. */
function updateEstimates() {
  const seconds = audioToTranscribe();
  for (const el of modelsBox.querySelectorAll<HTMLElement>('.model')) {
    const eta = el.querySelector<HTMLElement>('.eta');
    if (!eta) continue;
    const key = el.dataset.key as ModelKey;
    eta.textContent = seconds > 0 ? formatEstimate(seconds / expectedSpeed(key)) : '';
    eta.title = 'Tiempo aproximado de transcripción en este equipo, sin contar la descarga del modelo';
  }
}

/** Muestra el tamaño del modelo o, si ya está descargado, «Descargado · Borrar». */
async function refreshModelMeta(el: HTMLElement, id: string, hint: string) {
  const meta = el.querySelector<HTMLElement>('.meta')!;
  if (!(await isCached(id))) {
    // El tamaño ayuda a decidir con datos móviles o poco espacio.
    const size = MODELS.find((m) => m.id === id)?.size;
    meta.textContent = size ? `${hint} · Descarga ${size}` : hint;
    meta.classList.remove('cached');
    return;
  }
  meta.textContent = 'Descargado';
  meta.classList.add('cached');
  const del = document.createElement('button');
  del.className = 'del';
  del.textContent = 'Borrar';
  del.title = 'Borrar el modelo descargado';
  del.addEventListener('click', async (e) => {
    e.stopPropagation();
    if (!confirm('¿Borrar este modelo? Se vuelve a descargar si lo usas otra vez.')) return;
    await deleteModel(id);
    await refreshModelMeta(el, id, hint);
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

/** Lee y decodifica un archivo, y lo deja en 16 bits (la mitad de memoria). Sin mostrar avance. */
async function openPcm(f: File): Promise<Pcm> {
  return toPcm(await decodeAudio(await readFile(f, () => {})));
}

/* ---------- Avance de los pasos que no informan cuánto llevan ----------
 * Decodificar el audio o cargar el modelo no dan avance. Se estima con lo que demoró
 * ese mismo paso antes en este equipo (se guarda y se ajusta cada vez) y se muestra un
 * porcentaje que avanza parejo, más los segundos que lleva. Si se pasa de lo esperado,
 * sigue subiendo cada vez más lento sin llegar al 100 %. */

let estimateTimer = 0;

function learnedMs(key: string, fallback: number): number {
  const v = Number(localStorage.getItem(`tiempo:${key}`));
  return v > 0 ? v : fallback;
}

/** Muestra un avance estimado. Devuelve la función que lo termina (y guarda lo que demoró). */
function estimateStep(title: string, detail: string, key: string, fallbackMs: number, amount = 1) {
  clearInterval(estimateTimer);
  const t0 = performance.now();
  const expected = Math.max(500, learnedMs(key, fallbackMs) * amount);
  const tick = () => {
    const ms = performance.now() - t0;
    const r = ms / expected;
    const pct = r < 1 ? 0.9 * r : 0.9 + 0.09 * (1 - Math.exp(-(r - 1)));
    setStage(title, `${detail} · ${Math.max(1, Math.round(ms / 1000))} s`, pct);
  };
  tick();
  estimateTimer = window.setInterval(tick, 250);
  let done = false;
  return (ok = true) => {
    if (done) return;
    done = true;
    clearInterval(estimateTimer);
    if (!ok || amount <= 0) return;
    const per = (performance.now() - t0) / amount;
    const old = Number(localStorage.getItem(`tiempo:${key}`));
    localStorage.setItem(`tiempo:${key}`, String(Math.round(old > 0 ? old * 0.5 + per * 0.5 : per)));
  };
}

/** Duración del audio sin decodificarlo (el navegador la lee del encabezado). */
function quickDuration(f: File): Promise<number | null> {
  return new Promise((resolve) => {
    const el = document.createElement('audio');
    const url = URL.createObjectURL(f);
    const finish = (v: number | null) => {
      clearTimeout(timer);
      el.removeAttribute('src');
      URL.revokeObjectURL(url);
      resolve(v);
    };
    const timer = setTimeout(() => finish(null), 4000);
    el.preload = 'metadata';
    el.onloadedmetadata = () => finish(Number.isFinite(el.duration) && el.duration > 0 ? el.duration : null);
    el.onerror = () => finish(null);
    el.src = url;
  });
}

/**
 * Abre un archivo mostrando el avance y lo deja en 16 bits. Los MP4 (m4a, mp4, mov) se
 * decodifican por pedazos, con avance real y poca memoria (ver decode.ts); si eso no
 * resulta, o con otros formatos, se usa decodeAudioData con avance estimado.
 */
async function openWithProgress(f: File, title = 'Abriendo el audio', stillWanted = () => true): Promise<Pcm> {
  if (canDecodeInPieces() && (await isMp4(f).catch(() => false))) {
    try {
      setStage(title, 'Decodificando el sonido', 0);
      return await decodeMp4InPieces(f, (p) => {
        if (stillWanted()) setStage(title, 'Decodificando el sonido', p);
      });
    } catch (err) {
      console.warn('No se pudo decodificar por pedazos; se usa el método de siempre.', err);
    }
  }
  return toPcm(await openWhole(f, title, stillWanted));
}

/** Lee y decodifica el archivo entero: la lectura con avance real; la decodificación, estimada. */
async function openWhole(f: File, title: string, stillWanted: () => boolean): Promise<Float32Array> {
  const durationP = quickDuration(f);
  setStage(title, 'Leyendo el archivo', 0);
  const buffer = await readFile(f, (p) => {
    if (stillWanted()) setStage(title, 'Leyendo el archivo', p);
  });
  const seconds = await durationP;
  // Por minuto de audio (o por MB si no se supo la duración). Celulares e iPad, más lentos.
  const slow = ios || /Android/i.test(navigator.userAgent);
  const stop = seconds
    ? estimateStep(title, 'Decodificando el sonido', `decodificar:${slow ? 'movil' : 'pc'}`, slow ? 900 : 250, seconds / 60)
    : estimateStep(title, 'Decodificando el sonido', `decodificar-mb:${slow ? 'movil' : 'pc'}`, slow ? 400 : 120, f.size / 1024 ** 2);
  try {
    const audio = await decodeAudio(buffer);
    stop();
    return audio;
  } catch (err) {
    stop(false);
    throw err;
  }
}

async function openPcmWithProgress(f: File, title?: string): Promise<Pcm> {
  return openWithProgress(f, title);
}

/**
 * Dirección para reproducir el audio. En computadores, una copia en WAV (para que el
 * salto a un minuto sea exacto, ver toWav). En iPhone y iPad, el archivo original: la
 * copia ocuparía memoria que ahí hace falta para transcribir, y Safari salta bien.
 */
function playbackUrl(f: File, pcm: Pcm): string {
  return URL.createObjectURL(ios ? f : toWav(pcm));
}

/** Abre el archivo: lo lee, lo decodifica y dibuja su forma de onda. */
async function setFile(f: File | undefined) {
  if (!f || running) return;
  // Un archivo «para seguir en otro equipo»: se abre como transcripción, no como audio.
  if (isBundle(f)) {
    fileInput.value = '';
    void importBundle(f);
    return;
  }
  ensureBackState();
  file = f;
  appendMode = false;
  document.body.classList.remove('no-audio');
  audioData = null;
  errorBox.hidden = true;
  fileNameEl.textContent = f.name;
  clockEl.textContent = '';
  wave.set(null, 0);
  setState('opening');
  try {
    const audio = await openWithProgress(f, 'Abriendo el audio', () => file === f);
    if (file !== f) return;
    audioData = audio;
    computeVoiced(audioData);
    duration = audio.length / 16000;
    if (wavUrl) URL.revokeObjectURL(wavUrl);
    wavUrl = playbackUrl(f, audioData);
    clockEl.textContent = formatTime(duration);
    wave.set(computePeaks(audio), duration);
    audioEl.src = wavUrl;
    selection = null;
    rangeMode = 'all';
    renderRange();
    setState('ready');
    startBtn.disabled = false;
  } catch (err) {
    if (file !== f) return;
    console.error(err);
    clearFile();
    showError(err, f);
  }
}

function clearFile() {
  file = null;
  voicedRanges = null;
  currentId = null;
  document.body.classList.remove('no-audio');
  void renderRecent();
  audioData = null;
  fileInput.value = '';
  fileNameEl.textContent = '';
  clockEl.textContent = '';
  wave.set(null, 0);
  setState('empty');
}

fileInput.addEventListener('change', () => void setFile(fileInput.files?.[0]));
for (const ev of ['dragenter', 'dragover'] as const) {
  document.addEventListener(ev, (e) => {
    e.preventDefault();
    if (!running) dropBox.classList.add('over');
  });
}
document.addEventListener('dragleave', (e) => {
  if (!e.relatedTarget) dropBox.classList.remove('over');
});
document.addEventListener('drop', (e) => {
  e.preventDefault();
  dropBox.classList.remove('over');
  void setFile(e.dataTransfer?.files[0]);
});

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
  stallMs = 0,
): Promise<Extract<FromWorker, { type: T }>> {
  return new Promise<Extract<FromWorker, { type: T }>>((resolve, reject) => {
    let last = performance.now();
    // Si el worker deja de dar señales por mucho rato (sin estar en pausa), se da por
    // caído: la tarjeta gráfica o el motor pueden quedar trabados sin avisar.
    const watchdog = stallMs
      ? window.setInterval(() => {
          if (paused) last = performance.now();
          else if (performance.now() - last > stallMs) reject(new Error(WORKER_GONE));
        }, 5000)
      : 0;
    worker!.onmessage = (e: MessageEvent<FromWorker>) => {
      last = performance.now();
      const msg = e.data;
      if (msg.type === type) resolve(msg as Extract<FromWorker, { type: T }>);
      else if (msg.type === 'error') reject(new Error(msg.message));
      else onOther(msg);
    };
    // Safari a veces cierra el proceso por falta de memoria sin dar mensaje.
    worker!.onerror = (e) => reject(new Error(e.message || WORKER_GONE));
    worker!.onmessageerror = () => reject(new Error(WORKER_GONE));
    finalizers.push(() => clearInterval(watchdog));
  }).finally(() => {
    for (const f of finalizers.splice(0)) f();
  });
}
const WORKER_GONE = 'El proceso de transcripción se cerró o dejó de responder.';
const OFFLINE = 'Sin conexión y sin el modelo descargado.';
const finalizers: (() => void)[] = [];

/**
 * Errores de los que se puede salir reiniciando el modelo: falta de memoria, el proceso
 * cerrado por el sistema o trabado, o la tarjeta gráfica reiniciada («device lost»).
 */
function isRecoverable(err: unknown): boolean {
  const text = err instanceof Error ? `${err.name} ${err.message}` : String(err);
  return /memory|allocation|OOM|bad_alloc|device (was )?lost|GPUDevice|dejó de responder|se cerró/i.test(text);
}

/* Pantalla encendida mientras transcribe: si el celular o el iPad se bloquea, el
   navegador congela la pestaña y la transcripción se detiene o se pierde. */
let wakeLock: { release(): Promise<void> } | null = null;
async function keepAwake(on: boolean) {
  try {
    if (on && !wakeLock && document.visibilityState === 'visible') {
      wakeLock = (await (navigator as any).wakeLock?.request('screen')) ?? null;
      (wakeLock as any)?.addEventListener?.('release', () => (wakeLock = null));
    } else if (!on && wakeLock) {
      const lock = wakeLock;
      wakeLock = null;
      await lock.release();
    }
  } catch {
    /* sin permiso o sin soporte: no pasa nada */
  }
}
document.addEventListener('visibilitychange', () => {
  // El bloqueo se suelta solo al cambiar de pestaña; se vuelve a pedir al regresar.
  if (document.visibilityState === 'visible' && running) void keepAwake(true);
});

startBtn.addEventListener('click', () => void run());

/** Tramo elegido arrastrando sobre la onda antes de transcribir (null: todo el audio). */
let selection: { start: number; end: number } | null = null;
/** Tramo que se está transcribiendo y hasta dónde llegó, para poder seguir después de detener. */
let job = { start: 0, end: 0 };
let stoppedAt: number | null = null;
let modelName = '';
/** Al elegir «Transcribir otra parte»: el próximo tramo se suma al texto que ya hay. */
let appendMode = false;
/** Partes del audio ya transcritas, para mostrarlas en la onda y saber qué falta. */
let covered: { from: number; to: number }[] = [];

function addCovered(from: number, to: number) {
  if (to - from < 0.5) return;
  const all = [...covered, { from, to }].sort((a, b) => a.from - b.from);
  covered = [];
  for (const r of all) {
    const last = covered.at(-1);
    if (last && r.from <= last.to + 0.5) last.to = Math.max(last.to, r.to);
    else covered.push({ ...r });
  }
}

/** El tramo más largo que falta transcribir, o null si está todo. */
function largestGap(): { start: number; end: number } | null {
  let best: { start: number; end: number } | null = null;
  let at = 0;
  for (const r of [...covered, { from: duration, to: duration }]) {
    if (r.from - at > 1 && (!best || r.from - at > best.end - best.start)) best = { start: at, end: r.from };
    at = Math.max(at, r.to);
  }
  return best;
}

async function run() {
  if (!file || !audioData || running) return;
  // Sin internet y sin el modelo descargado no hay cómo empezar: se avisa antes.
  const info = MODELS.find((m) => m.key === selected)!;
  if (!navigator.onLine && !(await isCached(info.id))) {
    showError(new Error(OFFLINE));
    return;
  }
  // Dos transcripciones a la vez casi seguro se quedan sin memoria.
  const live = otherTab();
  if (
    live &&
    live.tab !== TAB_ID &&
    !confirm('Hay una transcripción en curso en otra pestaña. Hacer dos a la vez puede quedarse sin memoria. ¿Empezar igual?')
  ) {
    return;
  }
  if (!file || !audioData || running) return;
  running = true;
  startHeartbeat();
  exported = false;
  const audio = audioData;
  audioData = null; // el buffer se entrega al worker y deja de servir aquí

  errorBox.hidden = true;
  closeEditor();
  // Con «Transcribir otra parte» se conserva el texto y se transcribe solo lo que falta
  // dentro del tramo elegido; lo ya transcrito se salta.
  const parts = appendMode ? missingParts(selection) : [selection ?? { start: 0, end: duration }];
  job = parts[0] ?? { start: 0, end: 0 };
  doneUpTo = job.start;
  restartsTotal = 0;
  if (!appendMode) {
    resetText();
    currentId = crypto.randomUUID();
    // El archivo original queda guardado para poder escucharlo al abrirla desde el historial.
    void saveAudioIfRoom(currentId, file);
  }
  currentName = file.name;
  currentSize = file.size;
  appendMode = false;
  wave.setSelection(null);
  audioEl.src = wavUrl;

  try {
    await prepareModel(selected);
    let first: Pcm | null = audio;
    for (let i = 0; i < parts.length; i++) {
      job = parts[i];
      // El audio se entrega al worker la primera vez; después lo conserva.
      await transcribeRecovering(job.start, job.end, first, i === parts.length - 1);
      first = null;
      if (stoppedAt != null) break;
    }
    releaseModel();
  } catch (err) {
    fail(err);
  } finally {
    running = false;
    void keepAwake(false);
    stopHeartbeat();
    void saveNow(); // ya no está «en curso»: queda como lista o detenida
    updateReview();
  }
}

/**
 * Al terminar o detener se cierra el modelo, para devolver la memoria (en un computador
 * puede pasar de 1 GB). Seguir o transcribir otro audio lo vuelve a cargar desde la caché.
 */
function releaseModel() {
  worker?.terminate();
  worker = null;
  loadedModel = null;
}

/** Sigue transcribiendo desde donde se detuvo: vuelve a abrir el audio y a cargar el modelo. */
async function continueFrom() {
  if (running || stoppedAt == null || !file) return;
  running = true;
  startHeartbeat();
  doneUpTo = stoppedAt;
  try {
    let audio: Pcm | null = null;
    if (!worker) {
      resumeRow.hidden = true;
      setState('preparing');
      audio = await openPcmWithProgress(file);
      await prepareModel(selected);
    }
    await transcribeRecovering(stoppedAt, job.end, audio);
    releaseModel();
  } catch (err) {
    fail(err);
  } finally {
    running = false;
    void keepAwake(false);
    stopHeartbeat();
    void saveNow(); // ya no está «en curso»: queda como lista o detenida
    updateReview();
  }
}

/**
 * Prepara el modelo (solo si cambió). Tres pasos: leer o descargar los archivos,
 * cargarlos en la tarjeta gráfica y una primera prueba corta.
 */
async function prepareModel(model: ModelKey) {
  const modelInfo = MODELS.find((m) => m.key === model)!;
  modelName = modelInfo.name.toLowerCase();
  $('model-tag').innerHTML = `<span class="tag-prefix">Modelo </span>${modelInfo.name}`;
  if (worker && loadedModel === model) return;
  setState('preparing');
  worker?.terminate();
  worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
  const cached = await isCached(modelInfo.id);
  const where = device === 'webgpu' ? 'en la tarjeta gráfica' : 'en memoria';
  // Si el modelo ya está guardado son dos pasos (cargarlo y probarlo); si no, primero se descarga.
  const total = cached ? 2 : 3;
  const n = (k: number) => `${k - (3 - total)} de ${total}`;
  const gpu = device === 'webgpu';
  const loadMs = { turbo: gpu ? 15000 : 25000, small: gpu ? 6000 : 8000, base: gpu ? 3000 : 3000 }[model];
  const testMs = { turbo: gpu ? 8000 : 15000, small: gpu ? 4000 : 5000, base: 2000 }[model];
  let stopStep: (ok?: boolean) => void = () => {};
  const startLoading = () => {
    stopStep = estimateStep('Preparando el modelo', `${n(2)} · Cargándolo ${where}`, `cargar:${model}:${device}`, loadMs);
  };
  if (cached) startLoading();
  else setStage('Preparando el modelo', `${n(1)} · Descargando el modelo`, 0);
  // Hilos del procesador para el modelo en CPU. En iPhone y iPad, dos, por la memoria.
  // Si con varios hilos no carga, se recuerda y se usa uno solo.
  const threads = threadCount();
  usedThreads = device === 'wasm' && crossOriginIsolated ? threads : 1;
  send({ type: 'load', model, device, fp16, ios, threads });
  let filesDone = cached;
  const ready = until('ready', (msg) => {
    if (msg.type === 'download' && !filesDone) {
      if (msg.total > 0 && msg.loaded >= msg.total) {
        filesDone = true;
        startLoading();
      } else {
        setStage(
          'Preparando el modelo',
          `${n(1)} · Descargando el modelo · ${formatBytes(msg.loaded)} de ${formatBytes(msg.total)}`,
          msg.total ? msg.loaded / msg.total : 0,
        );
      }
    } else if (msg.type === 'status' && msg.text === 'warmup') {
      stopStep();
      stopStep = estimateStep('Preparando el modelo', `${n(3)} · Primera prueba`, `probar:${model}:${device}`, testMs);
    }
  });
  try {
    await ready;
    stopStep();
  } catch (err) {
    stopStep(false);
    const text = err instanceof Error ? err.message : String(err);
    if (device !== 'wasm' || threads === 1 || /fetch|network|Failed to load/i.test(text)) throw err;
    console.warn('No cargó con varios hilos; se intenta con uno.', err);
    localStorage.setItem('hilos', '1');
    worker?.terminate();
    worker = null;
    return prepareModel(model);
  }
  loadedModel = model;
}

/** Para la línea final de datos: hilos usados y reinicios por memoria o caídas. */
let usedThreads = 1;
let restartsTotal = 0;

/** Hasta dónde llegó lo transcrito en el intento actual (segundos). */
let doneUpTo = 0;

/**
 * Transcribe y, si se acaba la memoria a mitad de camino (pasa en iPad y iPhone con audios
 * largos), reinicia el modelo para liberarla y sigue desde donde quedó, sin perder el texto.
 * Solo reintenta si el intento anterior avanzó algo.
 */
async function transcribeRecovering(from: number, to: number, audio: Pcm | null, last = true) {
  let stuck = 0;
  for (let restarts = 0; ; restarts++) {
    doneUpTo = from;
    try {
      await transcribeRange(from, to, audio, last);
      return;
    } catch (err) {
      const f = file;
      // Se reintenta mientras cada intento avance algo (y hasta dos veces sin avance).
      if (doneUpTo >= from + 1) stuck = 0;
      else stuck++;
      if (!isRecoverable(err) || stuck > 2 || restarts >= 20 || !f) throw err;
      console.warn('Sin memoria: se reinicia el modelo y sigue desde', doneUpTo, err);
      restartsTotal++;
      from = doneUpTo;
      worker?.terminate();
      worker = null;
      loadedModel = null;
      audio = null;
      setState('preparing');
      setStage('Liberando memoria', `Se reinicia el modelo y sigue desde ${formatTime(from)}`, null);
      // Un momento para que el sistema recupere la memoria del proceso cerrado.
      await new Promise((r) => setTimeout(r, 500));
      audio = await openPcmWithProgress(f, 'Liberando memoria');
      await prepareModel(selected);
    }
  }
}

/** Transcribe de `from` a `to` (segundos). La onda se pinta a medida que avanza. */
async function transcribeRange(from: number, to: number, audio: Pcm | null, last = true) {
  setState('working');
  stoppedAt = null;
  resumeRow.hidden = true;
  pauseBtn.textContent = 'Pausar';
  pauseBtn.disabled = false;
  stopBtn.disabled = false;
  const span = Math.max(0.001, to - job.start);
  pausedTotal = 0;
  paused = false;

  // El modelo avanza por tramos de hasta 30 s, pero el avance se muestra continuo: entre
  // un dato real y el siguiente se estima al ritmo promedio, sin pasar del final del
  // tramo en curso ni retroceder nunca.
  let lastDone = from; // fin del último tramo terminado
  let totalWork = 0;
  let upTo = from; // fin del tramo en curso
  let shown = from; // posición mostrada
  let anchor = { sec: from, t: clock() }; // último dato real
  // Ritmos promedio desde que termina el primer tramo con voz (ese incluye costos de
  // arranque). `work` cuenta solo el audio con voz: los silencios se saltan casi gratis.
  let ref: { t: number; work: number; sec: number } | null = null;
  let secRate = 0; // segundos de audio por milisegundo
  let finishAt: number | null = null; // cuándo debería terminar (suavizado)
  let etaText = ' · calculando cuánto falta';
  let etaShownAt = 0;
  const t0 = clock();
  let startWork = -1; // trabajo hecho al empezar (al seguir desde un punto no es 0)
  let lastEta = 0;

  /**
   * Estima cuándo termina. Al principio, con lo poco que se lleva (incluye el arranque,
   * así que tiende a exagerar un poco); con más de 20 s de voz procesados, con el ritmo
   * desde que terminó el primer tramo, que es más justo. El valor mostrado se mueve de a
   * poco hacia cada estimación nueva, para que no salte.
   */
  const updateEta = (work: number, now: number, weight: number) => {
    if (totalWork <= 0 || startWork < 0) return;
    let rate = 0;
    if (ref && work - ref.work > 20 && now > ref.t) rate = (work - ref.work) / (now - ref.t);
    else if (now - t0 > 5000 && work - startWork > 1.5) rate = (work - startWork) / (now - t0);
    if (rate <= 0) return;
    const target = now + Math.max(0, totalWork - work) / rate;
    finishAt = finishAt == null ? target : finishAt + weight * (target - finishAt);
    etaShownAt = 0;
  };

  const render = () => {
    lastShown = { seconds: shown, to };
    if (!paused && !stopping) setTabTitle(`${Math.floor(((shown - job.start) / span) * 100)}%`);
    setStage('Transcribiendo', `${formatTime(shown)} de ${formatTime(to)}${etaText}`, (shown - job.start) / span);
    wave.setDone(job.start, shown);
  };
  // Mientras el worker recarga el modelo por falta de memoria, se muestra eso y no el avance.
  let recovering: ((ok?: boolean) => void) | null = null;
  const endRecovering = () => {
    recovering?.(false);
    recovering = null;
  };
  const tick = () => {
    if (paused || stopping || recovering) return;
    const now = clock();
    if (secRate > 0) {
      const est = Math.min(anchor.sec + secRate * (now - anchor.t), upTo - 0.3, to);
      shown = Math.max(shown, est);
    }
    // El tiempo restante cuenta hacia atrás cada segundo, sin saltos.
    if (finishAt != null && now - etaShownAt >= 1000) {
      etaShownAt = now;
      etaText = ` · ${formatLeft(Math.max(0, finishAt - now) / 1000)}`;
    }
    render();
  };
  const onReal = (seconds: number) => {
    anchor = { sec: seconds, t: clock() };
    shown = Math.max(shown, Math.min(seconds, to));
  };
  const timer = setInterval(tick, 120);
  void keepAwake(true);

  render();
  setPending(from, '');
  wave.setPulse(true);
  wave.setCoverage([...covered, { from: job.start, to }]);
  wave.setStopMark(null);
  currentPara = null;
  send({ type: 'transcribe', audio, batch, start: from, end: to }, audio ? [audio.buffer] : []);
  const done = await until('done', (msg) => {
    if (msg.type === 'progress') {
      endRecovering();
      appendSegments(msg.segments);
      lastDone = msg.doneSeconds;
      doneUpTo = msg.doneSeconds;
      totalWork = msg.totalWork;
      upTo = Math.max(upTo, msg.doneSeconds);
      onReal(msg.doneSeconds);
      const now = clock();
      if (startWork < 0) startWork = 0;
      if (!ref) {
        if (msg.doneWork > 0) ref = { t: now, work: msg.doneWork, sec: msg.doneSeconds };
      } else if (now > ref.t) {
        secRate = (msg.doneSeconds - ref.sec) / (now - ref.t);
      }
      updateEta(msg.doneWork, now, 0.35);
      tick();
      setPending(msg.doneSeconds < to && !stopping ? msg.doneSeconds : null, '');
    } else if (msg.type === 'live') {
      endRecovering();
      upTo = Math.max(upTo, msg.upTo);
      totalWork = msg.totalWork;
      if (startWork < 0) startWork = msg.doneWork;
      // Mientras no termina el primer tramo, el avance dentro de él ya sirve para estimar
      // (cada 2 s, con poco peso para que no salte).
      const now = clock();
      if (!ref && now - lastEta > 2000) {
        lastEta = now;
        updateEta(msg.doneWork, now, finishAt == null ? 1 : 0.2);
      }
      if (msg.seconds > anchor.sec) onReal(Math.max(lastDone, msg.seconds));
    } else if (msg.type === 'status' && msg.text === 'recovering') {
      // Se acabó la memoria: el worker recarga el modelo y repite el tramo. No se pierde nada.
      restartsTotal++;
      endRecovering();
      const m = loadedModel ?? selected;
      recovering = estimateStep('Liberando memoria', `Sigue desde ${formatTime(lastDone)}`, `cargar:${m}:${device}`, 8000);
    }
  }, 150_000).finally(() => {
    clearInterval(timer);
    endRecovering();
  });
  stopping = false;
  paused = false;

  setPending(null, '');
  wave.setPulse(false);
  setState('done');
  stoppedAt = done.stoppedAt;
  document.body.classList.remove('is-paused');
  addCovered(job.start, stoppedAt ?? job.end);
  wave.setCoverage(covered);
  wave.setStopMark(stoppedAt);
  if (stoppedAt == null && last) announceDone();
  else if (stoppedAt != null) setTabTitle('Detenida');
  showDoneRow();
  void saveNow();
  wave.setDone(0, audioEl.currentTime);
  clockEl.textContent = `${formatTime(audioEl.currentTime)} / ${formatTime(duration)}`;
  const words = segments.reduce((n, s) => n + s.words.length, 0);
  const retried = done.timings.filter((t) => t.tries > 1).length;
  // Solo cuenta si no hubo reinicios (esos tiempos no son representativos).
  if (!restartsTotal) recordSpeed(loadedModel ?? selected, voicedBetween(from, Math.min(to, stoppedAt ?? to)), done.ms);
  statsEl.textContent =
    `${words.toLocaleString('es')} palabras · ${formatTime(done.ms / 1000)} de proceso ` +
    `(${((Math.min(to, stoppedAt ?? to) - from) / (done.ms / 1000)).toFixed(1).replace('.', ',')}× tiempo real) · ` +
    `${modelName} · ${device === 'webgpu' ? 'GPU' : `CPU, ${usedThreads === 1 ? '1 núcleo' : `${usedThreads} núcleos`}`} · lote de ${batch}` +
    // Datos para diagnosticar con una captura: tramos repetidos y reinicios.
    (retried ? ` · ${retried} ${retried === 1 ? 'tramo repetido' : 'tramos repetidos'}` : '') +
    (restartsTotal ? ` · ${restartsTotal} ${restartsTotal === 1 ? 'reinicio' : 'reinicios'}` : '');
  console.table(
    done.timings.map((t) => ({
      'audio del lote (s)': t.audioS,
      tokens: t.tokens,
      intentos: t.tries,
      'primer token (ms)': t.firstStepMs,
      'total (ms)': t.totalMs,
      'ms por token': Math.round((t.totalMs - t.firstStepMs) / Math.max(1, t.tokens - 1)),
    })),
  );
}

function fail(err: unknown) {
  console.error(err);
  void keepAwake(false);
  stopHeartbeat();
  // Lo transcrito queda en el historial, como detenido en el punto al que llegó, antes de
  // mostrar el error: así se puede seguir después desde «Recientes».
  if (running && doneUpTo > job.start) stoppedAt = doneUpTo;
  running = false;
  void saveNow();
  wave.setPulse(false);
  setPending(null, '');
  worker?.terminate();
  worker = null;
  loadedModel = null;
  stopping = false;
  paused = false;
  // Para reintentar hay que volver a abrir el audio: el anterior se entregó al worker.
  const f = file;
  running = false;
  if (f) void setFile(f).then(() => showError(err));
  else showError(err);
}

/* Pausar, seguir y detener. La pausa se nota al terminar el tramo que se está procesando. */
const pauseBtn = $<HTMLButtonElement>('pause');
const stopBtn = $<HTMLButtonElement>('stop');
const continueBtn = $<HTMLButtonElement>('continue');
const resumeRow = $<HTMLElement>('resume-row');
let paused = false;
let stopping = false;
/** Tiempo en pausa, que no cuenta para el ritmo ni para lo que queda. */
let pausedTotal = 0;
let pauseStart = 0;
const clock = () => performance.now() - pausedTotal - (paused ? performance.now() - pauseStart : 0);

/** Último avance mostrado, para volver a mostrarlo al seguir después de una pausa. */
let lastShown = { seconds: 0, to: 0 };

pauseBtn.addEventListener('click', () => {
  if (!paused) pauseStart = performance.now();
  else pausedTotal += performance.now() - pauseStart;
  paused = !paused;
  send({ type: paused ? 'pause' : 'resume' });
  pauseBtn.textContent = paused ? 'Seguir' : 'Pausar';
  document.body.classList.toggle('is-paused', paused);
  wave.setPulse(!paused);
  if (paused) {
    // El tramo que se estaba procesando se descarta y se repite al seguir.
    setPending(null, '');
    setTabTitle('En pausa');
    setStage('En pausa', `Quedó en ${formatTime(lastShown.seconds)}. Toca «Seguir» para continuar.`, null);
    workPercent.textContent = `${Math.floor(((lastShown.seconds - job.start) / Math.max(0.001, lastShown.to - job.start)) * 100)}%`;
  } else {
    setPending(lastShown.seconds, '');
    setStage('Transcribiendo', `${formatTime(lastShown.seconds)} de ${formatTime(lastShown.to)}`, null);
  }
});
stopBtn.addEventListener('click', () => {
  stopping = true;
  send({ type: 'stop' });
  pauseBtn.disabled = true;
  stopBtn.disabled = true;
  wave.setPulse(false);
  setPending(null, '');
  document.body.classList.add('is-paused');
  setTabTitle('Deteniendo');
  setStage('Deteniendo', 'Se guarda lo transcrito hasta ahora', null);
});
continueBtn.addEventListener('click', () => void continueFrom());

function showError(err: unknown, opening: File | null = null) {
  errorBox.hidden = false;
  $('error-text').textContent = opening ? explainOpenError(err, opening) : explainError(err);
  // El detalle técnico, en chico: con una captura se sabe qué falló exactamente.
  const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  $('error-detail').textContent = `Detalle: ${detail}`;
}

/** Explica por qué no se pudo abrir un archivo y qué hacer. */
function explainOpenError(err: unknown, f: File): string {
  const text = err instanceof Error ? `${err.name} ${err.message}` : String(err);
  const isVideo = f.type.startsWith('video/') || /\.(mov|mp4|m4v|webm|avi|mkv)$/i.test(f.name);
  const mb = Math.round(f.size / 1024 ** 2);
  if (/memory|allocation|RangeError|quota/i.test(text)) {
    return `El archivo (${mb} MB) es demasiado grande para la memoria de este dispositivo. Prueba en un computador o con un archivo más corto.`;
  }
  if (isVideo) {
    return (
      'No se pudo sacar el audio de este video en este navegador. Los videos del iPhone (.MOV) suelen fallar en Safari. ' +
      'Prueba en un computador con Chrome, o conviértelo antes a audio (en iPhone, con la app Atajos: «Codificar contenido» con «Solo audio»).'
    );
  }
  return 'No se pudo abrir ese archivo en este navegador. Prueba con un MP3, M4A o WAV.';
}

function explainError(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  if (/decode|EncodingError|Unable to decode/i.test(text) || (err instanceof Error && err.name === 'EncodingError')) {
    return 'No se pudo abrir ese archivo. Prueba con un MP3 o WAV.';
  }
  if (/memory|allocation|out of memory|OOM/i.test(text)) {
    // «Memoria» se confunde con el espacio de almacenamiento: se aclara que no es eso.
    const lighter = MODELS.findIndex((m) => m.key === selected) < MODELS.length - 1;
    if (lighter) {
      selected = MODELS[MODELS.findIndex((m) => m.key === selected) + 1].key;
      localStorage.setItem('modelo', selected);
      updateModels();
      const name = MODELS.find((m) => m.key === selected)!.name;
      return (
        'Este modelo no cupo en la memoria de trabajo del dispositivo. No es falta de espacio de almacenamiento: ' +
        `es la memoria que el navegador le da a la página mientras trabaja. Ya elegí el modelo ${name}, que usa ` +
        'menos: toca «Transcribir» de nuevo. Ayuda cerrar otras pestañas y apps.'
      );
    }
    return (
      'Ni el modelo más liviano cupo en la memoria de trabajo de este dispositivo. No es falta de espacio de ' +
      'almacenamiento. Cierra otras pestañas y apps y vuelve a intentarlo, o usa un computador.'
    );
  }
  if (/fetch|network|Failed to load/i.test(text)) {
    return 'No se pudo descargar el modelo. Revisa la conexión.';
  }
  if (/quota|QuotaExceeded|storage/i.test(text)) {
    return 'No hay espacio en el dispositivo para guardar el modelo. Libera espacio o borra otro modelo descargado y vuelve a intentarlo.';
  }
  if (text === OFFLINE) {
    const name = MODELS.find((m) => m.key === selected)!.name;
    return `No hay conexión a internet y el modelo ${name} no está descargado. Conéctate o elige un modelo que diga «Descargado».`;
  }
  if (text === WORKER_GONE) {
    return (
      'El proceso de transcripción se cerró varias veces seguidas (suele ser falta de memoria). Lo transcrito quedó ' +
      'guardado. Cierra otras pestañas y apps, elige un modelo más liviano o transcribe por partes.'
    );
  }
  return text;
}

window.addEventListener('beforeunload', (e) => {
  if (running) e.preventDefault();
});

/** Al terminar o detener: qué se transcribió y qué se puede hacer ahora. */
function showDoneRow() {
  resumeRow.hidden = false;
  const noAudio = !file;
  document.body.classList.toggle('no-audio', noAudio);
  $('relink').hidden = !noAudio;
  if (noAudio) {
    $('resume-text').textContent = 'Para escucharla o seguir transcribiendo, abre el audio.';
    continueBtn.hidden = true;
    $('other-part').hidden = true;
    return;
  }
  const gap = largestGap();
  const missing = duration - covered.reduce((n, r) => n + (r.to - r.from), 0);
  $('resume-text').textContent =
    stoppedAt != null
      ? `Transcrito hasta ${formatTime(stoppedAt)}.`
      : gap && missing > 1
        ? `Listo. Faltan ${formatTime(missing)} del audio por transcribir.`
        : 'Listo.';
  continueBtn.hidden = stoppedAt == null;
  continueBtn.textContent = stoppedAt != null ? `Seguir desde ${formatTime(stoppedAt)}` : '';
  $('other-part').hidden = !gap;
}

/* Transcribir otra parte del mismo audio: se vuelve a abrir y se elige el tramo. */
$('other-part').addEventListener('click', async () => {
  if (running || !file) return;
  const f = file;
  audioEl.pause();
  closeEditor();
  resumeRow.hidden = true;
  setState('opening');
  try {
    audioData = await openPcmWithProgress(f);
    computeVoiced(audioData);
  } catch (err) {
    showError(err, f);
    setState('done');
    showDoneRow();
    return;
  }
  if (file !== f) return;
  appendMode = true;
  stoppedAt = null;
  wave.setStopMark(null);
  selection = largestGap();
  rangeMode = selection ? 'part' : 'all';
  setState('ready');
  renderRange();
  window.scrollTo({ top: 0, behavior: 'smooth' });
});

$('new-audio').addEventListener('click', () => newBtn.click());

/* ---------- Buscar en el texto ----------
 * Sin importar mayúsculas, tildes ni signos: «tension» encuentra «Tensión,». Se resalta
 * cada palabra de cada coincidencia; la actual, más fuerte. Con el texto que sigue
 * llegando, la búsqueda se actualiza sola. */

const searchBar = $<HTMLElement>('search-bar');
const searchInput = $<HTMLInputElement>('search-input');
const searchCount = $<HTMLElement>('search-count');
let hits: HTMLElement[][] = [];
let hitIndex = -1;
let searchTimer = 0;

const fold = (t: string) =>
  t
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

function clearHits() {
  for (const w of transcriptEl.querySelectorAll('.w.hit')) w.classList.remove('hit', 'hit-now');
}

function runSearch(keepPosition: boolean) {
  const q = fold(searchInput.value);
  const current = hits[hitIndex]?.[0];
  clearHits();
  hits = [];
  hitIndex = -1;
  if (!q) {
    searchCount.textContent = '';
    return;
  }
  // Todo el texto en una línea, sabiendo a qué palabra pertenece cada letra.
  const all = words();
  let text = '';
  const owner: number[] = [];
  all.forEach((w, i) => {
    const t = fold(w.textContent ?? '');
    if (!t) return;
    if (text) {
      text += ' ';
      owner.push(i);
    }
    text += t;
    for (let k = 0; k < t.length; k++) owner.push(i);
  });
  for (let pos = text.indexOf(q); pos >= 0; pos = text.indexOf(q, pos + q.length)) {
    hits.push(all.slice(owner[pos], owner[pos + q.length - 1] + 1));
  }
  for (const h of hits) for (const w of h) w.classList.add('hit');
  if (hits.length) {
    const kept = keepPosition && current ? hits.findIndex((h) => h.includes(current)) : -1;
    hitIndex = kept >= 0 ? kept : 0;
  }
}

function showHit(scroll: boolean) {
  for (const w of transcriptEl.querySelectorAll('.w.hit-now')) w.classList.remove('hit-now');
  searchCount.textContent = !searchInput.value.trim()
    ? ''
    : hits.length
      ? `${hitIndex + 1} de ${hits.length}`
      : 'Sin resultados';
  const h = hits[hitIndex];
  if (!h) return;
  for (const w of h) w.classList.add('hit-now');
  if (scroll) h[0].scrollIntoView({ block: 'center', behavior: 'smooth' });
}

function stepHit(d: number) {
  if (!hits.length) return;
  hitIndex = (hitIndex + d + hits.length) % hits.length;
  showHit(true);
}

function openSearch() {
  if (!segments.length) return;
  ensureBackState();
  searchBar.hidden = false;
  searchInput.focus();
  searchInput.select();
  if (searchInput.value) {
    runSearch(true);
    showHit(true);
  }
}

function closeSearch() {
  searchBar.hidden = true;
  clearHits();
  hits = [];
  hitIndex = -1;
  searchCount.textContent = '';
}

/** Con texto nuevo o corregido, la búsqueda abierta se vuelve a hacer (sin mover la vista). */
function refreshSearchSoon() {
  if (searchBar.hidden || !searchInput.value.trim()) return;
  clearTimeout(searchTimer);
  searchTimer = window.setTimeout(() => {
    runSearch(true);
    showHit(false);
  }, 300);
}

$('search-btn').addEventListener('click', () => (searchBar.hidden ? openSearch() : closeSearch()));
$('search-close').addEventListener('click', closeSearch);
$('search-prev').addEventListener('click', () => stepHit(-1));
$('search-next').addEventListener('click', () => stepHit(1));
searchInput.addEventListener('input', () => {
  runSearch(false);
  showHit(true);
});
searchInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    stepHit(e.shiftKey ? -1 : 1);
  } else if (e.key === 'Escape') {
    e.preventDefault();
    closeSearch();
  }
});
document.addEventListener('keydown', (e) => {
  // Ctrl + F (Cmd + F en Mac) abre esta búsqueda cuando hay texto.
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f' && segments.length) {
    e.preventDefault();
    openSearch();
  }
});

/* ---------- Llevar a otro equipo ---------- */

let exporting = false;

/** Descarga un .transcripcion con el texto, lo que falta y el audio comprimido. */
async function exportBundle(name: string) {
  toggleDownload(false);
  if (!currentId || exporting) return;
  if (running) {
    showToast('Detén la transcripción antes, para llevarla hasta donde va.');
    return;
  }
  exporting = true;
  try {
    await saveNow();
    const item = (await listSaved()).find((i) => i.id === currentId);
    if (!item) return;
    let mp3: Uint8Array | null = null;
    const source = file ?? (await getAudio(item.id));
    if (source) {
      showToast('Preparando el archivo…');
      try {
        const pcm = await openPcm(source);
        let last = -1;
        mp3 = await encodeMp3(pcm, (p) => {
          const pct = Math.floor(p * 10) * 10;
          if (pct !== last) showToast(`Comprimiendo el audio… ${(last = pct)}%`);
        });
      } catch (err) {
        console.warn('No se pudo comprimir el audio', err);
      }
    }
    const blob = makeBundle(item, mp3);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${name}${BUNDLE_EXT}`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    showToast(
      mp3
        ? `Listo (${formatBytes(blob.size)}). En el otro equipo, ábrelo con «Elegir audio».`
        : 'Listo, solo con el texto: el audio no está guardado. En el otro equipo, ábrelo con «Elegir audio».',
    );
  } finally {
    exporting = false;
  }
}

/** Abre un .transcripcion: queda en el historial de este equipo, lista para seguir. */
async function importBundle(f: File) {
  if (running) return;
  try {
    const { item, audio } = await readBundle(f);
    if (item.status === 'working') item.status = 'stopped';
    item.date = Date.now();
    await putSaved(item);
    if (audio) await putAudio(item.id, audio);
    await openSaved(item);
    showToast(`Se abrió «${item.name}».`);
  } catch (err) {
    console.error(err);
    showError(err);
  }
}

/* ---------- Historial ---------- */

/** Guarda el audio en el historial solo si queda espacio; si no, avisa (el texto sí se guarda). */
async function saveAudioIfRoom(id: string, f: File) {
  try {
    const est = await navigator.storage?.estimate?.();
    if (est?.quota && est.usage != null && est.quota - est.usage < f.size * 1.2 + 50 * 1024 ** 2) {
      showToast('No hay espacio para guardar el audio; el texto sí se guarda.');
      return;
    }
    await putAudio(id, f);
  } catch (err) {
    console.warn('No se pudo guardar el audio', err);
  }
}

/* Una sola transcripción a la vez: mientras transcribe, esta pestaña deja una «señal de
   vida» cada 5 s. Sirve para avisar si se intenta transcribir en otra pestaña y para
   saber, al volver, si una transcripción «en curso» quedó a medias o sigue en otra. */
const TAB_ID = Math.random().toString(36).slice(2);
let heartbeat = 0;
function beat() {
  localStorage.setItem('en-curso', JSON.stringify({ tab: TAB_ID, id: currentId, t: Date.now() }));
}
function startHeartbeat() {
  beat();
  clearInterval(heartbeat);
  heartbeat = window.setInterval(beat, 5000);
}
function stopHeartbeat() {
  clearInterval(heartbeat);
  heartbeat = 0;
  if (otherTab()?.tab === TAB_ID) localStorage.removeItem('en-curso');
}
/** La transcripción que está corriendo en alguna pestaña (esta u otra), si la hay. */
function otherTab(): { tab: string; id: string | null; t: number } | null {
  try {
    const v = JSON.parse(localStorage.getItem('en-curso') ?? 'null');
    return v && Date.now() - v.t < 20_000 ? v : null;
  } catch {
    return null;
  }
}

/* Aviso al volver: una transcripción quedó a medias porque se cerró la página. */
let interruptedItem: Saved | null = null;
function hideInterrupted() {
  $('interrupted').hidden = true;
}
function showInterrupted(items: Saved[]) {
  const live = otherTab();
  interruptedItem =
    items.find((i) => i.status === 'working' && !(live && live.id === i.id) && i.id !== currentId) ?? null;
  const box = $('interrupted');
  box.hidden = !interruptedItem;
  if (!interruptedItem) return;
  const at = interruptedItem.resumeAt ?? 0;
  $('interrupted-text').textContent =
    `Quedó una transcripción sin terminar: «${interruptedItem.name}», transcrito hasta ` +
    `${formatTime(at)} de ${formatTime(interruptedItem.duration)}.`;
  $('interrupted-resume').textContent = `Seguir desde ${formatTime(at)}`;
}
$('interrupted-resume').addEventListener('click', () => {
  if (interruptedItem) void openSaved(interruptedItem, true);
});
$('interrupted-discard').addEventListener('click', async () => {
  const item = interruptedItem;
  if (!item || !confirm(`¿Descartar «${item.name}»? Se borran el texto y el audio guardados.`)) return;
  await deleteSaved(item.id);
  hideInterrupted();
  void renderRecent();
});

/** La transcripción en pantalla, en el historial. */
let currentId: string | null = null;
let currentName = '';
let currentSize = 0;
let saveTimer = 0;
/** Mientras se abre una del historial no se aplican las correcciones guardadas. */
let restoring = false;

/** El texto tal como se ve, con las correcciones, en orden de tiempo. */
function serialize(): SavedSegment[] {
  return [...segViews]
    .filter((v) => v.el.isConnected)
    .sort((a, b) => a.seg.start - b.seg.start)
    .map(({ seg, el }) => ({
      start: seg.start,
      end: seg.end,
      warning: seg.warning,
      words: [...el.querySelectorAll<HTMLElement>('.w')].map((w) => ({
        text: ' ' + (w.textContent ?? ''),
        p: Number(w.dataset.p),
        edited: w.classList.contains('edited') || undefined,
        checked: w.dataset.checked ? true : undefined,
      })),
    }))
    .filter((s) => s.words.length > 0);
}

function saveSoon() {
  if (!currentId || restoring) return;
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => void saveNow(), 1500);
}

async function saveNow() {
  clearTimeout(saveTimer);
  // Mientras transcribe se guarda aunque no haya texto todavía, para poder seguir si la
  // página se cierra.
  if (!currentId || restoring || (!segments.length && !running)) return;
  const segs = serialize();
  // Mientras transcribe, lo hecho hasta ahora del tramo en curso también cuenta.
  const done = [...covered];
  if (running && doneUpTo > job.start) done.push({ from: job.start, to: doneUpTo });
  try {
    await putSaved({
      id: currentId,
      name: currentName,
      size: currentSize,
      duration,
      date: Date.now(),
      words: segs.reduce((n, s) => n + s.words.length, 0),
      covered: mergeRanges(done),
      segments: segs,
      status: running ? 'working' : stoppedAt != null ? 'stopped' : 'done',
      resumeAt: running ? Math.max(job.start, doneUpTo) : (stoppedAt ?? undefined),
      jobStart: job.start,
      jobEnd: job.end,
      model: loadedModel ?? selected,
    });
  } catch (err) {
    console.warn('No se pudo guardar en el historial', err);
  }
}

function mergeRanges(list: { from: number; to: number }[]) {
  const out: { from: number; to: number }[] = [];
  for (const r of [...list].sort((a, b) => a.from - b.from)) {
    const last = out.at(-1);
    if (last && r.from <= last.to + 0.5) last.to = Math.max(last.to, r.to);
    else out.push({ ...r });
  }
  return out;
}

// En iPad y celulares la pestaña se puede cerrar sin aviso: se guarda al salir de ella.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) void saveNow();
});

const recentBox = $<HTMLElement>('recent');
const recentList = $<HTMLElement>('recent-list');
const recentMore = $<HTMLButtonElement>('recent-more');
let recentAll = false;

async function renderRecent() {
  const items = await listSaved();
  showInterrupted(items);
  recentBox.hidden = items.length === 0;
  recentList.innerHTML = '';
  const shown = recentAll ? items : items.slice(0, 4);
  for (const item of shown) {
    const li = document.createElement('li');
    const open = document.createElement('button');
    open.className = 'recent-open';
    const name = document.createElement('span');
    name.className = 'recent-name';
    name.textContent = item.name;
    const meta = document.createElement('span');
    meta.className = 'recent-meta';
    const date = new Date(item.date).toLocaleDateString('es', { day: 'numeric', month: 'short' });
    meta.textContent = `${date} · ${formatTime(item.duration)} · ${item.words.toLocaleString('es')} palabras · `;
    // Estado: lista, sin terminar (se cerró o se detuvo) o con partes por transcribir.
    const status = document.createElement('span');
    const missing = item.duration - item.covered.reduce((n, r) => n + (r.to - r.from), 0);
    const unfinished = item.status === 'working' || item.status === 'stopped';
    status.className = 'recent-status' + (unfinished || missing > 1 ? ' unfinished' : '');
    status.textContent = unfinished ? 'Sin terminar' : missing > 1 ? `Faltan ${formatTime(missing)}` : 'Lista';
    meta.append(status);
    open.append(name, meta);
    open.addEventListener('click', () => void openSaved(item));
    const del = document.createElement('button');
    del.className = 'recent-del';
    del.title = 'Borrar del historial';
    del.setAttribute('aria-label', `Borrar ${item.name} del historial`);
    del.textContent = '✕';
    del.addEventListener('click', async () => {
      if (!confirm(`¿Borrar «${item.name}» del historial?`)) return;
      await deleteSaved(item.id);
      void renderRecent();
    });
    li.append(open, del);
    recentList.append(li);
  }
  recentMore.hidden = items.length <= 4;
  recentMore.textContent = recentAll ? 'Ver menos' : `Ver todas (${items.length})`;
}
recentMore.addEventListener('click', () => {
  recentAll = !recentAll;
  void renderRecent();
});

/**
 * Abre una transcripción del historial. Si su audio sigue guardado, se abre solo; si no
 * (las antiguas lo pierden para no llenar el disco), se puede volver a elegir el archivo.
 */
async function openSaved(item: Saved, resume = false) {
  if (running) return;
  hideInterrupted();
  ensureBackState();
  audioEl.pause();
  closeEditor();
  resetText();
  file = null;
  audioData = null;
  fileInput.value = '';
  if (wavUrl) URL.revokeObjectURL(wavUrl);
  wavUrl = '';
  audioEl.removeAttribute('src');
  currentId = item.id;
  currentName = item.name;
  currentSize = item.size;
  duration = item.duration;
  // Si quedó a medias, se puede seguir desde donde llegó, con el mismo modelo.
  const unfinished = (item.status === 'working' || item.status === 'stopped') && item.resumeAt != null;
  job = { start: item.jobStart ?? 0, end: item.jobEnd ?? duration };
  stoppedAt = unfinished ? item.resumeAt! : null;
  if (unfinished && item.model && MODELS.some((m) => m.key === item.model)) {
    selected = item.model as ModelKey;
    updateModels();
  }
  // Ya no cuenta como «se cerró a medias»: queda como detenida.
  if (item.status === 'working') void putSaved({ ...item, status: 'stopped' }).catch(() => {});
  voicedRanges = null;
  setTabTitle(null);
  fileNameEl.textContent = item.name;
  clockEl.textContent = '';
  $('model-tag').textContent = '';
  wave.set(null, duration);
  restoring = true;
  appendSegments(item.segments.map((s) => ({ ...s, words: s.words.map((w) => ({ text: w.text, p: w.p })) })));
  const flags = item.segments.flatMap((s) => s.words);
  transcriptEl.querySelectorAll<HTMLElement>('.w').forEach((w, i) => {
    const f = flags[i];
    if (!f) return;
    if (f.checked) w.dataset.checked = '1';
    if (f.edited) w.classList.add('edited');
    markWord(w);
  });
  restoring = false;
  covered = item.covered;
  setState('done');
  wave.setStopMark(stoppedAt);
  showDoneRow();
  statsEl.textContent = `${item.words.toLocaleString('es')} palabras · guardada el ${new Date(item.date).toLocaleString('es', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}`;
  updateReview();
  window.scrollTo({ top: 0 });
  const stored = await getAudio(item.id);
  if (stored && currentId === item.id) await attachAudio(stored, false);
  if (resume && file && currentId === item.id && stoppedAt != null) void continueFrom();
}

/** Abre el audio de una transcripción ya hecha, sin tocar el texto. */
async function attachAudio(f: File, save: boolean) {
  if (running) return;
  const id = currentId;
  setState('opening');
  try {
    const audio = await openWithProgress(f);
    if (currentId !== id) return;
    const pcm = audio;
    computeVoiced(pcm);
    file = f;
    duration = audio.length / 16000;
    if (wavUrl) URL.revokeObjectURL(wavUrl);
    wavUrl = playbackUrl(f, pcm);
    audioEl.src = wavUrl;
    wave.set(computePeaks(audio), duration);
    fileNameEl.textContent = f.name;
    clockEl.textContent = `0:00 / ${formatTime(duration)}`;
    if (save && id) putAudio(id, f).catch(() => {});
  } catch (err) {
    showError(err, f);
  }
  if (currentId !== id) return;
  setState('done');
  wave.setCoverage(covered);
  updateReview();
  showDoneRow();
}

/** Vuelve a abrir el audio de una transcripción del historial, sin tocar el texto. */
$<HTMLInputElement>('relink-file').addEventListener('change', (e) => {
  const input = e.currentTarget as HTMLInputElement;
  const f = input.files?.[0];
  input.value = '';
  if (f) void attachAudio(f, true);
});

/* Empezar otra transcripción. Lo anterior queda en el historial. */
newBtn.addEventListener('click', () => {
  // Si se volvió al inicio con el botón de la página, se quita la entrada que se agregó
  // para «atrás», así el siguiente «atrás» sale de la página como se espera.
  if (history.state?.app) history.back();
  audioEl.pause();
  closeEditor();
  resetText();
  stoppedAt = null;
  selection = null;
  resumeRow.hidden = true;
  audioEl.pause();
  clearFile();
  renderModels();
  window.scrollTo({ top: 0, behavior: 'smooth' });
});

/* ---------- Reproductor ---------- */

const SPEEDS = [1, 1.25, 1.5, 2];

playBtn.addEventListener('click', togglePlay);
$('back').addEventListener('click', () => seekBy(-10));
$('fwd').addEventListener('click', () => seekBy(10));
speedBtn.addEventListener('click', () => {
  const next = SPEEDS[(SPEEDS.indexOf(audioEl.playbackRate) + 1) % SPEEDS.length];
  audioEl.playbackRate = next;
  speedBtn.textContent = `${String(next).replace('.', ',')}×`;
});

function togglePlay() {
  if (!audioEl.src) return;
  if (audioEl.paused) void audioEl.play();
  else audioEl.pause();
}

function seekBy(s: number) {
  if (!audioEl.src) return;
  audioEl.currentTime = Math.max(0, Math.min(duration, audioEl.currentTime + s));
}

function playFrom(t: number) {
  audioEl.currentTime = Math.max(0, t - 0.2);
  void audioEl.play();
}

// Espacio para reproducir o pausar, flechas para moverse (fuera del recuadro de corrección).
document.addEventListener('keydown', (e) => {
  if (wave.mode === 'none' || e.target instanceof HTMLInputElement) return;
  if (e.key === ' ') {
    e.preventDefault();
    togglePlay();
  } else if (e.key === 'ArrowLeft') seekBy(-5);
  else if (e.key === 'ArrowRight') seekBy(5);
});

const readyPlay = $<HTMLButtonElement>('ready-play');
readyPlay.addEventListener('click', togglePlay);
audioEl.addEventListener('play', () => {
  playBtn.classList.add('playing');
  readyPlay.classList.add('playing');
});
audioEl.addEventListener('pause', () => {
  playBtn.classList.remove('playing');
  readyPlay.classList.remove('playing');
});
audioEl.addEventListener('timeupdate', () => {
  const t = audioEl.currentTime;
  wave.setPlayhead(t, !audioEl.paused);
  if (state() === 'ready') clockEl.textContent = `${formatTime(t)} / ${formatTime(duration)}`;
  if (state() === 'done') {
    wave.setDone(0, t);
    clockEl.textContent = `${formatTime(t)} / ${formatTime(duration)}`;
  }
  highlightNow(t);
});
wave.onSeek = (t) => playFrom(t);

/* ---------- Elegir un tramo antes de transcribir ---------- */

const fromInput = $<HTMLInputElement>('range-from');
const toInput = $<HTMLInputElement>('range-to');
const rangeFields = $<HTMLElement>('range-fields');
const rangeHint = $<HTMLElement>('range-hint');
/** «Todo el audio» o «Solo una parte». Con una parte se muestran los campos y los tiradores. */
let rangeMode: 'all' | 'part' = 'all';

/** Lee un tiempo escrito: «4:30», «1:02:15», «4.30» o solo minutos («4»). */
function parseTime(text: string): number | null {
  const t = text.trim().replace(/[.,]/g, ':');
  if (!t) return null;
  if (!/^\d+(:\d{1,2}){0,2}$/.test(t)) return NaN;
  const parts = t.split(':').map(Number);
  if (parts.length === 1) return parts[0] * 60;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}

/** Muestra el tramo elegido en el selector, los campos Desde / Hasta y la onda. */
function renderRange() {
  rangeMode = selection ? 'part' : rangeMode;
  for (const b of document.querySelectorAll<HTMLElement>('[data-range]')) {
    b.classList.toggle('on', b.dataset.range === rangeMode);
  }
  rangeFields.hidden = rangeMode !== 'part';
  fromInput.value = selection ? formatTime(selection.start) : '';
  toInput.value = selection ? formatTime(selection.end) : '';
  toInput.placeholder = formatTime(duration);
  fromInput.classList.remove('bad');
  toInput.classList.remove('bad');
  rangeHint.textContent =
    rangeMode === 'part'
      ? 'Arrastra los tiradores de la onda o escribe los minutos. «Marcar» pone el momento que está sonando.'
      : 'Toca la onda para escuchar.';
  $('range-all').textContent = appendMode ? 'Todo lo que falta' : 'Todo el audio';
  wave.setTranscribed(appendMode ? covered : null);
  if (appendMode) {
    // Lo ya transcrito (en color en la onda) se salta: solo cuenta lo que falta.
    const missing = missingParts(selection).reduce((n, r) => n + (r.end - r.start), 0);
    startBtn.disabled = missing < 1;
    rangeHint.textContent =
      missing < 1
        ? 'Esa parte ya está transcrita (en color en la onda). Elige otra.'
        : `Se van a transcribir ${formatTime(missing)} que faltan. Lo que está en color ya está transcrito y se salta.`;
  }
  wave.setSelection(selection);
  updateEstimates();
}

/** Lo que falta transcribir dentro de `sel` (o de todo el audio), sin lo ya transcrito. */
function missingParts(sel: { start: number; end: number } | null): { start: number; end: number }[] {
  const from = sel?.start ?? 0;
  const to = sel?.end ?? duration;
  const out: { start: number; end: number }[] = [];
  let at = from;
  for (const r of covered) {
    if (r.to <= at) continue;
    if (r.from >= to) break;
    if (r.from - at > 1) out.push({ start: at, end: r.from });
    at = Math.max(at, r.to);
  }
  if (to - at > 1) out.push({ start: at, end: to });
  return out;
}

/** Aplica un nuevo inicio o fin del tramo. */
function setRange(start: number, end: number) {
  start = Math.max(0, Math.min(duration, start));
  end = Math.max(0, Math.min(duration, end));
  if (end < start) [start, end] = [end, start];
  if (end - start < 1) end = Math.min(duration, start + 1);
  selection = { start, end };
  renderRange();
}

for (const b of document.querySelectorAll<HTMLElement>('[data-range]')) {
  b.addEventListener('click', () => {
    if (b.dataset.range === 'all') {
      rangeMode = 'all';
      selection = null;
      renderRange();
    } else if (!selection) {
      // Un tramo inicial al centro (o lo que más falta, si ya hay texto), con los
      // tiradores a la vista para ajustarlo.
      rangeMode = 'part';
      const gap = appendMode ? largestGap() : null;
      if (gap) setRange(gap.start, gap.end);
      else setRange(duration * 0.25, duration * 0.75);
    }
  });
}

function commitInput(input: HTMLInputElement, which: 'start' | 'end') {
  const value = parseTime(input.value);
  if (value != null && Number.isNaN(value)) {
    input.classList.add('bad');
    return;
  }
  const start = which === 'start' ? (value ?? 0) : (selection?.start ?? 0);
  const end = which === 'end' ? (value ?? duration) : (selection?.end ?? duration);
  setRange(start, end);
}

for (const [input, which] of [[fromInput, 'start'], [toInput, 'end']] as const) {
  input.addEventListener('change', () => commitInput(input, which));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') input.blur();
  });
}
$('here-from').addEventListener('click', () => setRange(audioEl.currentTime, selection?.end ?? duration));
$('here-to').addEventListener('click', () => setRange(selection?.start ?? 0, audioEl.currentTime));
wave.onSelect = (s) => {
  // Un arrastre demasiado corto no borra el tramo que ya estaba elegido.
  if (!s && rangeMode === 'part' && selection) {
    wave.setSelection(selection);
    return;
  }
  // Arrastrar sobre la onda también elige un tramo.
  selection = s;
  if (s) rangeMode = 'part';
  renderRange();
};

/* Acercar la onda: botones, pellizco o Ctrl + rueda. */
const zoomRange = $<HTMLElement>('zoom-range');
const zoomOut = $<HTMLButtonElement>('zoom-out');
wave.onView = (start, end, zoomed) => {
  zoomRange.textContent = zoomed ? `${formatTime(start)} – ${formatTime(end)}` : '';
  zoomOut.disabled = !zoomed;
};
$('zoom-in').addEventListener('click', () => wave.zoom(3));
zoomOut.addEventListener('click', () => wave.zoom(1 / 3));
wave.onMark = (id) => {
  const w = transcriptEl.querySelector<HTMLElement>(`.w[data-id="${id}"]`);
  if (w) openEditor([w], true);
};

/* ---------- Texto ---------- */

interface SegView {
  seg: Segment;
  el: HTMLElement;
}
const segViews: SegView[] = [];
let currentPara: HTMLElement | null = null;
let paraStart = 0;
let wordId = 0;

function resetText() {
  if (searchBar && !searchBar.hidden) closeSearch();
  covered = [];
  segments = [];
  segViews.length = 0;
  currentPara = null;
  nowEl = null;
  pendingEl = null;
  transcriptEl.innerHTML = '';
  statsEl.textContent = '';
  setHasText(false);
  updateReview();
}

/** Con texto, el panel sube desde el centro de la pantalla a la parte de arriba. */
function setHasText(on: boolean) {
  if (document.body.classList.contains('has-text') === on) return;
  transition(() => document.body.classList.toggle('has-text', on));
}

/** El primer párrafo que empieza después de `start` (para insertar en orden de tiempo). */
function paraAfter(start: number): HTMLElement | null {
  for (const p of transcriptEl.querySelectorAll<HTMLElement>('.para')) {
    if (Number(p.querySelector<HTMLElement>('.ts')!.dataset.start) > start) return p;
  }
  return null;
}

/** Último tramo agregado al párrafo actual, para decidir si el siguiente sigue ahí. */
let lastInPara: Segment | null = null;

function appendSegments(newSegments: Segment[]) {
  for (const seg of newSegments) {
    // Los tramos se guardan en orden de tiempo: al transcribir otra parte del audio
    // pueden quedar antes del texto que ya había.
    let idx = segments.length;
    while (idx > 0 && segments[idx - 1].start > seg.start) idx--;
    segments.splice(idx, 0, seg);
    const next = paraAfter(seg.start);
    // Párrafo nuevo si hay una pausa larga, si el párrafo ya es largo o si el párrafo
    // actual no es el que queda justo antes de este tramo.
    const prev = currentPara ? lastInPara : null;
    const gap = prev ? seg.start - prev.end : Infinity;
    const adjacent = currentPara && (next ? currentPara.nextElementSibling === next : !paraAfter(paraStart));
    if (!currentPara || !adjacent || gap > 1.5 || seg.start - paraStart > 50 || seg.warning) {
      currentPara = newParagraph(seg.start, next);
      paraStart = seg.start;
    }
    lastInPara = seg;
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
      w.dataset.id = String(wordId++);
      markWord(w);
      span.append(w);
    });
    text.append(span);
    segViews.push({ seg, el: span });
    applyRules([...span.querySelectorAll<HTMLElement>('.w')]);
  }
  if (segments.length) setHasText(true);
  updateReview();
}

function newParagraph(start: number, before: HTMLElement | null = null): HTMLElement {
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
  if (before) before.before(para);
  else if (pendingEl?.isConnected && !pendingAnchor) pendingEl.before(para);
  else transcriptEl.append(para);
  return para;
}


/**
 * Párrafo gris al final con lo que el modelo está escribiendo en este momento, o
 * líneas de carga mientras procesa. Con `start` en null se quita.
 */
let pendingEl: HTMLElement | null = null;
let pendingAnchor: HTMLElement | null = null;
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
    p.className = 'skeleton';
    p.innerHTML = '<i></i><i></i><i></i>';
  }
  // Al final del texto, o antes del texto que ya había más adelante en el audio.
  const after = paraAfter(start);
  pendingAnchor = after;
  if (after) after.before(pendingEl);
  else transcriptEl.append(pendingEl);
  setHasText(true);
}

/* Clic en una palabra: escucharla y corregirla. Clic en la hora: escuchar desde ahí. */
transcriptEl.addEventListener('click', (e) => {
  const target = e.target as HTMLElement;
  if (target.classList.contains('w')) {
    openEditor([target], false);
    return;
  }
  const holder = target.closest<HTMLElement>('[data-start]');
  if (holder && audioEl.src) playFrom(Number(holder.dataset.start));
});

/* Resaltar el tramo que está sonando. */
let nowEl: HTMLElement | null = null;
function highlightNow(t: number) {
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
}

/* ---------- Palabras dudosas ---------- */

/** Bajo esta probabilidad, la palabra se marca para revisar. Se elige con Pocas / Normal / Muchas. */
let threshold = Number(localStorage.getItem('umbral')) || 0.5;

function markWord(w: HTMLElement) {
  const p = Number(w.dataset.p);
  w.classList.toggle('doubt', p < threshold && !w.dataset.checked);
}

for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-threshold]')) {
  btn.classList.toggle('on', Number(btn.dataset.threshold) === threshold);
  btn.addEventListener('click', () => {
    threshold = Number(btn.dataset.threshold);
    localStorage.setItem('umbral', String(threshold));
    for (const b of document.querySelectorAll('[data-threshold]')) b.classList.toggle('on', b === btn);
    for (const w of transcriptEl.querySelectorAll<HTMLElement>('.w')) markWord(w);
    updateReview();
  });
}

function doubts() {
  return [...transcriptEl.querySelectorAll<HTMLElement>('.w.doubt')];
}

function updateReview() {
  saveSoon();
  refreshSearchSoon();
  const list = doubts();
  const n = list.length;
  reviewCount.innerHTML =
    n === 0 ? (running ? '' : 'Sin palabras dudosas') : `<b>${n}</b> <span class="long">${n === 1 ? 'palabra' : 'palabras'} </span>${n === 1 ? 'dudosa' : 'dudosas'}`;
  reviewBtn.textContent = n === 1 ? 'Revisarla' : 'Revisarlas';
  reviewBtn.hidden = n === 0;
  // Franja bajo la onda con el momento de cada palabra dudosa.
  wave.setMarks(
    list.map((w) => ({
      id: Number(w.dataset.id),
      time: Number(w.closest<HTMLElement>('[data-start]')!.dataset.start),
    })),
  );
}

function words() {
  return [...transcriptEl.querySelectorAll<HTMLElement>('.w')];
}

/** La siguiente palabra dudosa después de `from`, dando la vuelta al final. */
function nextDoubt(from: HTMLElement | null): HTMLElement | null {
  const all = words();
  const start = from ? all.indexOf(from) + 1 : 0;
  for (let i = 0; i < all.length; i++) {
    const w = all[(start + i) % all.length];
    if (w.classList.contains('doubt') && w !== from) return w;
  }
  return null;
}

/* ---------- Corrección ---------- */

/** Palabras que se están corrigiendo (más de una si se unen con «+ palabra»). */
let range: HTMLElement[] = [];
let reviewing = false;

/** Texto de una palabra sin signos ni mayúsculas, para comparar. */
const norm = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const rangeText = (r: HTMLElement[]) => r.map((w) => w.textContent ?? '').join(' ');

/** Todas las otras apariciones de una secuencia de palabras (comparando sin signos). */
function findSame(target: string[], within: HTMLElement[], except: HTMLElement | null): HTMLElement[][] {
  const t = target.map(norm);
  if (!t.length || t.some((x) => !x)) return [];
  const found: HTMLElement[][] = [];
  for (let i = 0; i + t.length <= within.length; i++) {
    let ok = true;
    for (let k = 0; k < t.length && ok; k++) ok = norm(within[i + k].textContent ?? '') === t[k];
    if (ok && within[i] !== except) {
      found.push(within.slice(i, i + t.length));
      i += t.length - 1;
    }
  }
  return found;
}

const others = (r: HTMLElement[]) =>
  findSame(
    r.map((w) => w.textContent ?? ''),
    words(),
    r[0],
  );

/**
 * Correcciones que el usuario pidió recordar («Lolla palooza» → «Lollapalooza»). Se
 * aplican al texto que siga llegando y a los próximos audios: quedan guardadas en
 * este navegador.
 */
type Rule = { from: string[]; to: string };
const rules: Rule[] = loadRules();

function loadRules(): Rule[] {
  try {
    const list = JSON.parse(localStorage.getItem('vocabulario') ?? '[]');
    return Array.isArray(list) ? list.filter((r) => Array.isArray(r?.from) && typeof r?.to === 'string') : [];
  } catch {
    return [];
  }
}

function addRule(from: string[], to: string) {
  const key = from.map(norm).join(' ');
  if (!key || key === norm(to)) return;
  const i = rules.findIndex((r) => r.from.map(norm).join(' ') === key);
  if (i >= 0) rules.splice(i, 1);
  rules.push({ from: from.map((w) => w.replace(/^[¿¡«("']+|[.,;:!?…»)"']+$/g, '')), to });
  saveRules();
}

function saveRules() {
  localStorage.setItem('vocabulario', JSON.stringify(rules));
  renderVocab();
}

/* En Ajustes, la lista va en su propia vista, para que no alargue el panel. */
/* Ajustes en dos pestañas: apariencia y transcripción. */
function showSettingsTab(tab: 'look' | 'work') {
  for (const b of document.querySelectorAll<HTMLElement>('.set-tabs [data-tab]')) {
    b.setAttribute('aria-selected', String(b.dataset.tab === tab));
  }
  for (const p of document.querySelectorAll<HTMLElement>('.set-panel')) p.hidden = p.dataset.panel !== tab;
}
for (const b of document.querySelectorAll<HTMLElement>('.set-tabs [data-tab]')) {
  b.addEventListener('click', () => showSettingsTab(b.dataset.tab as 'look' | 'work'));
}

function showVocab(open: boolean) {
  $('set-vocab').hidden = !open;
  $('set-main').hidden = open;
}
$('vocab-open').addEventListener('click', () => showVocab(true));
$('vocab-back').addEventListener('click', () => showVocab(false));

/** La lista de correcciones guardadas, en Ajustes. */
function renderVocab() {
  const box = $('vocab');
  box.innerHTML = '';
  $('vocab-count').textContent = String(rules.length);
  if (!rules.length) {
    const p = document.createElement('p');
    p.className = 'vocab-empty';
    p.textContent = 'Al corregir una palabra, marca «Recordar» y se corregirá sola en los próximos audios.';
    box.append(p);
    return;
  }
  for (const rule of [...rules].reverse()) {
    const row = document.createElement('div');
    row.className = 'vocab-item';
    const from = document.createElement('span');
    from.className = 'from';
    from.textContent = rule.from.join(' ');
    const arrow = document.createElement('span');
    arrow.className = 'arrow';
    arrow.textContent = '→';
    const to = document.createElement('span');
    to.className = 'to';
    to.textContent = rule.to || '(borrar)';
    const del = document.createElement('button');
    del.title = 'Olvidar esta corrección';
    del.setAttribute('aria-label', 'Olvidar esta corrección');
    del.textContent = '✕';
    del.addEventListener('click', () => {
      rules.splice(rules.indexOf(rule), 1);
      saveRules();
    });
    row.append(from, arrow, to, del);
    box.append(row);
  }
}

function openEditor(r: HTMLElement[], review: boolean) {
  for (const w of range) w.classList.remove('focus');
  range = r;
  reviewing = review;
  for (const w of r) w.classList.add('focus');
  popInput.value = rangeText(r);
  popAll.checked = false;
  updatePop();
  pop.hidden = false;
  placeEditor();
  r[0].scrollIntoView({ block: 'center', behavior: 'smooth' });
  setTimeout(placeEditor, 350);
  wave.reveal(Number(r[0].closest<HTMLElement>('[data-start]')!.dataset.start));
  popInput.focus({ preventScroll: true });
  popInput.select();
  if (audioEl.src) playWord(r[0]);
}

function placeEditor() {
  if (!range.length || pop.hidden) return;
  const r = range[range.length - 1].getBoundingClientRect();
  const first = range[0].getBoundingClientRect();
  const width = pop.offsetWidth;
  const center = (first.left + r.right) / 2;
  const left = Math.min(Math.max(12, center - width / 2), window.innerWidth - width - 12);
  pop.style.left = `${left + window.scrollX}px`;
  pop.style.top = `${r.bottom + window.scrollY + 8}px`;
}
window.addEventListener('resize', placeEditor);

function closeEditor() {
  pop.hidden = true;
  for (const w of range) w.classList.remove('focus');
  range = [];
  reviewing = false;
}

function playWord(w: HTMLElement) {
  playFrom(Number(w.closest<HTMLElement>('[data-start]')!.dataset.start));
}

/** Ajusta el botón y la opción de cambiar todas según lo escrito. */
function updatePop() {
  const changed = popInput.value.trim() !== rangeText(range).trim();
  popOk.textContent = changed ? 'Guardar' : 'Está bien';
  const count = others(range).length;
  popAllWrap.hidden = !changed;
  popAllText.textContent =
    count === 0
      ? 'Recordar para los próximos audios'
      : (count === 1 ? 'Cambiar también la otra' : `Cambiar también las otras ${count}`) + ' y recordar';
  const n = doubts().length;
  popHint.textContent = reviewing
    ? `Enter: guardar y seguir · Tab: saltar · Esc: cerrar · quedan ${n}`
    : 'Enter: guardar · Esc: cerrar';
}

/** Reemplaza una secuencia de palabras por un texto, respetando sus signos de puntuación si se pide. */
function replaceRange(r: HTMLElement[], text: string, keepPunctuation: boolean) {
  const first = r[0];
  let value = text;
  if (keepPunctuation) {
    const lead = (first.textContent ?? '').match(/^[¿¡«("']+/)?.[0] ?? '';
    const trail = (r[r.length - 1].textContent ?? '').match(/[.,;:!?…»)"']+$/)?.[0] ?? '';
    value = lead + text + trail;
  }
  for (const w of r.slice(1)) removeWord(w);
  if (value === '') {
    removeWord(first);
    return;
  }
  first.textContent = value;
  first.classList.add('edited');
  first.classList.remove('doubt');
  first.dataset.checked = '1';
}

/** Quita una palabra junto con el espacio que la antecede. */
function removeWord(w: HTMLElement) {
  const prev = w.previousSibling;
  if (prev?.nodeType === Node.TEXT_NODE) prev.textContent = prev.textContent!.replace(/\s+$/, '');
  w.remove();
}

/** Aplica las correcciones guardadas a las palabras que acaban de llegar. */
function applyRules(fresh: HTMLElement[]) {
  if (restoring || !rules.length || !fresh.length) return;
  const all = words();
  for (const rule of rules) {
    for (const match of findSame(rule.from, all, null)) {
      if (match.some((w) => fresh.includes(w) && w.isConnected)) replaceRange(match, rule.to, true);
    }
  }
}

/** Guarda lo escrito (o confirma la palabra) y, si se está revisando, pasa a la siguiente. */
function confirmWord() {
  if (!range.length) return;
  const original = rangeText(range).trim();
  const value = popInput.value.trim();
  let after: HTMLElement | null = range[range.length - 1];

  if (value !== original) {
    if (popAll.checked) {
      const core = value.replace(/^[¿¡«("']+|[.,;:!?…»)"']+$/g, '');
      for (const match of others(range)) replaceRange(match, core, true);
      addRule(range.map((w) => w.textContent ?? ''), core);
    }
    after = value === '' ? ((range[0].previousElementSibling as HTMLElement) ?? null) : range[0];
    replaceRange(range, value, false);
  } else {
    for (const w of range) {
      w.dataset.checked = '1';
      w.classList.remove('doubt');
    }
  }
  const wasReviewing = reviewing;
  closeEditor();
  updateReview();
  if (wasReviewing) goNext(after && after.isConnected ? after : null);
}

function goNext(from: HTMLElement | null) {
  const next = nextDoubt(from);
  if (next) openEditor([next], true);
  else audioEl.pause();
}

popInput.addEventListener('input', updatePop);
popInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    confirmWord();
  } else if (e.key === 'Escape') {
    closeEditor();
  } else if (e.key === 'Tab' && reviewing) {
    // Saltar esta palabra sin cambiarla.
    e.preventDefault();
    const from = range[range.length - 1];
    closeEditor();
    goNext(from);
  }
});
popOk.addEventListener('click', confirmWord);
popAll.addEventListener('change', () => popInput.focus());
$('pop-play').addEventListener('click', () => range.length && playWord(range[0]));
$('pop-extend').addEventListener('click', () => {
  // Incluir la palabra siguiente: sirve para unir dos palabras o corregir una frase.
  const all = words();
  const next = all[all.indexOf(range[range.length - 1]) + 1];
  if (!next) return;
  next.classList.add('focus');
  range = [...range, next];
  popInput.value = `${popInput.value.trim()} ${next.textContent ?? ''}`;
  updatePop();
  placeEditor();
  popInput.focus();
});
reviewBtn.addEventListener('click', () => {
  const first = nextDoubt(null);
  if (first) openEditor([first], true);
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
  const btn = e.currentTarget as HTMLElement;
  await navigator.clipboard.writeText(plainText(false));
  exported = true;
  btn.querySelector('span')!.textContent = 'Copiado';
  btn.classList.add('flash');
  setTimeout(() => btn.classList.remove('flash'), 1500);
});

const dlBtn = $<HTMLButtonElement>('download');
const dlMenu = $<HTMLElement>('dl-menu');
const dlTimes = $<HTMLInputElement>('dl-times');
dlTimes.checked = localStorage.getItem('minutos') !== 'no';
dlTimes.addEventListener('change', () => localStorage.setItem('minutos', dlTimes.checked ? 'si' : 'no'));

function toggleDownload(open = dlMenu.hidden) {
  dlMenu.hidden = !open;
  dlBtn.setAttribute('aria-expanded', String(open));
}
dlBtn.addEventListener('click', () => toggleDownload());
document.addEventListener('pointerdown', (e) => {
  const t = e.target as Node;
  if (!dlMenu.hidden && !dlMenu.contains(t) && !dlBtn.contains(t)) toggleDownload(false);
});

/** Los párrafos tal como se ven, con las correcciones. */
function paragraphs() {
  return [...transcriptEl.querySelectorAll<HTMLElement>('.para')].map((p) => ({
    start: Number(p.querySelector<HTMLElement>('.ts')!.dataset.start),
    text: p.querySelector('p')!.textContent!.trim(),
  }));
}

for (const b of dlMenu.querySelectorAll<HTMLElement>('[data-format]')) {
  b.addEventListener('click', () => {
    const name = (file?.name ?? (currentName || 'transcripcion')).replace(/\.[^.]+$/, '');
    const format = b.dataset.format!;
    if (format === 'transcripcion') {
      void exportBundle(name);
      return;
    }
    let blob: Blob;
    if (format === 'docx') blob = toDocx(name, paragraphs(), dlTimes.checked);
    else if (format === 'srt') {
      const cues = [...segViews]
        .sort((a, b) => a.seg.start - b.seg.start)
        .filter((v) => v.el.isConnected)
        .map((v) => ({ start: v.seg.start, end: v.seg.end, text: (v.el.textContent ?? '').trim() }));
      blob = new Blob([toSrt(cues)], { type: 'application/x-subrip;charset=utf-8' });
    } else blob = new Blob([plainText(dlTimes.checked) + '\n'], { type: 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${name}.${format}`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    exported = true;
    toggleDownload(false);
    dlBtn.classList.add('flash');
    setTimeout(() => dlBtn.classList.remove('flash'), 1500);
  });
}

/* ---------- Aviso al terminar ---------- */

const soundOn = $<HTMLInputElement>('sound-on');
soundOn.checked = localStorage.getItem('sonido') !== 'no';
soundOn.addEventListener('change', () => localStorage.setItem('sonido', soundOn.checked ? 'si' : 'no'));

let audioCtx: AudioContext | null = null;
/** El navegador solo deja sonar si antes hubo un clic: se prepara al tocar «Transcribir». */
function unlockSound() {
  audioCtx ??= new AudioContext();
  void audioCtx.resume();
}
startBtn.addEventListener('click', unlockSound);

/** Tres notas cortas y suaves, hacia arriba (mi, sol, do). */
function chime() {
  if (!audioCtx || !soundOn.checked) return;
  const now = audioCtx.currentTime;
  [659.25, 783.99, 1046.5].forEach((freq, i) => {
    const t = now + i * 0.12;
    const osc = audioCtx!.createOscillator();
    const gain = audioCtx!.createGain();
    osc.type = 'sine';
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0, t);
    gain.gain.linearRampToValueAtTime(0.18, t + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.001, t + (i === 2 ? 0.9 : 0.35));
    osc.connect(gain).connect(audioCtx!.destination);
    osc.start(t);
    osc.stop(t + 1);
  });
}

const toast = $<HTMLElement>('toast');
let toastTimer = 0;
function showToast(text: string) {
  $('toast-text').textContent = text;
  toast.classList.remove('out');
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toast.classList.add('out');
    toastTimer = window.setTimeout(() => (toast.hidden = true), 300);
  }, 4000);
}

function announceDone() {
  chime();
  setTabTitle('Lista');
  // Si la pestaña no está a la vista, también una notificación del sistema (si se permitió).
  if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
    try {
      new Notification('Transcripción lista', { body: currentName, icon: '/favicon.svg' });
    } catch {
      /* algunos navegadores solo permiten notificaciones desde un service worker */
    }
  }
}

/* El permiso para notificar se pide al tocar «Transcribir» la primera vez (no al abrir la página). */
startBtn.addEventListener('click', () => {
  if ('Notification' in window && Notification.permission === 'default') {
    void Notification.requestPermission().catch(() => {});
  }
});

/* ---------- Fondo «Formas» ---------- */

const SHAPES = [
  // Mini forma de onda
  '<g fill="currentColor"><rect x="0" y="9" width="4" height="10" rx="2"/><rect x="8" y="3" width="4" height="22" rx="2"/><rect x="16" y="7" width="4" height="14" rx="2"/><rect x="24" y="0" width="4" height="28" rx="2"/><rect x="32" y="8" width="4" height="12" rx="2"/></g>',
  // Onda
  '<path d="M2 14 Q 11 2 20 14 T 38 14 T 56 14" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round"/>',
  // Anillo
  '<circle cx="14" cy="14" r="11" fill="none" stroke="currentColor" stroke-width="3.5"/>',
  // Punto
  '<circle cx="7" cy="7" r="7" fill="currentColor"/>',
];
const SHAPE_SIZE = [
  [36, 28],
  [58, 28],
  [28, 28],
  [14, 14],
];

/** Reparte unas pocas figuras al azar (sin cuadrícula). Se dibujan una vez. */
let shapesDrawn = false;
function drawShapes() {
  if (shapesDrawn) return;
  shapesDrawn = true;
  const box = $('shapes');
  const cols = 5;
  const rows = 4;
  let k = Math.floor(Math.random() * SHAPES.length);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      if (Math.random() < 0.3) continue; // algunos huecos, para que no se vea ordenado
      const i = k++ % SHAPES.length;
      const [w, h] = SHAPE_SIZE[i];
      const scale = 0.8 + Math.random() * 0.7;
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
      svg.style.width = `${Math.round(w * scale)}px`;
      svg.style.height = `${Math.round(h * scale)}px`;
      svg.innerHTML = SHAPES[i];
      const rnd = (a: number, b: number) => a + Math.random() * (b - a);
      svg.style.left = `${((c + rnd(0.1, 0.8)) / cols) * 100}%`;
      svg.style.top = `${((r + rnd(0.1, 0.8)) / rows) * 100}%`;
      svg.style.setProperty('--dur', `${rnd(14, 26).toFixed(1)}s`);
      svg.style.setProperty('--delay', `-${rnd(0, 20).toFixed(1)}s`);
      svg.style.setProperty('--dx', `${rnd(-18, 18).toFixed(0)}px`);
      svg.style.setProperty('--dy', `${rnd(-22, 22).toFixed(0)}px`);
      const r0 = rnd(-25, 25);
      svg.style.setProperty('--r0', `${r0.toFixed(0)}deg`);
      svg.style.setProperty('--r1', `${(r0 + rnd(-12, 12)).toFixed(0)}deg`);
      box.append(svg);
    }
  }
}

/* ---------- Apariencia: tema y color ---------- */

type Theme = 'auto' | 'light' | 'dark';

/** Color por defecto: celeste. */
const DEFAULT_ACCENT = '#1aa3e8';

/** Colores para elegir. */
const ACCENTS = [
  { name: 'Coral', hex: '#ff6b57' },
  { name: 'Naranja', hex: '#ff7a1a' },
  { name: 'Ámbar', hex: '#f2a900' },
  { name: 'Verde', hex: '#22a355' },
  { name: 'Turquesa', hex: '#0fb5ae' },
  { name: 'Celeste', hex: '#1aa3e8' },
  { name: 'Morado', hex: '#7c4dff' },
  { name: 'Rosa', hex: '#ec4899' },
];

const settingsBtn = $<HTMLButtonElement>('settings-btn');
const settingsBox = $<HTMLElement>('settings');
const darkQuery = matchMedia('(prefers-color-scheme: dark)');

/** Luminancia relativa de un color (0 negro, 1 blanco), para elegir texto claro u oscuro sobre él. */
function luminance(hex: string) {
  const n = parseInt(hex.slice(1), 16);
  const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
}

function applyAppearance() {
  const theme = (localStorage.getItem('tema') as Theme) || 'auto';
  const accent = localStorage.getItem('acento') || DEFAULT_ACCENT;
  document.documentElement.dataset.theme = theme;
  const stored = localStorage.getItem('fondo');
  const pattern = stored && ['dots', 'shapes', 'none'].includes(stored) ? stored : 'shapes';
  if (pattern === 'shapes') drawShapes();
  document.documentElement.dataset.pattern = pattern;
  for (const b of document.querySelectorAll<HTMLElement>('#pattern-opts [data-pattern]')) {
    b.classList.toggle('on', b.dataset.pattern === pattern);
  }
  const root = document.documentElement.style;
  root.setProperty('--accent', accent);
  // Texto sobre el color: oscuro o blanco, el que se lea mejor.
  const l = luminance(accent);
  const dark = '#1b1420';
  const useDark = (l + 0.05) / (luminance(dark) + 0.05) > 1.05 / (l + 0.05);
  root.setProperty('--accent-ink', useDark ? dark : '#ffffff');

  stageBg.accent = accent;
  setFavicon(accent, useDark ? dark : '#ffffff');
  stageBg.dark = theme === 'dark' || (theme === 'auto' && darkQuery.matches);
  stageBg.draw();
  // La onda lee sus colores de CSS: redibujarla.
  wave.redraw();

  for (const b of document.querySelectorAll<HTMLElement>('[data-theme-opt]')) {
    b.classList.toggle('on', b.dataset.themeOpt === theme);
  }
  for (const b of document.querySelectorAll<HTMLElement>('.swatch')) {
    b.classList.toggle('on', b.dataset.accent === accent);
  }
}

for (const a of ACCENTS) {
  const b = document.createElement('button');
  b.className = 'swatch';
  b.dataset.accent = a.hex;
  b.title = a.name;
  b.setAttribute('aria-label', a.name);
  b.style.background = a.hex;
  b.innerHTML = '<svg viewBox="0 0 24 24"><path d="M9.5 16.2 5.3 12a1 1 0 1 0-1.4 1.4l4.9 4.9a1 1 0 0 0 1.4 0L20.1 8.4A1 1 0 1 0 18.7 7l-9.2 9.2Z"/></svg>';
  b.style.color = luminance(a.hex) > 0.4 ? '#1b1420' : '#ffffff';
  b.addEventListener('click', () => {
    localStorage.setItem('acento', a.hex);
    applyAppearance();
  });
  $('swatches').append(b);
}
for (const b of document.querySelectorAll<HTMLElement>('[data-theme-opt]')) {
  b.addEventListener('click', () => {
    localStorage.setItem('tema', b.dataset.themeOpt!);
    transition(applyAppearance);
  });
}
for (const b of document.querySelectorAll<HTMLElement>('#pattern-opts [data-pattern]')) {
  b.addEventListener('click', () => {
    localStorage.setItem('fondo', b.dataset.pattern!);
    applyAppearance();
  });
}
darkQuery.addEventListener('change', applyAppearance);

renderVocab();

function toggleSettings(open = settingsBox.hidden) {
  settingsBox.hidden = !open;
  if (open) {
    showVocab(false);
    ensureBackState();
  }
  settingsBtn.setAttribute('aria-expanded', String(open));
}
settingsBtn.addEventListener('click', () => toggleSettings());
document.addEventListener('pointerdown', (e) => {
  const t = e.target as Node;
  if (!settingsBox.hidden && !settingsBox.contains(t) && !settingsBtn.contains(t)) toggleSettings(false);
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') toggleSettings(false);
});

/** El ícono de la pestaña también toma el color elegido. */
function setFavicon(fill: string, ink: string) {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="${fill}"/>` +
    `<g stroke="${ink}" stroke-width="2.4" stroke-linecap="round"><line x1="8" y1="13" x2="8" y2="19"/>` +
    '<line x1="12.5" y1="9" x2="12.5" y2="23"/><line x1="17" y1="12" x2="17" y2="20"/>' +
    '<line x1="21.5" y1="14.5" x2="24" y2="14.5"/><line x1="21.5" y1="18.5" x2="24" y2="18.5"/></g></svg>';
  document.querySelector<HTMLLinkElement>('link[rel="icon"]')!.href = 'data:image/svg+xml,' + encodeURIComponent(svg);
}

/* ¿Cómo funciona? */
const howDialog = $<HTMLDialogElement>('how');
$('how-btn').addEventListener('click', () => {
  ensureBackState();
  howDialog.showModal();
});

/* ---------- Botón atrás (Android y navegador) ----------
 * Sin esto, «atrás» saca de la página. Ahora primero cierra lo que esté abierto, pide
 * confirmación para detener una transcripción y vuelve al inicio; recién desde el inicio
 * sale de la página. Se agrega una entrada al historial del navegador al abrir algo. */

function ensureBackState() {
  if (!history.state?.app) history.pushState({ app: 1 }, '');
}

/** Cierra menús, diálogos o el editor abiertos. Devuelve true si cerró algo. */
function closeOverlay(): boolean {
  if (howDialog.open) howDialog.close();
  else if (!settingsBox.hidden) toggleSettings(false);
  else if (!pop.hidden) closeEditor();
  else if (!dlMenu.hidden) toggleDownload(false);
  else if (!searchBar.hidden) closeSearch();
  else return false;
  return true;
}

window.addEventListener('popstate', () => {
  if (closeOverlay()) {
    if (state() !== 'empty') ensureBackState();
    return;
  }
  if (state() === 'working') {
    ensureBackState();
    if (!stopping && confirm('¿Detener la transcripción? Lo transcrito queda guardado.')) stopBtn.click();
    return;
  }
  if (running) {
    ensureBackState(); // preparando el modelo: no se puede cortar a medias
    return;
  }
  if (state() !== 'empty') newBtn.click(); // al inicio; lo transcrito queda en el historial
});
howDialog.addEventListener('click', (e) => {
  if (e.target === howDialog) howDialog.close(); // clic fuera del recuadro
});

/* ---------- Formato ---------- */

function formatTime(s: number): string {
  s = Math.max(0, Math.round(s));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

/** Tiempo restante en palabras simples: «queda menos de 1 min», «quedan unos 12 min». */
function formatLeft(s: number): string {
  if (s < 60) return 'queda menos de 1 min';
  const min = Math.ceil(s / 60);
  if (min < 90) return min === 1 ? 'queda 1 min' : `quedan unos ${min} min`;
  const h = Math.floor(min / 60);
  const m = Math.round((min % 60) / 5) * 5;
  if (m === 60) return `quedan unas ${h + 1} h`;
  return `quedan unas ${h} h${m ? ` ${m} min` : ''}`;
}

function formatBytes(b: number): string {
  if (b < 1024 * 1024) return `${Math.round(b / 1024)} KB`;
  if (b < 1024 ** 3) return `${Math.round(b / 1024 ** 2)} MB`;
  return `${(b / 1024 ** 3).toFixed(2).replace('.', ',')} GB`;
}

/* ---------- Inicio ---------- */

// Versión publicada, para confirmar que el navegador cargó la página nueva.
$('version').textContent = `Versión ${__BUILD__}`;
$('version-tag').textContent = `Versión ${__BUILD__}`;

applyAppearance();
setState('empty');
void detectDevice().then(renderModels);
void renderRecent();

/* Tamaño del texto de la transcripción. */
function applyTextSize() {
  const size = localStorage.getItem('texto') === 'large' ? 'large' : 'normal';
  document.documentElement.dataset.text = size;
  for (const b of document.querySelectorAll<HTMLElement>('#text-opts [data-text]')) {
    b.classList.toggle('on', b.dataset.text === size);
  }
}
for (const b of document.querySelectorAll<HTMLElement>('#text-opts [data-text]')) {
  b.addEventListener('click', () => {
    localStorage.setItem('texto', b.dataset.text!);
    applyTextSize();

  });
}
applyTextSize();
