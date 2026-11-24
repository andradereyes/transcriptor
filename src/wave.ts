/**
 * Forma de onda del audio dibujada en un canvas. Sin animaciones: el fondo animado
 * del panel está en bg.ts y se ve solo mientras no se muestra la onda.
 * - Antes de transcribir: arrastrar sobre ella elige un tramo.
 * - Mientras transcribe y al terminar: clic para escuchar desde ahí, acercar (zoom) y mover.
 * Bajo la onda hay una franja con las palabras dudosas.
 */

/** Valores por segundo que se guardan del audio. Alcanza para acercarse a unos pocos segundos. */
export const PEAKS_PER_SECOND = 50;

/**
 * Calcula el volumen (0 a 1) del audio, `PEAKS_PER_SECOND` valores por segundo.
 * Se usa el volumen medio (RMS) de cada trocito, no el pico, para que se noten las
 * pausas y las partes suaves aunque la onda muestre una hora entera.
 */
export function computePeaks(audio: Float32Array | Int16Array, sampleRate = 16000): Float32Array {
  const n = Math.max(1, Math.ceil((audio.length / sampleRate) * PEAKS_PER_SECOND));
  const out = new Float32Array(n);
  const step = audio.length / n;
  for (let i = 0; i < n; i++) {
    const from = Math.floor(i * step);
    const to = Math.min(audio.length, Math.floor((i + 1) * step));
    let sum = 0;
    let count = 0;
    for (let j = from; j < to; j += 2) {
      sum += audio[j] * audio[j];
      count++;
    }
    out[i] = Math.sqrt(sum / Math.max(1, count));
  }
  // El percentil 99 queda como el máximo, para que un golpe fuerte no aplaste el resto.
  const sorted = Float32Array.from(out).sort();
  const ref = sorted[Math.floor(sorted.length * 0.99)] || 1;
  for (let i = 0; i < n; i++) out[i] = Math.min(1, Math.pow(out[i] / ref, 0.8));
  return out;
}

export interface Mark {
  /** Segundos desde el inicio. */
  time: number;
  id: number;
}

/** Qué hace el mouse o el dedo sobre la onda. */
export type Mode = 'none' | 'select' | 'play';

const LANE = 10; // alto de la franja de palabras dudosas
const MIN_SPAN = 4; // segundos visibles con el máximo acercamiento
const MIN_SELECTION = 2; // segundos mínimos de un tramo elegido

export class Waveform {
  private ctx: CanvasRenderingContext2D;
  private peaks: Float32Array | null = null;
  private duration = 0;
  /** Tramo pintado de color: lo transcrito (o lo escuchado al terminar). En segundos. */
  private done = { from: 0, to: 0 };
  private playhead: number | null = null;
  private marks: Mark[] = [];
  private selection: { start: number; end: number } | null = null;
  /** Parte visible, en segundos. */
  private view = { start: 0, end: 0 };
  private pointers = new Map<number, { x: number; startX: number }>();
  private dragged = false;
  private pinch: { dist: number; span: number; anchor: number } | null = null;
  private selectFrom: number | null = null;

  mode: Mode = 'none';
  onSeek: (seconds: number) => void = () => {};
  onMark: (id: number) => void = () => {};
  /** Avisa cuando cambia la parte visible. */
  onView: (start: number, end: number, zoomed: boolean) => void = () => {};
  /** Avisa cuando se elige (o se quita) un tramo. */
  onSelect: (selection: { start: number; end: number } | null) => void = () => {};

  constructor(private canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext('2d')!;
    new ResizeObserver(() => this.draw()).observe(canvas);
    canvas.addEventListener('pointerdown', (e) => this.down(e));
    canvas.addEventListener('pointermove', (e) => this.move(e));
    canvas.addEventListener('pointerup', (e) => this.up(e));
    canvas.addEventListener('pointercancel', (e) => this.pointers.delete(e.pointerId));
    canvas.addEventListener('wheel', (e) => this.wheel(e), { passive: false });
  }

  set(peaks: Float32Array | null, duration: number) {
    this.peaks = peaks;
    this.duration = duration;
    this.done = { from: 0, to: 0 };
    this.playhead = null;
    this.marks = [];
    this.selection = null;
    this.coverage = null;
    this.stopMark = null;
    this.view = { start: 0, end: duration };
    this.emitView();
    this.draw();
  }

  /** Pinta de color el tramo entre `from` y `to` (segundos). */
  setDone(from: number, to: number) {
    this.done = { from, to };
    this.draw();
  }

  setSelection(selection: { start: number; end: number } | null) {
    this.selection = selection;
    this.draw();
  }

