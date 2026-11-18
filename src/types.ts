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
  note: string;
}

export const MODELS: ModelInfo[] = [
  {
    key: 'turbo',
    id: 'onnx-community/whisper-large-v3-turbo',
    name: 'Grande',
    size: '~1,4 GB',
    note: 'La mejor precisión. Necesita una tarjeta gráfica razonable.',
  },
  {
    key: 'small',
    id: 'onnx-community/whisper-small',
    name: 'Mediano',
    size: '~300 MB',
    note: 'Para computadores sin tarjeta dedicada. Más errores.',
  },
  {
    key: 'base',
    id: 'onnx-community/whisper-base',
    name: 'Pequeño',
    size: '~100 MB',
    note: 'Solo para probar. Comete bastantes errores.',
  },
];

export type ToWorker =
  | { type: 'load'; model: ModelKey; device: 'webgpu' | 'wasm'; fp16: boolean }
  | { type: 'transcribe'; audio: Float32Array };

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
  /** Avance dentro del tramo actual: hasta dónde llegó el modelo y el texto que lleva. */
  | { type: 'live'; seconds: number; doneWork: number; text: string }
  | {
      type: 'done';
      ms: number;
      /** Por tramo: segundos de audio, tokens generados, ms hasta el primer token y ms en total. */
      timings: { audioS: number; tokens: number; tries: number; firstStepMs: number; totalMs: number }[];
    }
  | { type: 'error'; message: string };
