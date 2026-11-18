/**
 * Forma de onda del audio dibujada en un canvas.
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
export function computePeaks(audio: Float32Array, sampleRate = 16000): Float32Array {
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

/**
 * Animaciones:
 * - 'ribbons': cintas de luz translúcidas que ondulan lento (sin archivo o abriéndolo).
 * - 'swell': la onda real con las cintas pasando detrás (preparando el modelo).
 */
export type Motion = 'ribbons' | 'swell' | null;

/** Qué hace el mouse o el dedo sobre la onda. */
export type Mode = 'none' | 'select' | 'play';

const LANE = 10; // alto de la franja de palabras dudosas
const MIN_SPAN = 4; // segundos visibles con el máximo acercamiento
const MIN_SELECTION = 2; // segundos mínimos de un tramo elegido

/**
 * Cintas de fondo. Cada una es una franja ancha y translúcida con varias líneas finas
 * que la siguen con un pequeño desfase, todas ondulando lento.
 */
const RIBBONS = [
  { y: 0.5, a: 0.2, k: 1.3, w: 0.18, thick: 0.34, phase: 0.0, alpha: 0.16, lines: 5, color: '--ribbon-1' },
  { y: 0.52, a: 0.24, k: 0.9, w: -0.13, thick: 0.22, phase: 2.1, alpha: 0.22, lines: 3, color: '--ribbon-2' },
];

export class Waveform {
  private ctx: CanvasRenderingContext2D;
  private peaks: Float32Array | null = null;
  private duration = 0;
  /** Tramo pintado de color: lo transcrito (o lo escuchado al terminar). En segundos. */
  private done = { from: 0, to: 0 };
  private playhead: number | null = null;
  private marks: Mark[] = [];
  private selection: { start: number; end: number } | null = null;
  private motion: Motion = null;
  private raf = 0;
  private t = 0;
  private reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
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

  setMarks(marks: Mark[]) {
    this.marks = marks;
    this.draw();
  }

  setMotion(motion: Motion) {
    if (motion === this.motion) return;
    this.motion = motion;
    cancelAnimationFrame(this.raf);
    if (motion) {
      const tick = (t: number) => {
        this.t = t / 1000;
        this.draw();
        this.raf = requestAnimationFrame(tick);
      };
      this.raf = requestAnimationFrame(tick);
    } else this.draw();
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
    if (this.mode === 'select') this.selectFrom = this.timeAt(e.clientX);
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
        this.mode === 'select' ? 'text' : this.markAt(e) ? 'pointer' : this.zoomed ? 'grab' : 'col-resize';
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
      // Un toque sin arrastrar quita el tramo; un tramo muy corto no cuenta.
      const s = this.selection;
      if (!this.dragged || !s || s.end - s.start < MIN_SELECTION) this.selection = null;
      this.selectFrom = null;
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
    } else if (this.zoomed && Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
      // Desplazamiento horizontal: mover la vista.
      e.preventDefault();
      const r = this.canvas.getBoundingClientRect();
      this.setView(this.view.start + (e.deltaX / r.width) * this.span, this.span);
    }
  }

  /* ---------- Dibujo ---------- */

  private color(name: string) {
    return getComputedStyle(this.canvas).getPropertyValue(name).trim();
  }

  /**
   * Cintas de luz: cada una es la franja entre dos curvas que ondulan lento, con un
   * degradado translúcido y una línea más clara en el borde de arriba.
   */
  private drawRibbons(w: number, h: number, strength: number) {
    const { ctx } = this;
    const t = this.t * (this.reduced ? 0.2 : 1);
    const step = 5;
    // Las cintas se desvanecen hacia los bordes izquierdo y derecho.
    const fade = ctx.createLinearGradient(0, 0, w, 0);
    fade.addColorStop(0, 'rgba(0,0,0,0)');
    fade.addColorStop(0.15, 'rgba(0,0,0,1)');
    fade.addColorStop(0.85, 'rgba(0,0,0,1)');
    fade.addColorStop(1, 'rgba(0,0,0,0)');

    const curve = (r: (typeof RIBBONS)[number], u: number, shift: number) =>
      r.y +
      Math.sin(u * Math.PI * r.k + t * r.w + r.phase + shift) * r.a +
      Math.sin(u * Math.PI * r.k * 2.1 - t * r.w * 1.6 + r.phase * 1.3 + shift * 0.5) * r.a * 0.3;

    for (const r of RIBBONS) {
      const col = this.color(r.color);
      // Franja ancha: entre dos curvas, con degradado vertical.
      const top: number[] = [];
      const bottom: number[] = [];
      for (let x = 0; x <= w + step; x += step) {
        const u = x / w;
        const c = curve(r, u, 0);
        const thick = r.thick * (0.55 + 0.45 * Math.sin(u * Math.PI * 1.4 + t * 0.12 + r.phase));
        top.push(h * (c - thick / 2));
        bottom.push(h * (c + thick / 2));
      }
      ctx.save();
      ctx.globalAlpha = r.alpha * strength;
      ctx.fillStyle = col;
      ctx.beginPath();
      top.forEach((y, i) => (i ? ctx.lineTo(i * step, y) : ctx.moveTo(0, y)));
      for (let i = bottom.length - 1; i >= 0; i--) ctx.lineTo(i * step, bottom[i]);
      ctx.closePath();
      ctx.fill();
      // Líneas finas que siguen la franja con un pequeño desfase.
      ctx.strokeStyle = col;
      ctx.lineWidth = 1;
      for (let l = 0; l < r.lines; l++) {
        const shift = (l - (r.lines - 1) / 2) * 0.22;
        ctx.globalAlpha = (0.55 - Math.abs(shift) * 0.6) * strength;
        ctx.beginPath();
        for (let x = 0; x <= w + step; x += step) {
          const y = h * curve(r, x / w, shift);
          if (x) ctx.lineTo(x, y);
          else ctx.moveTo(x, y);
        }
        ctx.stroke();
      }
      ctx.restore();
    }
    // Aplicar el desvanecido de los bordes a todo lo dibujado.
    ctx.save();
    ctx.globalCompositeOperation = 'destination-in';
    ctx.fillStyle = fade;
    ctx.fillRect(0, 0, w, h);
    ctx.restore();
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
    if (this.motion === 'ribbons' || !this.peaks) {
      if (this.motion) this.drawRibbons(w, waveH, 1);
      else {
        ctx.fillStyle = this.color('--wave-idle');
        ctx.fillRect(0, waveH / 2 - 0.75, w, 1.5);
      }
      return;
    }
    if (this.motion === 'swell') this.drawRibbons(w, waveH, 0.8);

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
      if (sel && mid0 >= sel.start && mid0 <= sel.end) fill = selected;
      if (mid0 >= this.done.from && mid0 < this.done.to) fill = doneColor;
      ctx.fillStyle = fill;
      ctx.fillRect(x, mid - bh, bar, bh * 2);
    }

    const toX = (sec: number) => ((sec - start) / span) * w;

    // Bordes del tramo elegido.
    if (sel) {
      ctx.fillStyle = selected;
      for (const s of [sel.start, sel.end]) ctx.fillRect(Math.round(toX(s)) - 1, 0, 2, waveH);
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

    // Cabezal de reproducción.
    if (this.duration && this.playhead != null && this.playhead >= start && this.playhead <= this.view.end) {
      ctx.fillStyle = this.color('--playhead');
      ctx.fillRect(Math.round(toX(this.playhead)) - 1, 0, 2, waveH);
    }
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
