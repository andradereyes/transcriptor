/// <reference lib="webworker" />
import {
  AutoProcessor,
  AutoTokenizer,
  LogitsProcessor,
  LogitsProcessorList,
  StoppingCriteria,
  WhisperForConditionalGeneration,
  env,
  type PreTrainedTokenizer,
  Tensor,
  type Processor,
} from '@huggingface/transformers';
import { SAMPLE_RATE, hasSpeech, splitAtPauses, toFloat, type Chunk, type Pcm } from './audio';
import { cleanSegments, findRepetition, tokensToSegments, type TokenInfo } from './tokens';
import { MODELS, type FromWorker, type Segment, type ToWorker } from './types';

env.allowLocalModels = false;

const post = (msg: FromWorker) => self.postMessage(msg);

let model: WhisperForConditionalGeneration | null = null;
let processor: Processor | null = null;
let tokenizer: PreTrainedTokenizer | null = null;
let tokenInfo: TokenInfo | null = null;

/**
 * Guarda la probabilidad de cada token que el modelo eligió, para cada tramo del lote.
 *
 * Tiene que correr después de todos los demás procesadores (en particular el de
 * marcas de tiempo), porque ellos modifican los logits antes de elegir el token.
 * Como el token se elige después de este paso (y con muestreo no es siempre el más
 * probable), la probabilidad de cada token se calcula en el paso siguiente, cuando
 * ya se sabe cuál salió. El último se resuelve con finish().
 */
class ConfidenceCapture extends LogitsProcessor {
  /** Por tramo: probabilidad de cada token generado, en orden. */
  probs: number[][] = [];
  private prev: ({ data: Float32Array; lse: number } | null)[] = [];

  /**
   * @param temperature Con muestreo, Transformers.js divide los logits por la
   *   temperatura antes de este paso. Se multiplica de vuelta para medir la
   *   probabilidad real del modelo, no la modificada.
   */
  constructor(
    private temperature: number,
    private onStep?: (inputIds: bigint[][]) => void,
  ) {
    super();
  }

  private resolve(row: number, chosen: number) {
    const prev = this.prev[row];
    if (!prev) return;
    (this.probs[row] ??= []).push(Math.exp(prev.data[chosen] * this.temperature - prev.lse));
    this.prev[row] = null;
  }

  _call(inputIds: bigint[][], logits: Tensor): Tensor {
    for (let row = 0; row < inputIds.length; row++) {
      const ids = inputIds[row];
      this.resolve(row, Number(ids[ids.length - 1]));
      const data = (logits as any)[row].data as Float32Array;
      const t = this.temperature;
      let max = -Infinity;
      for (let i = 0; i < data.length; i++) if (data[i] * t > max) max = data[i] * t;
      let sum = 0;
      for (let i = 0; i < data.length; i++) sum += Math.exp(data[i] * t - max);
      this.prev[row] = { data, lse: max + Math.log(sum) };
    }
    this.onStep?.(inputIds);
    return logits;
  }

  /** Resuelve la probabilidad del último token de cada tramo. */
  finish(lastIds: number[]) {
    lastIds.forEach((id, row) => this.resolve(row, id));
  }
}

/**
 * Da por terminado un tramo del lote cuando ya escribió el fin de texto o cuando se
 * quedó repitiendo lo mismo: desde ahí solo puede escribir fin de texto.
 *
 * Hace falta porque Transformers.js sigue generando para todos los tramos del lote
 * hasta que todos terminan, y un tramo terminado seguiría escribiendo texto basura.
 */
class FinishRows extends LogitsProcessor {
  repeated: boolean[] = [];

  constructor(private info: TokenInfo) {
    super();
  }

  _call(inputIds: bigint[][], logits: Tensor): Tensor {
    const eos = this.info.eos;
    for (let row = 0; row < inputIds.length; row++) {
      const ids = inputIds[row].slice(INIT_TOKENS).map(Number);
      let done = ids.length > 0 && ids[ids.length - 1] === eos;
      if (!done && !this.repeated[row] && findRepetition(ids.filter((id) => id < eos)) != null) {
        this.repeated[row] = true;
      }
      if (done || this.repeated[row]) {
        const data = (logits as any)[row].data as Float32Array;
        data.fill(-Infinity);
        data[eos] = 0;
      }
    }
    return logits;
  }
}