  /** Mueve el cabezal. Si se está acercado y el audio sale de la vista, la vista lo sigue. */
  setPlayhead(seconds: number | null, follow = false) {
    this.playhead = seconds;
    if (follow && seconds != null && this.zoomed) {
      const span = this.span;
      if (seconds > this.view.end - span * 0.05 || seconds < this.view.start) {
        this.setView(seconds - span * 0.1, span);
      }
    }
    this.draw();
  }

  private pulse = false;
  private raf = 0;

  /** Pulso de luz en el punto que se está transcribiendo, para que se note que sigue trabajando. */
  setPulse(on: boolean) {
    if (on === this.pulse) return;
    this.pulse = on;
    cancelAnimationFrame(this.raf);
    if (on && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      // Unos 12 cuadros por segundo bastan para el pulso y casi no restan al modelo.
      let last = 0;
      const tick = (now: number) => {
        this.raf = requestAnimationFrame(tick);
        if (now - last < 80) return;
        last = now;
        this.draw();
      };
      this.raf = requestAnimationFrame(tick);
    } else this.draw();
  }

  /** Partes del audio que se transcriben o ya quedaron transcritas. Fuera de ellas, la onda se ve tenue. */
  private coverage: { from: number; to: number }[] | null = null;
  /** Punto donde se detuvo la transcripción, desde donde se puede seguir. */
  private stopMark: number | null = null;

  setCoverage(ranges: { from: number; to: number }[] | null) {
    this.coverage = ranges;
    this.draw();
  }

  /** Partes ya transcritas, que se pintan de color al elegir otro tramo del mismo audio. */
  private transcribed: { from: number; to: number }[] | null = null;
  setTranscribed(ranges: { from: number; to: number }[] | null) {
    this.transcribed = ranges;
    this.draw();
  }

  setStopMark(seconds: number | null) {
    this.stopMark = seconds;
    this.draw();
  }

  /** Vuelve a dibujar (por ejemplo, al cambiar el tema o el color). */
  redraw() {
    this.draw();
  }

  setMarks(marks: Mark[]) {
    this.marks = marks;
    this.draw();
  }

  /* ---------- Acercar y mover ---------- */

  get span() {
    return this.view.end - this.view.start;
  }

  get zoomed() {
    return this.duration > 0 && this.span < this.duration - 0.01;
  }

  /** Acerca (factor > 1) o aleja (factor < 1) manteniendo fijo el instante `anchor`. */
  zoom(factor: number, anchor?: number) {
    if (!this.duration) return;
    const span = Math.min(this.duration, Math.max(MIN_SPAN, this.span / factor));
    const inView = this.playhead != null && this.playhead >= this.view.start && this.playhead <= this.view.end;
    const a = anchor ?? (inView ? this.playhead! : this.view.start + this.span / 2);
    const rel = (a - this.view.start) / this.span;
    this.setView(a - rel * span, span);
  }

  /** Muestra un instante con el acercamiento actual. */
  reveal(seconds: number) {
    if (seconds >= this.view.start && seconds <= this.view.end) return;
    this.setView(seconds - this.span / 2, this.span);
  }

  private setView(start: number, span: number) {
    span = Math.min(this.duration, Math.max(MIN_SPAN, span));
    start = Math.max(0, Math.min(this.duration - span, start));
    this.view = { start, end: start + span };
    this.emitView();
    this.draw();
  }

  private emitView() {
    this.onView(this.view.start, this.view.end, this.zoomed);
  }

  private timeAt(clientX: number) {
    const r = this.canvas.getBoundingClientRect();
    const t = this.view.start + ((clientX - r.left) / r.width) * this.span;
    return Math.max(0, Math.min(this.duration, t));
  }

  private down(e: PointerEvent) {
    if (this.mode === 'none' || !this.duration) return;
    this.canvas.setPointerCapture(e.pointerId);
    this.pointers.set(e.pointerId, { x: e.clientX, startX: e.clientX });
    this.dragged = false;
    if (this.mode === 'select') {
      const edge = this.edgeAt(e.clientX);
      // Cerca de un borde del tramo: se arrastra ese borde, fijando el otro.
      this.selectFrom = edge === 'start' ? this.selection!.end : edge === 'end' ? this.selection!.start : this.timeAt(e.clientX);
      if (edge) this.dragged = true;
    }
    if (this.pointers.size === 2) {
      this.selectFrom = null;
      const [p, q] = [...this.pointers.values()];
      this.pinch = { dist: Math.abs(p.x - q.x) || 1, span: this.span, anchor: this.timeAt((p.x + q.x) / 2) };
    }
  }

