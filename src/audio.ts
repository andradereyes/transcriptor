export const SAMPLE_RATE = 16000;

/**
 * Decodifica un archivo de audio o video a 16 kHz mono, que es lo que espera Whisper.
 * Chrome decodifica primero a la frecuencia original y después convierte, así que un
 * audio de una hora puede ocupar más de 1 GB de memoria por un momento.
 */
export async function decodeAudio(buffer: ArrayBuffer): Promise<Float32Array> {
  const ctx = new AudioContext({ sampleRate: SAMPLE_RATE });
  try {
    const decoded = await ctx.decodeAudioData(buffer);
    if (decoded.numberOfChannels === 1) return decoded.getChannelData(0);
    const out = new Float32Array(decoded.length);
    for (let c = 0; c < decoded.numberOfChannels; c++) {
      const data = decoded.getChannelData(c);
      for (let i = 0; i < out.length; i++) out[i] += data[i];
    }
    const n = decoded.numberOfChannels;
    for (let i = 0; i < out.length; i++) out[i] /= n;
    return out;
  } finally {
    void ctx.close();
  }
}

/** Lee el archivo completo avisando el avance (0 a 1). Con archivos grandes tarda unos segundos. */
export async function readFile(file: File, onProgress: (fraction: number) => void): Promise<ArrayBuffer> {
  const out = new Uint8Array(file.size);
  const reader = file.stream().getReader();
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out.set(value, loaded);
    loaded += value.length;
    onProgress(file.size ? loaded / file.size : 1);
  }
  return out.buffer;
}

export interface Chunk {
  /** Posición en muestras. */
  start: number;
  end: number;
  /** El tramo no tiene voz y no vale la pena mandarlo al modelo. */
  silent: boolean;
}

const FRAME = 320; // 20 ms
const MAX_CHUNK_S = 29.5; // Whisper procesa 30 s; dejamos un margen.
const MIN_CUT_S = 18; // Desde aquí buscamos una pausa para cortar.

/** Audio en muestras de 16 bits: la mitad de memoria que en Float32 (ver toPcm). */
export type Pcm = Int16Array<ArrayBuffer>;

/**
 * Pasa el audio decodificado a 16 bits. Se guarda así mientras se transcribe: un audio
 * de una hora ocupa 115 MB en vez de 230 MB, lo que importa en iPad y celulares. Para
 * Whisper la diferencia de calidad no se nota.
 */
export function toPcm(audio: Float32Array): Pcm {
  const pcm = new Int16Array(audio.length);
  for (let i = 0; i < audio.length; i++) {
    const s = Math.max(-1, Math.min(1, audio[i]));
    pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return pcm;
}

/** Un pedazo del audio en Float32, que es lo que recibe el modelo. */
export function toFloat(pcm: Pcm): Float32Array {
  const out = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) out[i] = pcm[i] / 32768;
  return out;
}

/** Energía en decibeles de cada cuadro de 20 ms. */
function frameEnergies(audio: Float32Array | Pcm): Float32Array {
  const scale = audio instanceof Int16Array ? 1 / 32768 : 1;
  const n = Math.floor(audio.length / FRAME);
  const db = new Float32Array(n);
  for (let f = 0; f < n; f++) {
    let sum = 0;
    const o = f * FRAME;
    for (let i = 0; i < FRAME; i++) {
      const v = audio[o + i] * scale;
      sum += v * v;
    }
    db[f] = 10 * Math.log10(sum / FRAME + 1e-10);
  }
  return db;
}

function percentile(values: Float32Array, q: number): number {
  const sorted = Float32Array.from(values).sort();
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? -100;
}

/**
 * Corta el audio en tramos de menos de 30 s. Cada corte se hace en el punto más
 * silencioso entre los 18 y los 29,5 s del tramo, así no quedan palabras partidas
 * y no hace falta solapar tramos.
 */
export function splitAtPauses(audio: Float32Array | Pcm): { chunks: Chunk[]; speechLevel: number } {
  const db = frameEnergies(audio);
  const total = audio.length;
  if (db.length === 0) return { chunks: [], speechLevel: 0 };

  // Piso de ruido: el 10 % más silencioso del audio.
  const floor = percentile(db, 0.1);
  const speechLevel = floor + 12;

  // Energía suavizada en 100 ms para no cortar en el hueco de una consonante.
  const smooth = new Float32Array(db.length);
  for (let f = 0; f < db.length; f++) {
    let s = 0;
    let c = 0;
    for (let k = f - 2; k <= f + 2; k++) {
      if (k >= 0 && k < db.length) {
        s += db[k];
        c++;
      }
    }
    smooth[f] = s / c;
  }

  const chunks: Chunk[] = [];
  let start = 0;
  while (start < total) {
    let end: number;
    if (total - start <= MAX_CHUNK_S * SAMPLE_RATE) {
      end = total;
    } else {
      const from = Math.floor((start + MIN_CUT_S * SAMPLE_RATE) / FRAME);
      const to = Math.floor((start + MAX_CHUNK_S * SAMPLE_RATE) / FRAME);
      let best = to;
      for (let f = from; f <= to && f < smooth.length; f++) {
        if (smooth[f] < smooth[best]) best = f;
      }
      end = best * FRAME + FRAME / 2;
    }

    // Un tramo es silencio si casi ningún cuadro supera el nivel de voz.
    const f0 = Math.floor(start / FRAME);
    const f1 = Math.max(f0 + 1, Math.floor(end / FRAME));
    let loud = 0;
    for (let f = f0; f < f1 && f < db.length; f++) if (db[f] > speechLevel) loud++;
    const silent = loud < 0.03 * (f1 - f0);

    chunks.push({ start, end, silent });
    start = end;
  }
  return { chunks, speechLevel };
}

/** Indica si un fragmento tiene voz, con el nivel calculado por splitAtPauses. */
export function hasSpeech(audio: Float32Array | Pcm, speechLevel: number): boolean {
  const db = frameEnergies(audio);
  let loud = 0;
  for (const v of db) if (v > speechLevel) loud++;
  return db.length > 0 && loud >= 0.03 * db.length;
}

/**
 * Convierte el audio decodificado a un WAV (16 kHz, mono, 16 bits) para reproducirlo.
 *
 * Se reproduce esto y no el archivo original porque Chrome salta de forma imprecisa en
 * los MP3 de tasa variable (los más comunes): en un audio largo puede quedar varios
 * segundos corrido respecto del texto. En un WAV cada instante está en una posición
 * exacta del archivo. Ocupa unos 115 MB por hora de audio.
 */
export function toWav(pcm: Pcm, sampleRate = SAMPLE_RATE): Blob {
  const header = new ArrayBuffer(44);
  const v = new DataView(header);
  const bytes = pcm.length * 2;
  const text = (o: number, s: string) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  text(0, 'RIFF');
  v.setUint32(4, 36 + bytes, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  text(36, 'data');
  v.setUint32(40, bytes, true);
  return new Blob([header, pcm], { type: 'audio/wav' });
}
