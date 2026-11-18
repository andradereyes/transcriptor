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
  type Processor,
  type Tensor,
} from '@huggingface/transformers';
import { SAMPLE_RATE, hasSpeech, splitAtPauses, type Chunk } from './audio';
import { cleanSegments, findRepetition, tokensToSegments, type TokenInfo } from './tokens';
import { MODELS, type FromWorker, type Segment, type ToWorker } from './types';

env.allowLocalModels = false;

const post = (msg: FromWorker) => self.postMessage(msg);

let model: WhisperForConditionalGeneration | null = null;
let processor: Processor | null = null;
let tokenizer: PreTrainedTokenizer | null = null;
let tokenInfo: TokenInfo | null = null;

/**
 * Guarda la probabilidad de cada token que el modelo eligió.
 *
 * Tiene que correr después de todos los demás procesadores (en particular el de
 * marcas de tiempo), porque ellos modifican los logits antes de elegir el token.
 * Como el token se elige después de este paso (y con muestreo no es siempre el más
 * probable), la probabilidad de cada token se calcula en el paso siguiente, cuando
 * ya se sabe cuál salió. El último se resuelve con finish().
 */
class ConfidenceCapture extends LogitsProcessor {
  /** Probabilidad de cada token generado, en orden. */
  probs: number[] = [];
  private prev: { data: Float32Array; lse: number } | null = null;

  /**
   * @param temperature Con muestreo, Transformers.js divide los logits por la
   *   temperatura antes de este paso. Se multiplica de vuelta para medir la
   *   probabilidad real del modelo, no la modificada.
   */
  constructor(
    private temperature: number,
    private onStep?: (inputIds: bigint[]) => void,
  ) {
    super();
  }

  private resolve(chosen: number) {
    if (!this.prev) return;
    const { data, lse } = this.prev;
    this.probs.push(Math.exp(data[chosen] * this.temperature - lse));
    this.prev = null;
  }

  _call(inputIds: bigint[][], logits: Tensor): Tensor {
    const ids = inputIds[0];
    this.resolve(Number(ids[ids.length - 1]));
    this.onStep?.(ids);

    const data = logits.data as Float32Array;
    const t = this.temperature;
    let max = -Infinity;
    for (let i = 0; i < data.length; i++) if (data[i] * t > max) max = data[i] * t;
    let sum = 0;
    for (let i = 0; i < data.length; i++) sum += Math.exp(data[i] * t - max);
    this.prev = { data, lse: max + Math.log(sum) };
    return logits;
  }

  /** Resuelve la probabilidad del último token, que no pasa por un paso siguiente. */
  finish(lastId: number) {
    this.resolve(lastId);
  }
}

/**
 * Lista de procesadores que mantiene a ConfidenceCapture al final aunque
 * Whisper agregue sus propios procesadores después con push().
 */
class CaptureLast extends LogitsProcessorList {
  constructor(capture: ConfidenceCapture) {
    super();
    this.processors = [capture];
  }
  push(item: LogitsProcessor) {
    this.processors.splice(this.processors.length - 1, 0, item);
  }
}

/** Detiene la generación apenas el modelo empieza a repetir lo mismo. */
class RepetitionStop extends StoppingCriteria {
  detected = false;

  constructor(private begin: number, private info: TokenInfo) {
    super();
  }

  _call(inputIds: (number | bigint)[][]): boolean[] {
    const text = inputIds[0]
      .slice(this.begin)
      .map(Number)
      .filter((id) => id < this.info.eos);
    if (!this.detected && findRepetition(text) != null) this.detected = true;
    return [this.detected];
  }
}