/**
 * Lista de procesadores que mantiene a FinishRows y ConfidenceCapture al final aunque
 * Whisper agregue sus propios procesadores después con push().
 */
class KeepLast extends LogitsProcessorList {
  constructor(...last: LogitsProcessor[]) {
    super();
    this.processors = last;
    this.fixed = last.length;
  }
  private fixed: number;
  push(item: LogitsProcessor) {
    this.processors.splice(this.processors.length - this.fixed, 0, item);
  }
}

/**
 * Pausar o detener interrumpe al instante el lote en curso: la generación se corta y
 * ese lote se descarta. Al seguir, se vuelve a transcribir desde su inicio.
 */
let interrupt = false;
class Interrupted extends Error {}

class InterruptStop extends StoppingCriteria {
  _call(inputIds: (number | bigint)[][]): boolean[] {
    return inputIds.map(() => interrupt);
  }
}

let lastLoad: Extract<ToWorker, { type: 'load' }> | null = null;

/**
 * Carga los pesos. En CPU (wasm) se desactiva la reserva de memoria por bloques de
 * ONNX Runtime: crece con cada tramo y no se devuelve, y en iPad llegaba al tope de
 * memoria a los pocos minutos.
 */
function loadModel(msg: Extract<ToWorker, { type: 'load' }>, progress_callback?: (p: any) => void) {
  const info = MODELS.find((m) => m.key === msg.model)!;
  const dtype =
    msg.device === 'webgpu'
      ? { encoder_model: msg.fp16 ? 'fp16' : 'fp32', decoder_model_merged: 'q4' }
      : { encoder_model: 'q8', decoder_model_merged: 'q8' };
  return WhisperForConditionalGeneration.from_pretrained(info.id, {
    device: msg.device,
    dtype: dtype as any,
    progress_callback,
    ...(msg.device === 'wasm' ? { session_options: { enableCpuMemArena: false, enableMemPattern: false } as any } : {}),
  });
}

/** Libera el modelo y lo vuelve a cargar desde la caché, para recuperar memoria. */
async function reloadModel() {
  post({ type: 'status', text: 'recovering' });
  try {
    await (model as any)?.dispose?.();
  } catch {
    /* si no se puede liberar, igual se intenta cargar de nuevo */
  }
  model = null;
  model = (await loadModel(lastLoad!)) as WhisperForConditionalGeneration;
}

const isMemoryError = (err: unknown) =>
  /memory|allocation|OOM|bad_alloc/i.test(err instanceof Error ? `${err.name} ${err.message}` : String(err));

