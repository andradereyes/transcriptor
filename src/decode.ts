/**
 * Decodificación por pedazos para archivos MP4 (m4a, mp4, mov): se saca solo la pista de
 * audio con mp4box, se decodifica de a poco con WebCodecs (el decodificador del sistema)
 * y cada pedazo se pasa enseguida a un canal y 16 kHz.
 *
 * decodeAudioData (lo de siempre) arma el audio completo sin comprimir, en estéreo y a
 * 44,1 o 48 kHz: una hora son más de 1 GB por un momento, y en un celular eso no cabe.
 * Así, en cambio, la memoria se queda en el archivo comprimido que se va leyendo más el
 * resultado final (115 MB por hora). Un video de 700 MB tampoco se carga entero.
 */
import { SAMPLE_RATE, type Pcm } from './audio';

/** ¿Es un MP4 (m4a, mp4, mov)? Se mira la marca «ftyp» del comienzo, no la extensión. */
export async function isMp4(f: File): Promise<boolean> {
  const head = new Uint8Array(await f.slice(4, 8).arrayBuffer());
  return String.fromCharCode(...head) === 'ftyp';
}

export function canDecodeInPieces(): boolean {
  return typeof AudioDecoder !== 'undefined' && typeof OfflineAudioContext !== 'undefined';
}

/** Si en este tiempo no avanza nada, se da por trabado y se usa el método de siempre. */
const STALL_MS = 20_000;

/**
 * Decodifica un MP4 por pedazos. `onProgress` recibe la fracción decodificada (avance real).
 * Lanza un error si el archivo o el navegador no sirven para este camino.
 */
