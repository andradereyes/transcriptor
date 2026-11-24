/**
 * «Llevar a otro equipo»: un archivo .transcripcion con el texto, las correcciones y lo
 * que falta, más una copia comprimida del audio (solo la voz que usa el modelo: MP3 de
 * 32 kbps, un canal, 16 kHz, unos 14 MB por hora). Así un video de 700 MB se lleva en
 * un archivo chico, por WhatsApp, AirDrop o correo, sin pasar por ningún servidor.
 */
import { SAMPLE_RATE, toFloat, type Pcm } from './audio';
import { unzip, zip } from './export';
import type { Saved } from './history';

const DATA = 'transcripcion.json';
const AUDIO = 'audio.mp3';
export const BUNDLE_EXT = '.transcripcion';

/** Comprime el audio a MP3, de a pedazos para no congelar la página. */
export async function encodeMp3(pcm: Pcm, onProgress: (fraction: number) => void): Promise<Uint8Array> {
  const [{ createEncoder }, { default: wasmUrl }] = await Promise.all([
    import('wasm-media-encoders'),
    // (la ruta «wasm/mp3.wasm» del paquete está mal declarada; «wasm/mp3» apunta al mismo archivo)
    import('wasm-media-encoders/wasm/mp3?url'),
  ]);
  const encoder = await createEncoder('audio/mpeg', wasmUrl);
  encoder.configure({ sampleRate: SAMPLE_RATE, channels: 1, bitrate: 32, outputSampleRate: SAMPLE_RATE });
  const parts: Uint8Array[] = [];
  const step = SAMPLE_RATE * 20; // 20 s por vez
  for (let i = 0; i < pcm.length; i += step) {
    parts.push(encoder.encode([toFloat(pcm.subarray(i, i + step))]).slice());
    onProgress(Math.min(1, (i + step) / pcm.length));
    await new Promise((r) => setTimeout(r));
  }
  parts.push(encoder.finalize().slice());
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

export function makeBundle(item: Saved, mp3: Uint8Array | null): Blob {
  const files: [string, string | Uint8Array][] = [[DATA, JSON.stringify({ formato: 1, ...item })]];
  if (mp3) files.push([AUDIO, mp3]);
  return new Blob([zip(files)], { type: 'application/octet-stream' });
}

export function isBundle(f: File): boolean {
  return f.name.toLowerCase().endsWith(BUNDLE_EXT);
}

/** Lee un archivo .transcripcion: la transcripción y, si viene, el audio. */
export async function readBundle(f: File): Promise<{ item: Saved; audio: File | null }> {
  const files = unzip(new Uint8Array(await f.arrayBuffer()));
  const data = files.get(DATA);
  if (!data) throw new Error('No es un archivo de Transcriptor.');
  const item = JSON.parse(new TextDecoder().decode(data)) as Saved & { formato?: number };
  if (!item.id || !Array.isArray(item.segments)) throw new Error('El archivo de transcripción está dañado.');
  delete item.formato;
  const mp3 = files.get(AUDIO);
  const base = item.name.replace(/\.[^.]+$/, '');
  const audio = mp3 ? new File([mp3.slice()], `${base}.mp3`, { type: 'audio/mpeg' }) : null;
  return { item, audio };
}
