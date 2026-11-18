/// <reference lib="webworker" />
import {
  AutoProcessor,
  AutoTokenizer,
  LogitsProcessor,
  LogitsProcessorList,
  WhisperForConditionalGeneration,
  env,
  type PreTrainedTokenizer,
  type Processor,
  type Tensor,
} from '@huggingface/transformers';
import { SAMPLE_RATE, hasSpeech, splitAtPauses, type Chunk } from './audio';
import { tokensToSegments, type TokenInfo } from './tokens';
import { MODELS, type FromWorker, type Segment, type ToWorker } from './types';

env.allowLocalModels = false;

const post = (msg: FromWorker) => self.postMessage(msg);

let model: WhisperForConditionalGeneration | null = null;
let processor: Processor | null = null;
let tokenizer: PreTrainedTokenizer | null = null;
let tokenInfo: TokenInfo | null = null;

/**
 * Guarda, en cada paso de la generación, el token elegido y su probabilidad.
 * Tiene que correr después de todos los demás procesadores (en particular el de
 * marcas de tiempo), porque ellos modifican los logits antes de elegir el token.
 */
class ConfidenceCapture extends LogitsProcessor {
  steps: { id: number; p: number }[] = [];

  constructor(private onStep?: (inputIds: bigint[], chosen: number) => void) {
    super();
  }

  _call(inputIds: bigint[][], logits: Tensor): Tensor {
    const data = logits.data as Float32Array;
    let max = -Infinity;
    let arg = 0;
    for (let i = 0; i < data.length; i++) {
      if (data[i] > max) {
        max = data[i];
        arg = i;
      }
    }
    let sum = 0;
    for (let i = 0; i < data.length; i++) sum += Math.exp(data[i] - max);
    this.steps.push({ id: arg, p: 1 / sum });
    this.onStep?.(inputIds[0], arg);
    return logits;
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
    decode: (ids) => tok.decode(ids, { skip_special_tokens: true }),
  };

  // Una pasada corta en silencio: la tarjeta gráfica compila sus programas la primera vez.
  await transcribeChunk(new Float32Array(SAMPLE_RATE), 0, false);

  post({ type: 'ready', loadMs: performance.now() - t0 });
}

interface ChunkResult {
  segments: Segment[];
  /** Último instante (en segundos, relativo al tramo) que el modelo marcó. */
  lastTime: number;
  hitLimit: boolean;
}

/** Mediciones por tramo, para entender dónde se va el tiempo. */
let timings: { audioS: number; tokens: number; firstStepMs: number; totalMs: number }[] = [];

const MAX_NEW_TOKENS = 440; // El decoder admite 448 tokens en total.

async function transcribeChunk(audio: Float32Array, offset: number, report = true): Promise<ChunkResult> {
  const info = tokenInfo!;
  // Cada vez que el modelo escribe una marca de tiempo sabemos hasta dónde llegó.
  // Se avisa a la página como mucho cuatro veces por segundo.
  let seconds = offset;
  let lastPost = 0;
  const tStart = performance.now();
  let firstStepMs = 0;
  const onStep = (ids: bigint[], chosen: number) => {
    if (!firstStepMs) firstStepMs = performance.now() - tStart;
    if (!report) return;
    if (chosen >= info.timestampBegin) seconds = offset + (chosen - info.timestampBegin) * 0.02;
    const now = performance.now();
    if (now - lastPost < 250) return;
    lastPost = now;
    const text = info.decode(ids.map(Number).filter((id) => id < info.eos).slice(-60));
    post({ type: 'live', seconds, text });
  };
  const capture = new ConfidenceCapture(onStep);
  const { input_features } = await processor!(audio);

  // max_new_tokens evita el bucle interno de Transformers.js que vuelve a generar
  // partes del tramo: ese bucle descartaría tokens y desordenaría las probabilidades.
  // Los tramos ya miden menos de 30 s, así que no hace falta.
  const output = (await model!.generate({
    inputs: input_features,
    language: 'spanish',
    task: 'transcribe',
    return_timestamps: true,
    max_new_tokens: MAX_NEW_TOKENS,
    logits_processor: new CaptureLast(capture),
  } as any)) as Tensor;

  const all = (output.tolist() as bigint[][])[0].map(Number);
  const generated = all.slice(all.length - capture.steps.length);
  const probs = generated.map((id, i) => (capture.steps[i]?.id === id ? capture.steps[i].p : null));

  const segments = tokensToSegments(generated, probs, offset, info);
  const duration = audio.length / SAMPLE_RATE;
  const lastTs = [...generated].reverse().find((id) => id >= info.timestampBegin);
  const lastTime = lastTs != null ? (lastTs - info.timestampBegin) * 0.02 : 0;
  for (const s of segments) if (Number.isNaN(s.end)) s.end = offset + duration;

  timings.push({
    audioS: Math.round(duration * 10) / 10,
    tokens: generated.length,
    firstStepMs: Math.round(firstStepMs),
    totalMs: Math.round(performance.now() - tStart),
  });

  return {
    segments,
    lastTime,
    hitLimit: generated.length >= MAX_NEW_TOKENS && generated.at(-1) !== info.eos,
  };
}

async function transcribe(audio: Float32Array) {
  const t0 = performance.now();
  timings = [];
  const totalSeconds = audio.length / SAMPLE_RATE;
  const { chunks, speechLevel } = splitAtPauses(audio);

  const queue: Chunk[] = [...chunks];
  while (queue.length > 0) {
    const chunk = queue.shift()!;
    const offset = chunk.start / SAMPLE_RATE;
    let segments: Segment[] = [];

    if (!chunk.silent && chunk.end - chunk.start >= SAMPLE_RATE / 2) {
      const piece = audio.subarray(chunk.start, chunk.end);
      const result = await transcribeChunk(piece, offset);
      segments = result.segments;

      if (result.hitLimit) {
        for (const s of segments) s.warning = 'Este tramo puede tener texto repetido. Conviene escucharlo.';
      } else {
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
    post({ type: 'progress', doneSeconds, totalSeconds, segments });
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