async function load(msg: Extract<ToWorker, { type: 'load' }>) {
  const info = MODELS.find((m) => m.key === msg.model)!;
  const t0 = performance.now();

  // El motor de ONNX Runtime para la CPU se sirve desde la misma página: así puede usar
  // varios hilos (núcleos del procesador). En iPhone y iPad el motor normal reserva 4 GB
  // de memoria al arrancar y Safari no lo permite; se usa una copia con 1 GB (ver
  // scripts/patch-ort.mjs). Con WebGPU el trabajo pesado lo hace la tarjeta gráfica: un
  // hilo basta, y el motor para WebGPU (asyncify, muy grande) viene del CDN.
  const onnx = env.backends.onnx as any;
  const origin = self.location.origin;
  if (msg.device === 'wasm') {
    onnx.wasm.wasmPaths = {
      mjs: `${origin}/ort/ort-wasm-simd-threaded${msg.ios ? '.ios' : ''}.mjs`,
      wasm: `${origin}/ort/ort-wasm-simd-threaded.wasm`,
    };
    onnx.wasm.numThreads = self.crossOriginIsolated ? msg.threads : 1;
  } else {
    onnx.wasm.numThreads = 1;
    if (msg.ios) {
      onnx.wasm.wasmPaths = {
        mjs: `${origin}/ort/ort-wasm-simd-threaded.asyncify.ios.mjs`,
        wasm: `https://cdn.jsdelivr.net/npm/onnxruntime-web@${onnx.versions?.web}/dist/ort-wasm-simd-threaded.asyncify.wasm`,
      };
    }
  }

  const progress_callback = (p: any) => {
    if (p.status === 'progress_total') post({ type: 'download', loaded: p.loaded, total: p.total });
  };

  lastLoad = msg;
  const [m, proc, tok] = await Promise.all([
    loadModel(msg, progress_callback),
    AutoProcessor.from_pretrained(info.id),
    AutoTokenizer.from_pretrained(info.id),
  ]);
  model = m as WhisperForConditionalGeneration;
  processor = proc;
  tokenizer = tok;

  const vocab = tok.get_vocab() as Map<string, number> | Record<string, number>;
  const idToToken: string[] = [];
  const entries = vocab instanceof Map ? vocab.entries() : Object.entries(vocab);
  for (const [token, id] of entries) idToToken[id] = token;

  const gen = (model as any).generation_config;
  const eos = Array.isArray(gen.eos_token_id) ? gen.eos_token_id[0] : gen.eos_token_id;
  tokenInfo = {
    timestampBegin: gen.no_timestamps_token_id + 1,
    eos,
    rawToken: (id) => idToToken[id] ?? '',
    // La librería lanza un error con una lista vacía; aquí se devuelve texto vacío.
    decode: (ids) => (ids.length === 0 ? '' : tok.decode(ids, { skip_special_tokens: true })),
  };

  // Una pasada corta en silencio: la tarjeta gráfica compila sus programas la primera vez.
  post({ type: 'status', text: 'warmup' });
  await runPieces([new Float32Array(SAMPLE_RATE)], [0], false);

  post({ type: 'ready', loadMs: performance.now() - t0 });
}

interface ChunkResult {
  segments: Segment[];
  /** Último instante (en segundos, relativo al tramo) que el modelo marcó. */
  lastTime: number;
  /** El modelo se quedó repitiendo y se cortó esa parte. */
  repeated: boolean;
}

/** Segundos con voz entre el inicio del audio y `seconds`. Se arma al empezar cada audio. */
let workUntil: (seconds: number) => number = () => 0;
/** Segundos de audio con voz en todo el tramo pedido. */
let totalWorkAll = 0;

/** Mediciones por lote, para entender dónde se va el tiempo. */
let timings: { audioS: number; tokens: number; tries: number; firstStepMs: number; totalMs: number }[] = [];

const MAX_NEW_TOKENS = 440; // El decoder admite 448 tokens en total.
const INIT_TOKENS = 3; // <|startoftranscript|> <|es|> <|transcribe|>

/**
 * Cuántos tramos se procesan a la vez. En una tarjeta gráfica, escribir cada token
 * cuesta casi lo mismo para uno que para varios tramos, así que en lote rinde más.
 * Si se acaba la memoria se baja a 1 y se sigue.
 */
let batchSize = 1;

/**
 * Temperaturas para reintentar un tramo cuando el modelo se queda repitiendo.
 * Con 0 elige siempre la palabra más probable; con más, elige con algo de azar,
 * lo que suele sacarlo del bucle. Es lo mismo que hace la versión original de Whisper.
 */
const RETRY_TEMPERATURES = [0.4, 0.8];

interface Attempt {
  generated: number[];
  probs: (number | null)[];
  repeated: boolean;
}

/** Junta las características de audio de varios tramos en un solo tensor [lote, 128, 3000]. */
function stack(features: Tensor[]): Tensor {
  if (features.length === 1) return features[0];
  const [, mels, frames] = features[0].dims;
  const data = new Float32Array(features.length * mels * frames);
  features.forEach((f, i) => data.set(f.data as Float32Array, i * mels * frames));
  return new Tensor('float32', data, [features.length, mels, frames]);
}