async function load(msg: Extract<ToWorker, { type: 'load' }>) {
  const info = MODELS.find((m) => m.key === msg.model)!;
  const t0 = performance.now();

  // En WebGPU: encoder en fp16 si la tarjeta lo permite, decoder cuantizado a 4 bits.
  // En CPU (wasm): todo cuantizado a 8 bits.
  const dtype =
    msg.device === 'webgpu'
      ? { encoder_model: msg.fp16 ? 'fp16' : 'fp32', decoder_model_merged: 'q4' }
      : { encoder_model: 'q8', decoder_model_merged: 'q8' };

  const progress_callback = (p: any) => {
    if (p.status === 'progress_total') post({ type: 'download', loaded: p.loaded, total: p.total });
  };

  const [m, proc, tok] = await Promise.all([
    WhisperForConditionalGeneration.from_pretrained(info.id, {
      device: msg.device,
      dtype: dtype as any,
      progress_callback,
    }),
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
  await transcribeChunk(new Float32Array(SAMPLE_RATE), 0, false);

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

/** Mediciones por tramo, para entender dónde se va el tiempo. */
let timings: { audioS: number; tokens: number; tries: number; firstStepMs: number; totalMs: number }[] = [];

const MAX_NEW_TOKENS = 440; // El decoder admite 448 tokens en total.
const INIT_TOKENS = 3; // <|startoftranscript|> <|es|> <|transcribe|>

/**
 * Temperaturas para reintentar un tramo cuando el modelo se queda repitiendo.
 * Con 0 elige siempre la palabra más probable; con más, elige con algo de azar,
 * lo que suele sacarlo del bucle. Es lo mismo que hace la versión original de Whisper.
 */
const TEMPERATURES = [0, 0.4, 0.8];

interface Attempt {
  generated: number[];
  probs: (number | null)[];
  repeated: boolean;
}

async function generateOnce(
  inputFeatures: Tensor,
  temperature: number,
  onStep: (ids: bigint[]) => void,
): Promise<Attempt> {
  const info = tokenInfo!;
  const capture = new ConfidenceCapture(temperature || 1, onStep);
  const repetition = new RepetitionStop(INIT_TOKENS, info);

  // max_new_tokens evita el bucle interno de Transformers.js que vuelve a generar
  // partes del tramo: ese bucle descartaría tokens y desordenaría las probabilidades.
  // Los tramos ya miden menos de 30 s, así que no hace falta.
  const output = (await model!.generate({
    inputs: inputFeatures,
    language: 'spanish',
    task: 'transcribe',
    return_timestamps: true,
    max_new_tokens: MAX_NEW_TOKENS,
    ...(temperature > 0 ? { do_sample: true, temperature, top_k: 50 } : { do_sample: false }),
    logits_processor: new CaptureLast(capture),
    stopping_criteria: [repetition],
  } as any)) as Tensor;

  const all = (output.tolist() as bigint[][])[0].map(Number);
  capture.finish(all[all.length - 1]);
  let generated = all.slice(INIT_TOKENS);
  let probs: (number | null)[] =
    capture.probs.length === generated.length ? capture.probs : generated.map(() => null);

  // Si el modelo se quedó repitiendo, se corta justo donde empezó la repetición.
  const textIdx = generated.map((id, i) => (id < info.eos ? i : -1)).filter((i) => i >= 0);
  const rep = findRepetition(textIdx.map((i) => generated[i]));
  const hitLimit = generated.length >= MAX_NEW_TOKENS && generated.at(-1) !== info.eos;
  if (rep != null && rep < textIdx.length) {
    generated = generated.slice(0, textIdx[rep]);
    probs = probs.slice(0, textIdx[rep]);
  }
  return { generated, probs, repeated: rep != null || hitLimit };
}

async function transcribeChunk(audio: Float32Array, offset: number, report = true): Promise<ChunkResult> {
  const info = tokenInfo!;
  const tStart = performance.now();
  let firstStepMs = 0;
  // Cada vez que el modelo escribe una marca de tiempo sabemos hasta dónde llegó.
  // Se avisa a la página como mucho cuatro veces por segundo.
  let seconds = offset;
  let lastPost = 0;
  const onStep = (ids: bigint[]) => {
    if (!firstStepMs) firstStepMs = performance.now() - tStart;
    if (!report) return;
    const last = Number(ids[ids.length - 1]);
    if (last >= info.timestampBegin) seconds = offset + (last - info.timestampBegin) * 0.02;
    const now = performance.now();
    if (now - lastPost < 250) return;
    lastPost = now;
    const text = info.decode(ids.map(Number).filter((id) => id < info.eos).slice(-60));
    post({ type: 'live', seconds, doneWork: workUntil(seconds), text });
  };

  const { input_features } = await processor!(audio);
  let best: Attempt | null = null;
  let tries = 0;
  for (const temperature of TEMPERATURES) {
    tries++;
    const attempt = await generateOnce(input_features, temperature, onStep);
    const textCount = (a: Attempt) => a.generated.filter((id) => id < info.eos).length;
    if (!best || textCount(attempt) > textCount(best)) best = attempt;
    if (!attempt.repeated) {
      best = attempt;
      break;
    }
    if (report) console.warn(`Tramo en ${offset.toFixed(1)} s: el modelo se repitió, reintentando.`);
  }
  const { generated, probs, repeated } = best!;

  const segments = cleanSegments(tokensToSegments(generated, probs, offset, info));
  const duration = audio.length / SAMPLE_RATE;
  const lastTs = [...generated].reverse().find((id) => id >= info.timestampBegin);
  const lastTime = lastTs != null ? (lastTs - info.timestampBegin) * 0.02 : 0;
  for (const s of segments) if (Number.isNaN(s.end)) s.end = offset + duration;

  timings.push({
    audioS: Math.round(duration * 10) / 10,
    tokens: generated.length,
    tries,
    firstStepMs: Math.round(firstStepMs),
    totalMs: Math.round(performance.now() - tStart),
  });

  return { segments, lastTime, repeated };
}

async function transcribe(audio: Float32Array) {
  const t0 = performance.now();
  timings = [];
  const totalSeconds = audio.length / SAMPLE_RATE;
  const { chunks, speechLevel } = splitAtPauses(audio);

  const voiced = chunks.filter((c) => !c.silent).map((c) => [c.start / SAMPLE_RATE, c.end / SAMPLE_RATE]);
  const totalWork = voiced.reduce((n, [a, b]) => n + (b - a), 0);
  workUntil = (t) => voiced.reduce((n, [a, b]) => n + Math.max(0, Math.min(b, t) - a), 0);

  const queue: Chunk[] = [...chunks];
  while (queue.length > 0) {
    const chunk = queue.shift()!;
    const offset = chunk.start / SAMPLE_RATE;
    let segments: Segment[] = [];

    if (!chunk.silent && chunk.end - chunk.start >= SAMPLE_RATE / 2) {
      const piece = audio.subarray(chunk.start, chunk.end);
      const result = await transcribeChunk(piece, offset);
      segments = result.segments;

      if (result.repeated) {
        const note = 'Aquí el modelo se trabó y puede faltar texto. Conviene escuchar este tramo.';
        if (segments.length > 0) segments[segments.length - 1].warning = note;
        else segments = [{ start: offset, end: chunk.end / SAMPLE_RATE, words: [], warning: note }];
      }
      {
        // A veces Whisper termina antes de tiempo y se salta el final del tramo.
        // Si después de la última marca queda voz, se transcribe ese resto aparte.
        const restStart = chunk.start + Math.round(result.lastTime * SAMPLE_RATE);
        const restSeconds = (chunk.end - restStart) / SAMPLE_RATE;
        if (result.lastTime > 1 && restSeconds > 2) {
          const rest = audio.subarray(restStart, chunk.end);
          if (hasSpeech(rest, speechLevel)) {
            queue.unshift({ start: restStart, end: chunk.end, silent: false });
            const cut = offset + result.lastTime;
            segments = segments.filter((s) => s.start < cut);
            for (const s of segments) s.end = Math.min(s.end, cut);
          }
        }
      }
    }

    const doneSeconds = queue.length > 0 ? queue[0].start / SAMPLE_RATE : totalSeconds;
    post({
      type: 'progress',
      doneSeconds,
      totalSeconds,
      doneWork: workUntil(doneSeconds),
      totalWork,
      segments,
    });
  }

  post({ type: 'done', ms: performance.now() - t0, timings });
}

self.onmessage = async (e: MessageEvent<ToWorker>) => {
  try {
    if (e.data.type === 'load') await load(e.data);
    else if (e.data.type === 'transcribe') await transcribe(e.data.audio);
  } catch (err) {
    console.error(err);
    post({ type: 'error', message: err instanceof Error ? err.message : String(err) });
  }
};
