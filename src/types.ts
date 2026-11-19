export interface Word {
  /** Texto de la palabra, con su espacio inicial si lo tiene. */
  text: string;
  /** Probabilidad que el modelo le dio a la palabra (0 a 1). */
  p: number;
}

export interface Segment {
  /** Segundos desde el inicio del audio. */
  start: number;
  end: number;
  words: Word[];
  /** Aviso si el tramo parece problemático (por ejemplo, texto repetido). */
  warning?: string;
}

export type ModelKey = 'turbo' | 'small' | 'base';

export interface ModelInfo {
  key: ModelKey;
  id: string;
  name: string;
  size: string;
  /** Frase corta que se muestra mientras el modelo no está descargado. */
  hint: string;
}

export const MODELS: ModelInfo[] = [
  { key: 'turbo', id: 'onnx-community/whisper-large-v3-turbo', name: 'Preciso', size: '1,4 GB', hint: 'El mejor resultado' },
  { key: 'small', id: 'onnx-community/whisper-small', name: 'Equilibrado', size: '300 MB', hint: 'Más rápido' },
  { key: 'base', id: 'onnx-community/whisper-base', name: 'Rápido', size: '100 MB', hint: 'El más liviano' },
];

export type ToWorker =
  /** `ios`: iPhone o iPad, que necesitan una copia del motor con menos memoria reservada. */
  /** `threads`: hilos del procesador para el modelo en CPU (solo si la página está aislada). */
  | { type: 'load'; model: ModelKey; device: 'webgpu' | 'wasm'; fp16: boolean; ios: boolean; threads: number }
  /**
   * Transcribe el tramo entre `start` y `end` (segundos). `audio` va la primera vez;
   * para seguir después de detener, el worker usa el audio que ya tiene.
   */
  /** `audio`: muestras de 16 bits a 16 kHz (ver toPcm en audio.ts). */
  | { type: 'transcribe'; audio: Int16Array<ArrayBuffer> | null; batch: number; start: number; end: number }
  | { type: 'pause' }
  | { type: 'resume' }
  | { type: 'stop' };

export type FromWorker =
  | { type: 'status'; text: string }
  | { type: 'download'; loaded: number; total: number }
  | { type: 'ready'; loadMs: number }
  /**
   * doneWork y totalWork cuentan solo los segundos con voz, que son los que toman tiempo.
   * Sirven para calcular cuánto falta sin que los silencios (que se saltan) engañen el cálculo.
   */
  | {
      type: 'progress';
      doneSeconds: number;
      totalSeconds: number;
      doneWork: number;
      totalWork: number;
      segments: Segment[];
    }
  /** Avance dentro del tramo actual: hasta dónde llegó el modelo. */
  /** `upTo`: fin del tramo que se está procesando; el avance mostrado no pasa de ahí. */
  | { type: 'live'; seconds: number; doneWork: number; upTo: number; totalWork: number }
  | {
      type: 'done';
      ms: number;
      /** Si se detuvo antes del final: el segundo desde donde se puede seguir. */
      stoppedAt: number | null;
      /** Por lote: segundos de audio, tokens generados, ms hasta el primer token y ms en total. */
      timings: { audioS: number; tokens: number; tries: number; firstStepMs: number; totalMs: number }[];
    }
  | { type: 'error'; message: string };