/** Genera el texto de un lote de tramos con una temperatura. */
async function generate(
  features: Tensor,
  temperature: number,
  onStep: (ids: bigint[][]) => void,
): Promise<Attempt[]> {
  const info = tokenInfo!;
  const capture = new ConfidenceCapture(temperature || 1, onStep);
  const finish = new FinishRows(info);

  // max_new_tokens evita el bucle interno de Transformers.js que vuelve a generar
  // partes del tramo: ese bucle descartaría tokens y desordenaría las probabilidades.
  // Los tramos ya miden menos de 30 s, así que no hace falta.
  const output = (await model!.generate({
    inputs: features,
    language: 'spanish',
    task: 'transcribe',
    return_timestamps: true,
    max_new_tokens: MAX_NEW_TOKENS,
    ...(temperature > 0 ? { do_sample: true, temperature, top_k: 50 } : { do_sample: false }),
    logits_processor: new KeepLast(finish, capture),
    stopping_criteria: [new InterruptStop()],
  } as any)) as Tensor;
  if (interrupt) throw new Interrupted();

  const rows = (output.tolist() as bigint[][]).map((r) => r.map(Number));
  capture.finish(rows.map((r) => r[r.length - 1]));

  return rows.map((all, row) => {
    let generated = all.slice(INIT_TOKENS);
    const rowProbs = capture.probs[row] ?? [];
    let probs: (number | null)[] = rowProbs.length === generated.length ? rowProbs : generated.map(() => null);

    // Lo que viene después del primer fin de texto es relleno del lote.
    const end = generated.indexOf(info.eos);
    if (end >= 0) {
      generated = generated.slice(0, end + 1);
      probs = probs.slice(0, end + 1);
    }
    // Si el modelo se quedó repitiendo, se corta justo donde empezó la repetición.
    const textIdx = generated.map((id, i) => (id < info.eos ? i : -1)).filter((i) => i >= 0);
    const rep = findRepetition(textIdx.map((i) => generated[i]));
    const hitLimit = generated.length >= MAX_NEW_TOKENS && generated.at(-1) !== info.eos;
    const repeated = rep != null || hitLimit || !!finish.repeated[row];
    if (rep != null && rep < textIdx.length) {
      generated = generated.slice(0, textIdx[rep]);
      probs = probs.slice(0, textIdx[rep]);
    }
    return { generated, probs, repeated };
  });
}

/**
 * Transcribe varios pedazos de audio a la vez (un lote). Los que se quedan repitiendo
 * se reintentan uno por uno con temperatura.
 */
