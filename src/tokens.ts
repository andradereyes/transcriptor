import type { Segment, Word } from './types';

export interface TokenInfo {
  /** Primer id de las marcas de tiempo (<|0.00|>). */
  timestampBegin: number;
  /** Fin de texto. Todo id mayor o igual es especial. */
  eos: number;
  /** Texto BPE crudo de cada id. En Whisper, "Ġ" al inicio significa espacio. */
  rawToken: (id: number) => string;
  /** Decodifica una lista de ids a texto normal. */
  decode: (ids: number[]) => string;
}

const HAS_LETTER = /[\p{L}\p{N}]/u;

/**
 * Convierte los tokens generados para un tramo en segmentos con palabras y su confianza.
 * `probs[i]` es la probabilidad del token `ids[i]`, o null si no se pudo capturar.
 * `offset` es el inicio del tramo en segundos.
 */
export function tokensToSegments(
  ids: number[],
  probs: (number | null)[],
  offset: number,
  info: TokenInfo,
): Segment[] {
  const segments: Segment[] = [];
  let current: { start: number; tokens: { id: number; p: number | null }[] } | null = null;

  const close = (end: number) => {
    if (current && current.tokens.length > 0) {
      segments.push({ start: current.start, end, words: groupWords(current.tokens, info) });
    }
    current = null;
  };

  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    if (id >= info.timestampBegin) {
      const t = offset + (id - info.timestampBegin) * 0.02;
      if (current && current.tokens.length > 0) close(t);
      else if (!current) current = { start: t, tokens: [] };
      else current.start = t;
      continue;
    }
    if (id >= info.eos) continue; // otros tokens especiales
    if (!current) current = { start: segments.at(-1)?.end ?? offset, tokens: [] };
    current.tokens.push({ id, p: probs[i] });
  }
  // Texto sin marca de cierre: termina donde termina el tramo (se ajusta afuera).
  if (current) close(Number.NaN);
  return segments;
}

function groupWords(tokens: { id: number; p: number | null }[], info: TokenInfo): Word[] {
  // 1. Agrupar tokens: una palabra nueva empieza cuando el token trae espacio inicial.
  const groups: { id: number; p: number | null }[][] = [];
  for (const t of tokens) {
    const raw = info.rawToken(t.id);
    if (groups.length === 0 || raw.startsWith('Ġ')) groups.push([t]);
    else groups[groups.length - 1].push(t);
  }

  const words: Word[] = [];
  let pendingPrefix = '';
  for (const g of groups) {
    const text = info.decode(g.map((t) => t.id));
    // Signos sueltos como " ¿" se pegan a la palabra siguiente.
    if (!HAS_LETTER.test(text)) {
      if (/^\s*[¿¡«("']+$/.test(text)) {
        pendingPrefix += text;
        continue;
      }
      if (words.length > 0) {
        words[words.length - 1].text += text;
        continue;
      }
    }
    // La confianza de la palabra es la del token menos seguro, sin contar la
    // puntuación (el modelo casi siempre duda de las comas y eso no es un error).
    let p = 1;
    for (const t of g) {
      if (t.p == null) continue;
      // Se revisa el token crudo: un token que es solo un byte de una "ó" se ve
      // como letra ahí, pero decodificado solo sería un carácter inválido.
      if (!HAS_LETTER.test(info.rawToken(t.id).replace(/^Ġ/, ''))) continue;
      p = Math.min(p, t.p);
    }
    let full = text;
    if (pendingPrefix) {
      full = pendingPrefix + text.replace(/^\s+/, '');
      pendingPrefix = '';
    }
    words.push({ text: full, p });
  }
  if (pendingPrefix) words.push({ text: pendingPrefix, p: 1 });
  return words;
}

/**
 * Busca si el final de `tokens` es un mismo patrón repetido muchas veces, como
 * ". . . . ." o "gracias gracias gracias". Es la forma típica en que Whisper se
 * queda pegado con ruido o silencio. Devuelve dónde empieza la repetición (dejando
 * una sola copia del patrón) o null si no hay.
 */
export function findRepetition(tokens: number[]): number | null {
  const n = tokens.length;
  for (let period = 1; period <= 8; period++) {
    const copies = period === 1 ? 10 : 5;
    if (n < period * copies) continue;
    let ok = true;
    for (let i = n - period * copies; i < n - period && ok; i++) {
      if (tokens[i] !== tokens[i + period]) ok = false;
    }
    if (!ok) continue;
    let start = n - period * copies;
    while (start > 0 && tokens[start - 1] === tokens[start - 1 + period]) start--;
    return start + period;
  }
  return null;
}

/** Quita filas de signos repetidos ("......", "?????") que a veces deja el modelo. */
export function cleanSegments(segments: Segment[]): Segment[] {
  for (const s of segments) {
    s.words = s.words
      .map((w) => ({ ...w, text: w.text.replace(/([.,;:!?¡¿…-])\1{3,}/g, '$1') }))
      .filter((w) => /[\p{L}\p{N}]/u.test(w.text) || w.text.trim().length <= 3);
  }
  return segments.filter((s) => s.words.some((w) => /[\p{L}\p{N}]/u.test(w.text)));
}
