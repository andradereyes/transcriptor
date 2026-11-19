/**
 * Historial de transcripciones, guardado en el navegador (IndexedDB). Se guarda el texto
 * con sus correcciones, no el audio: un audio de una hora pesaría cientos de MB.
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
}

/** Cuántas transcripciones se guardan; las más antiguas se borran. */
const MAX = 30;

let dbPromise: Promise<IDBDatabase> | null = null;

function db(): Promise<IDBDatabase> {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open('transcriptor', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('historial', { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function request<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return db().then(
    (d) =>
      new Promise<T>((resolve, reject) => {
        const req = run(d.transaction('historial', mode).objectStore('historial'));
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
}