async function runPieces(pieces: Float32Array[], offsets: number[], report = true): Promise<ChunkResult[]> {
  const info = tokenInfo!;
  const tStart = performance.now();
  let firstStepMs = 0;
  // Cada vez que el modelo escribe una marca de tiempo sabemos hasta dónde llegó.
  // Se muestra el avance del primer tramo del lote, como mucho cuatro veces por segundo.
  let seconds = offsets[0];
  let lastPost = 0;
  let base = offsets[0];
  let upTo = offsets[0] + pieces[0].length / SAMPLE_RATE;
  if (report) post({ type: 'live', seconds, doneWork: workUntil(seconds), upTo, totalWork: totalWorkAll });
  const onStep = (rows: bigint[][]) => {
    if (!firstStepMs) firstStepMs = performance.now() - tStart;
    if (!report) return;
    const ids = rows[0];
    const last = Number(ids[ids.length - 1]);
    if (last >= info.timestampBegin) seconds = base + (last - info.timestampBegin) * 0.02;
    const now = performance.now();
    if (now - lastPost < 250) return;
    lastPost = now;
    // Solo el avance: el texto aparece cuando termina cada bloque (más liviano).
    post({ type: 'live', seconds, doneWork: workUntil(seconds), upTo, totalWork: totalWorkAll });
  };

  const features: Tensor[] = [];
  for (const piece of pieces) features.push((await processor!(piece)).input_features);

  let attempts: Attempt[];
  try {
    attempts = await generate(stack(features), 0, onStep);
  } catch (err) {
    if (pieces.length === 1 || err instanceof Interrupted) throw err;
    // Probablemente sin memoria para el lote: se sigue de a un tramo.
    console.warn('Lote demasiado grande, se sigue de a un tramo.', err);
    batchSize = 1;
    attempts = [];
    for (let i = 0; i < pieces.length; i++) {
      base = offsets[i];
      upTo = offsets[i] + pieces[i].length / SAMPLE_RATE;
      attempts.push((await generate(features[i], 0, onStep))[0]);
    }
  }

  let tries = 1;
  for (let i = 0; i < attempts.length; i++) {
    if (!attempts[i].repeated) continue;
    if (report) console.warn(`Tramo en ${offsets[i].toFixed(1)} s: el modelo se repitió, reintentando.`);
    base = offsets[i];
    const textCount = (a: Attempt) => a.generated.filter((id) => id < info.eos).length;
    // En CPU cada reintento cuesta lo mismo que el tramo entero: se hace uno solo.
    const temps = lastLoad?.device === 'wasm' ? RETRY_TEMPERATURES.slice(0, 1) : RETRY_TEMPERATURES;
    for (const temperature of temps) {
      tries++;
      const [retry] = await generate(features[i], temperature, onStep);
      if (!retry.repeated || textCount(retry) > textCount(attempts[i])) attempts[i] = retry;
      if (!retry.repeated) break;
    }
  }

  timings.push({
    audioS: Math.round(pieces.reduce((n, p) => n + p.length / SAMPLE_RATE, 0) * 10) / 10,
    tokens: attempts.reduce((n, a) => n + a.generated.length, 0),
    tries,
    firstStepMs: Math.round(firstStepMs),
    totalMs: Math.round(performance.now() - tStart),
  });

  return attempts.map(({ generated, probs, repeated }, i) => {
    const offset = offsets[i];
    const segments = cleanSegments(tokensToSegments(generated, probs, offset, info));
    const duration = pieces[i].length / SAMPLE_RATE;
    const lastTs = [...generated].reverse().find((id) => id >= info.timestampBegin);
    const lastTime = lastTs != null ? (lastTs - info.timestampBegin) * 0.02 : 0;
    for (const s of segments) if (Number.isNaN(s.end)) s.end = offset + duration;
    return { segments, lastTime, repeated };
  });
}

/** Audio completo del archivo actual. Se guarda para poder seguir después de detener. */
let fullAudio: Pcm | null = null;
let paused = false;
let stopRequested = false;
let wake: (() => void) | null = null;

/** Entre lote y lote: espera si está en pausa. Devuelve true si se pidió detener. */
async function checkpoint(): Promise<boolean> {
  while (paused && !stopRequested) await new Promise<void>((r) => (wake = r));
  if (!stopRequested) interrupt = false;
  return stopRequested;
}