  private move(e: PointerEvent) {
    if (this.mode === 'none' || !this.duration) return;
    const p = this.pointers.get(e.pointerId);
    if (!p) {
      this.canvas.style.cursor =
        this.mode === 'select'
          ? this.edgeAt(e.clientX)
            ? 'ew-resize'
            : 'text'
          : this.markAt(e)
            ? 'pointer'
            : this.zoomed
              ? 'grab'
              : 'col-resize';
      return;
    }
    const dx = e.clientX - p.x;
    p.x = e.clientX;
    if (this.pinch && this.pointers.size === 2) {
      // Pellizco con dos dedos: acercar o alejar.
      const [a, b] = [...this.pointers.values()];
      const dist = Math.abs(a.x - b.x) || 1;
      const span = this.pinch.span * (this.pinch.dist / dist);
      const rel = (this.pinch.anchor - this.view.start) / this.span;
      this.setView(this.pinch.anchor - rel * span, span);
      this.dragged = true;
      return;
    }
    if (Math.abs(e.clientX - p.startX) > 4) this.dragged = true;
    if (!this.dragged) return;
    if (this.mode === 'select' && this.selectFrom != null) {
      // Arrastrar antes de transcribir: elegir un tramo.
      const now = this.timeAt(e.clientX);
      this.selection = { start: Math.min(this.selectFrom, now), end: Math.max(this.selectFrom, now) };
      this.draw();
    } else if (this.mode === 'play' && this.zoomed) {
      // Arrastrar con zoom: mover la vista.
      const r = this.canvas.getBoundingClientRect();
      this.setView(this.view.start - (dx / r.width) * this.span, this.span);
      this.canvas.style.cursor = 'grabbing';
    }
  }

  private up(e: PointerEvent) {
    const had = this.pointers.delete(e.pointerId);
    if (this.pointers.size < 2) this.pinch = null;
    if (!had || this.pointers.size > 0) return;
    if (this.mode === 'select') {
      this.selectFrom = null;
      if (!this.dragged) {
        // Un toque sin arrastrar: escuchar desde ahí (el tramo elegido se mantiene).
        this.onSeek(this.timeAt(e.clientX));
        return;
      }
      const s = this.selection;
      if (s && s.end - s.start < MIN_SELECTION) this.selection = null;
      this.draw();
      this.onSelect(this.selection);
      return;
    }
    if (this.dragged) return;
    const m = this.markAt(e);
    if (m) this.onMark(m.id);
    else this.onSeek(this.timeAt(e.clientX));
  }