export async function decodeMp4InPieces(f: File, onProgress: (fraction: number) => void): Promise<Pcm> {
  const { createFile } = await import('mp4box');
  const mp4 = createFile();

  let fail: (err: unknown) => void = () => {};
  const failed = new Promise<never>((_, reject) => (fail = reject));
  failed.catch(() => {});

  // 1. Leer el archivo de a pedazos hasta conocer las pistas. mp4box dice desde dónde
  //    seguir leyendo: así se salta los datos que todavía no necesita.
  type AudioTrackInfo = {
    id: number;
    codec: string;
    timescale: number;
    duration: number;
    nb_samples: number;
    audio?: { sample_rate: number; channel_count: number };
  };
  let track: AudioTrackInfo | null = null;
  mp4.onError = (e: unknown) => fail(new Error(`MP4: ${String(e)}`));
  mp4.onReady = (info: { audioTracks: AudioTrackInfo[] }) => {
    track = info.audioTracks[0] ?? null;
  };

  const CHUNK = 4 * 1024 ** 2;
  let offset = 0;
  /** Lee un pedazo desde `offset` y se lo pasa a mp4box, que dice dónde seguir. */
  const readOne = async () => {
    const buf = (await f.slice(offset, offset + CHUNK).arrayBuffer()) as ArrayBuffer & { fileStart: number };
    buf.fileStart = offset;
    const next = mp4.appendBuffer(buf as never);
    offset = typeof next === 'number' && next > offset ? next : offset + buf.byteLength;
  };
  while (offset < f.size && !track) await readOne();
  if (!track) throw new Error('El archivo no tiene una pista de audio.');
  const t: AudioTrackInfo = track;
  const rate = t.audio?.sample_rate ?? 44100;
  const channels = t.audio?.channel_count ?? 2;
  const seconds = t.duration / t.timescale;

  // 2. Configuración del decodificador: el códec y, para AAC, su «descripción» (esds).
  const trak = mp4.getTrackById(t.id) as unknown as {
    mdia: { minf: { stbl: { stsd: { entries: { esds?: { esd: { descs: { descs: { data: Uint8Array }[] }[] } } }[] } } } };
  };
  const esds = trak.mdia.minf.stbl.stsd.entries[0]?.esds;
  // El AAC agrega unas muestras de relleno al comienzo; la «lista de edición» del archivo
  // dice cuántas saltar (decodeAudioData también las salta). Están en la escala de la pista.
  const elst = (trak as unknown as { edts?: { elst?: { entries?: { media_time?: number }[] } } }).edts?.elst?.entries?.[0];
  let skip = Math.max(0, Math.round(((elst?.media_time ?? 0) * (t.audio?.sample_rate ?? 44100)) / t.timescale));
  const description = esds?.esd?.descs?.[0]?.descs?.[0]?.data;
  const config: AudioDecoderConfig = {
    codec: t.codec,
    sampleRate: rate,
    numberOfChannels: channels,
    ...(description ? { description } : {}),
  };
  const support = await AudioDecoder.isConfigSupported(config);
  if (!support.supported) throw new Error(`Códec no soportado: ${t.codec}`);

  // 3. Salida: se reserva de una vez el largo final (a 16 kHz) y se va llenando.
  const out = new Int16Array(Math.ceil((seconds + 1) * SAMPLE_RATE)) as Pcm;
  let written = 0;
  // Lo decodificado se junta en bloques de ~20 s antes de pasarlo a 16 kHz.
  const BLOCK = rate * 20;
  let pending = new Float32Array(BLOCK);
  let pendingLen = 0;
  let lastActivity = performance.now();

  /** Pasa un bloque a 16 kHz y lo agrega a la salida, en orden. */
  const render = async (block: Float32Array) => {
    if (!block.length) return;
    const ctx = new OfflineAudioContext(1, Math.max(1, Math.round((block.length * SAMPLE_RATE) / rate)), SAMPLE_RATE);
    const buf = ctx.createBuffer(1, block.length, rate);
    buf.copyToChannel(block as Float32Array<ArrayBuffer>, 0);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    src.start();
    const rendered = (await ctx.startRendering()).getChannelData(0);
    for (let i = 0; i < rendered.length && written < out.length; i++) {
      const v = Math.max(-1, Math.min(1, rendered[i]));
      out[written++] = v < 0 ? v * 0x8000 : v * 0x7fff;
    }
    onProgress(Math.min(1, written / SAMPLE_RATE / Math.max(1, seconds)));
  };
  /**
   * Aparta lo acumulado (copia) y lo encola para convertir. Se hace de una vez, sin
   * esperar: el decodificador sigue entregando audio mientras se convierte el bloque.
   */
  let flushing: Promise<void> = Promise.resolve();
  const takeBlock = () => {
    if (!pendingLen) return;
    const block = pending.slice(0, pendingLen);
    pendingLen = 0;
    flushing = flushing.then(() => render(block));
  };

  // Lo que entrega el decodificador se mezcla a un canal y se acumula.
  const decoder = new AudioDecoder({
    output: (data) => {
      lastActivity = performance.now();
      const frames = data.numberOfFrames;
      const mono = new Float32Array(frames);
      const tmp = new Float32Array(frames);
      const nch = data.numberOfChannels;
      for (let c = 0; c < nch; c++) {
        data.copyTo(tmp, { planeIndex: c, format: 'f32-planar' });
        for (let i = 0; i < frames; i++) mono[i] += tmp[i] / nch;
      }
      data.close();
      let piece = mono;
      if (skip > 0) {
        const cut = Math.min(skip, piece.length);
        piece = piece.subarray(cut);
        skip -= cut;
      }
      if (!piece.length) return;
      if (pendingLen + piece.length > pending.length) {
        const bigger = new Float32Array(Math.max(pending.length * 2, pendingLen + piece.length));
        bigger.set(pending.subarray(0, pendingLen));
        pending = bigger;
      }
      pending.set(piece, pendingLen);
      pendingLen += piece.length;
      if (pendingLen >= BLOCK) takeBlock();
    },
    error: (e) => fail(e),
  });
  decoder.configure(config);

  // 4. Las muestras comprimidas llegan por onSamples a medida que se lee el archivo.
  let received = 0;
  mp4.onSamples = (_id, _user, samples) => {
    for (const s of samples) {
      if (!s.data) continue;
      decoder.decode(
        new EncodedAudioChunk({
          type: 'key',
          timestamp: Math.round((s.cts * 1e6) / s.timescale),
          duration: Math.round((s.duration * 1e6) / s.timescale),
          data: s.data,
        }),
      );
    }
    received += samples.length;
    lastActivity = performance.now();
    const last = samples[samples.length - 1];
    if (last) mp4.releaseUsedSamples(t.id, last.number);
  };
  mp4.setExtractionOptions(t.id, null, { nbSamples: 500 });
  mp4.start();
  // Si el índice estaba al final del archivo, el audio quedó atrás: se vuelve a donde empieza.
  const from = mp4.seek(0, true) as { offset?: number } | undefined;
  if (from && typeof from.offset === 'number') offset = from.offset;

  const watchdog = window.setInterval(() => {
    if (performance.now() - lastActivity > STALL_MS) fail(new Error('La decodificación por pedazos se trabó.'));
  }, 2000);

  try {
    const work = (async () => {
      while (offset < f.size && received < t.nb_samples) {
        await readOne();
        // Con muchas muestras esperando, se deja que el decodificador avance.
        while (decoder.decodeQueueSize > 200) await new Promise((r) => setTimeout(r, 5));
      }
      mp4.flush();
      await decoder.flush();
      takeBlock();
      await flushing;
    })();
    await Promise.race([work, failed]);
  } finally {
    clearInterval(watchdog);
    if (decoder.state !== 'closed') decoder.close();
  }
  if (received === 0 || written === 0) throw new Error('No salió audio del archivo.');
  onProgress(1);
  return out.subarray(0, written) as Pcm;
}