async function transcribe(input: Pcm | null, batch: number, rangeStart: number, rangeEnd: number) {
  const t0 = performance.now();
  timings = [];
  paused = false;
  stopRequested = false;
  interrupt = false;
  if (input) fullAudio = input;
  const audio = fullAudio!;
  batchSize = Math.max(1, Math.floor(batch));
  const from = Math.max(0, Math.round(rangeStart * SAMPLE_RATE));
  const to = Math.min(audio.length, Math.round(rangeEnd * SAMPLE_RATE));
  const totalSeconds = to / SAMPLE_RATE;
  // Los tramos se cortan dentro del rango elegido y se llevan a posiciones del audio completo.
  const split = splitAtPauses(audio.subarray(from, to));
  const chunks: Chunk[] = split.chunks.map((c) => ({ ...c, start: c.start + from, end: c.end + from }));
  const speechLevel = split.speechLevel;

  const voiced = chunks.filter((c) => !c.silent).map((c) => [c.start / SAMPLE_RATE, c.end / SAMPLE_RATE]);
  const totalWork = voiced.reduce((n, [a, b]) => n + (b - a), 0);
  totalWorkAll = totalWork;
  workUntil = (t) => voiced.reduce((n, [a, b]) => n + Math.max(0, Math.min(b, t) - a), 0);

  const piece = (c: { start: number; end: number }) => toFloat(audio.subarray(c.start, c.end));
  const needsModel = (c: Chunk) => !c.silent && c.end - c.start >= SAMPLE_RATE / 2;

  /**
   * Termina un tramo ya transcrito. A veces Whisper termina antes de tiempo y se salta
   * el final: si después de la última marca queda voz, se transcribe ese resto aparte.
   */
  async function complete(start: number, end: number, result: ChunkResult): Promise<Segment[]> {
    let segments = result.segments;
    const offset = start / SAMPLE_RATE;
    if (result.repeated) {
      const note = 'Aquí el modelo se trabó y puede faltar texto. Conviene escuchar este tramo.';
      if (segments.length > 0) segments[segments.length - 1].warning = note;
      else segments = [{ start: offset, end: end / SAMPLE_RATE, words: [], warning: note }];
    }
    const restStart = start + Math.round(result.lastTime * SAMPLE_RATE);
    if (result.lastTime > 1 && (end - restStart) / SAMPLE_RATE > 2 && hasSpeech(piece({ start: restStart, end }), speechLevel)) {
      const cut = offset + result.lastTime;
      segments = segments.filter((s) => s.start < cut);
      for (const s of segments) s.end = Math.min(s.end, cut);
      const [rest] = await runPieces([piece({ start: restStart, end })], [restStart / SAMPLE_RATE]);
      segments = segments.concat(await complete(restStart, end, rest));
    }
    return segments;
  }

  let i = 0;
  let stoppedAt: number | null = null;
  let memoryRetries = 0;
  while (i < chunks.length) {
    if (await checkpoint()) {
      stoppedAt = chunks[i].start / SAMPLE_RATE;
      break;
    }
    // Juntar los próximos tramos hasta tener un lote de tramos con voz.
    const groupStart = i;
    const group: Chunk[] = [];
    let voicedCount = 0;
    while (i < chunks.length && voicedCount < batchSize) {
      const c = chunks[i++];
      group.push(c);
      if (needsModel(c)) voicedCount++;
    }
    const toRun = group.filter(needsModel);
    const done: Segment[][] = [];
    try {
      const results = toRun.length
        ? await runPieces(toRun.map(piece), toRun.map((c) => c.start / SAMPLE_RATE))
        : [];
      for (const c of group) {
        const idx = toRun.indexOf(c);
        done.push(idx >= 0 ? await complete(c.start, c.end, results[idx]) : []);
      }
    } catch (err) {
      // Sin memoria: se libera el modelo, se vuelve a cargar y se repite el lote.
      if (isMemoryError(err) && memoryRetries < 3) {
        console.warn('Sin memoria: se recarga el modelo y se repite el tramo.', err);
        memoryRetries++;
        batchSize = 1;
        await reloadModel();
        i = groupStart;
        continue;
      }
      if (!(err instanceof Interrupted)) throw err;
      // Se pausó o se detuvo en medio del lote: se descarta y se repite desde su inicio.
      i = groupStart;
      continue;
    }

    memoryRetries = 0;
    // Entregar los resultados en orden.
    group.forEach((c, k) => {
      const doneSeconds = c.end / SAMPLE_RATE;
      post({ type: 'progress', doneSeconds, totalSeconds, doneWork: workUntil(doneSeconds), totalWork, segments: done[k] });
    });
  }

  post({ type: 'done', ms: performance.now() - t0, timings, stoppedAt });
}

self.onmessage = async (e: MessageEvent<ToWorker>) => {
  try {
    const msg = e.data;
    if (msg.type === 'pause') {
      paused = true;
      interrupt = true;
    } else if (msg.type === 'resume' || msg.type === 'stop') {
      if (msg.type === 'stop') {
        stopRequested = true;
        interrupt = true;
      }
      paused = false;
      wake?.();
      wake = null;
    } else if (msg.type === 'load') await load(msg);
    else if (msg.type === 'transcribe') await transcribe(msg.audio, msg.batch, msg.start, msg.end);
  } catch (err) {
    console.error(err);
    post({ type: 'error', message: err instanceof Error ? err.message : String(err) });
  }
};