  private wheel(e: WheelEvent) {
    if (this.mode === 'none' || !this.duration) return;
    if (e.ctrlKey || e.metaKey) {
      // Pellizco en el trackpad o Ctrl + rueda: acercar o alejar donde está el mouse.
      e.preventDefault();
      this.zoom(Math.exp(-e.deltaY * 0.01), this.timeAt(e.clientX));
    } else if (this.zoomed && (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY))) {
      // Shift + rueda, o desplazamiento horizontal del trackpad: mover la vista.
      e.preventDefault();
      const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      const r = this.canvas.getBoundingClientRect();
      this.setView(this.view.start + (delta / r.width) * this.span, this.span);
    }
  }

  /* ---------- Dibujo ---------- */

  private color(name: string) {
    return getComputedStyle(this.canvas).getPropertyValue(name).trim();
  }

  /** Volumen medio entre dos instantes, usando los valores guardados. */
  private levelBetween(t0: number, t1: number) {
    const p = this.peaks!;
    const i0 = Math.floor(t0 * PEAKS_PER_SECOND);
    const i1 = Math.max(i0 + 1, Math.ceil(t1 * PEAKS_PER_SECOND));
    let sum = 0;
    let n = 0;
    for (let i = i0; i < i1 && i < p.length; i++) {
      sum += p[i];
      n++;
    }
    return n ? sum / n : 0;
  }

  private draw() {
    const { canvas, ctx } = this;
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (!w || !h) return;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const waveH = h - LANE - 6;
    if (!this.peaks) return;

    const mid = waveH / 2;
    const bar = 2;
    const gap = 1.5;
    const count = Math.floor(w / (bar + gap));
    const { start } = this.view;
    const span = this.span || 1;
    const idle = this.color('--wave-idle');
    const doneColor = this.color('--wave-done');
    const selected = this.color('--wave-selected');
    const sel = this.selection;

    for (let i = 0; i < count; i++) {
      const x = i * (bar + gap);
      const t0 = start + (i / count) * span;
      const t1 = start + ((i + 1) / count) * span;
      const v = Math.max(0.04, this.levelBetween(t0, t1));
      const bh = Math.max(1.5, Math.min(1, v) * (mid - 2));
      const mid0 = (t0 + t1) / 2;
      let fill = idle;
      // Al elegir el tramo, el color marca solo lo ya transcrito (no lo escuchado antes).
      if (this.mode === 'select') {
        if (this.transcribed?.some((r) => mid0 >= r.from && mid0 < r.to)) fill = doneColor;
      } else if (mid0 >= this.done.from && mid0 < this.done.to) fill = doneColor;
      // Fuera de lo que se va a transcribir (el tramo elegido) o de lo que ya se transcribió,
      // la onda queda tenue. Es el mismo aspecto antes, durante y después de transcribir.
      const cov = this.mode === 'select' ? (sel ? [{ from: sel.start, to: sel.end }] : null) : this.coverage;
      const outside = this.mode !== 'none' && cov && !cov.some((c) => mid0 >= c.from && mid0 <= c.to);
      ctx.globalAlpha = outside ? 0.3 : 1;
      ctx.fillStyle = fill;
      ctx.fillRect(x, mid - bh, bar, bh * 2);
    }
    ctx.globalAlpha = 1;

    const toX = (sec: number) => ((sec - start) / span) * w;

    // Bordes del tramo elegido, con un tirador redondo para arrastrarlos.
    if (sel) {
      for (const s of [sel.start, sel.end]) {
        const x = Math.round(toX(s));
        ctx.fillStyle = selected;
        ctx.globalAlpha = 0.6;
        ctx.fillRect(x - 1, 0, 2, waveH);
        ctx.globalAlpha = 1;
        ctx.beginPath();
        ctx.arc(x, mid, 8, 0, Math.PI * 2);
        ctx.fillStyle = selected;
        ctx.fill();
        ctx.fillStyle = this.color('--stage');
        ctx.fillRect(x - 2.5, mid - 3.5, 1.5, 7);
        ctx.fillRect(x + 1, mid - 3.5, 1.5, 7);
      }
    }

    // Franja de palabras dudosas: una rayita por palabra.
    if (this.duration && this.marks.length) {
      ctx.fillStyle = this.color('--tick');
      const y = h - LANE;
      for (const m of this.marks) {
        if (m.time < start - 1 || m.time > this.view.end + 1) continue;
        ctx.fillRect(Math.round(toX(m.time)) - 1, y, 2, LANE);
      }
    }

    // Dónde se detuvo: línea punteada del color de acento con una banderita arriba.
    if (this.mode === 'play' && this.stopMark != null && this.stopMark >= start && this.stopMark <= this.view.end) {
      const x = Math.round(toX(this.stopMark));
      ctx.fillStyle = doneColor;
      for (let y = 0; y < waveH; y += 6) ctx.fillRect(x - 1, y, 2, 3);
      ctx.beginPath();
      ctx.moveTo(x + 1, 0);
      ctx.lineTo(x + 10, 4);
      ctx.lineTo(x + 1, 8);
      ctx.closePath();
      ctx.fill();
    }

    // Pulso en el borde de lo transcrito: una línea que late.
    if (this.pulse && this.done.to > this.done.from && this.done.to >= start && this.done.to <= this.view.end) {
      const x = toX(this.done.to);
      const beat = 0.5 + 0.5 * Math.sin(performance.now() / 260);
      ctx.globalAlpha = 0.35 + 0.65 * beat;
      ctx.fillStyle = doneColor;
      ctx.fillRect(Math.round(x) - 1, 0, 2, waveH);
      ctx.globalAlpha = 1;
    }

    // Cabezal de reproducción.
    if (this.duration && this.playhead != null && this.playhead >= start && this.playhead <= this.view.end) {
      ctx.fillStyle = this.color('--playhead');
      ctx.fillRect(Math.round(toX(this.playhead)) - 1, 0, 2, waveH);
    }
  }

  /** Si `clientX` está a pocos píxeles de un borde del tramo elegido, cuál. */
  private edgeAt(clientX: number): 'start' | 'end' | null {
    if (!this.selection) return null;
    const r = this.canvas.getBoundingClientRect();
    const px = (sec: number) => r.left + ((sec - this.view.start) / this.span) * r.width;
    // Con el dedo hace falta más margen que con el mouse.
    const tolerance = matchMedia('(pointer: coarse)').matches ? 22 : 12;
    if (Math.abs(clientX - px(this.selection.start)) <= tolerance) return 'start';
    if (Math.abs(clientX - px(this.selection.end)) <= tolerance) return 'end';
    return null;
  }

  /** La palabra dudosa más cercana si el clic fue en la franja de abajo. */
  private markAt(e: MouseEvent): Mark | null {
    const r = this.canvas.getBoundingClientRect();
    if (e.clientY - r.top < r.height - LANE - 10 || !this.marks.length) return null;
    const t = this.timeAt(e.clientX);
    let best: Mark | null = null;
    let bestD = (10 / r.width) * this.span; // hasta 10 px de distancia
    for (const m of this.marks) {
      const d = Math.abs(m.time - t);
      if (d < bestD) {
        bestD = d;
        best = m;
      }
    }
    return best;
  }
}
