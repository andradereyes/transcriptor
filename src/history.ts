/**
 * Historial de transcripciones, guardado en el navegador (IndexedDB): el texto con sus
 * correcciones y, aparte, el archivo de audio original (comprimido, como se eligió), para
 * poder escucharlo al volver a abrir. El audio se guarda solo para las más recientes.
 */

export interface SavedWord {
  text: string;
  p: number;
  /** Corregida a mano. */
  edited?: boolean;
  /** Revisada (ya no se marca como dudosa). */
  checked?: boolean;
}

export interface SavedSegment {
  start: number;
  end: number;
  words: SavedWord[];
  warning?: string;
}

export interface Saved {
  id: string;
  name: string;
  size: number;
  duration: number;
  /** Última modificación (ms). */
  date: number;
  words: number;
  covered: { from: number; to: number }[];
  segments: SavedSegment[];
  /**
   * `working`: se estaba transcribiendo (si la página se cerró así, quedó a medias).
   * `stopped`: se detuvo (o falló) antes de terminar el tramo. `done`: terminó.
   */
  status?: 'working' | 'stopped' | 'done';
  /** Desde dónde seguir (segundos) y el tramo que se estaba transcribiendo. */
  resumeAt?: number;
  jobStart?: number;
  jobEnd?: number;
  /** Modelo con que se transcribió. */
  model?: string;
}

/** Cuántas transcripciones se guardan; las más antiguas se borran. */
const MAX = 30;
/** Para cuántas de las más recientes se guarda también el audio, y cuánto pueden ocupar. */
const MAX_AUDIOS = 8;
const MAX_AUDIO_BYTES = 1.5 * 1024 ** 3;

let dbPromise: Promise<IDBDatabase> | null = null;

function db(): Promise<IDBDatabase> {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open('transcriptor', 2);
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains('historial')) d.createObjectStore('historial', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('audios')) d.createObjectStore('audios', { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function request<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
  storeName = 'historial',
): Promise<T> {
  return db().then(
    (d) =>
      new Promise<T>((resolve, reject) => {
        const req = run(d.transaction(storeName, mode).objectStore(storeName));
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      }),
  );
}

/** Todas, de la más reciente a la más antigua. */
export async function listSaved(): Promise<Saved[]> {
  try {
    const all = await request<Saved[]>('readonly', (s) => s.getAll());
    return all.sort((a, b) => b.date - a.date);
  } catch {
    return [];
  }
}

export async function putSaved(item: Saved) {
  await request('readwrite', (s) => s.put(item));
  const all = await listSaved();
  for (const old of all.slice(MAX)) await deleteSaved(old.id);
}

export async function deleteSaved(id: string) {
  await request('readwrite', (s) => s.delete(id));
  await request('readwrite', (s) => s.delete(id), 'audios').catch(() => {});
}

/** Guarda el archivo de audio de una transcripción y libera el de las más antiguas. */
export async function putAudio(id: string, file: File) {
  // Pide que el navegador no borre estos datos por su cuenta cuando le falta espacio.
  void navigator.storage?.persist?.().catch(() => {});
  await request('readwrite', (s) => s.put({ id, file, size: file.size }), 'audios');
  const order = (await listSaved()).map((s) => s.id);
  const audios = (await request<{ id: string; size: number }[]>('readonly', (s) => s.getAll(), 'audios')).sort(
    (a, b) => (order.indexOf(a.id) + 1 || 1e9) - (order.indexOf(b.id) + 1 || 1e9),
  );
  let total = 0;
  for (const [i, a] of audios.entries()) {
    total += a.size;
    if (a.id !== id && (i >= MAX_AUDIOS || total > MAX_AUDIO_BYTES)) {
      await request('readwrite', (s) => s.delete(a.id), 'audios');
    }
  }
}

export async function getAudio(id: string): Promise<File | null> {
  try {
    const rec = await request<{ file: File } | undefined>('readonly', (s) => s.get(id), 'audios');
    return rec?.file ?? null;
  } catch {
    return null;
  }
}
