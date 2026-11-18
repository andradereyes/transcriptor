/**
 * Forma de onda del audio dibujada en un canvas. Sirve de barra de progreso mientras
 * se transcribe y de reproductor: clic para saltar a ese momento. Se puede acercar
 * (zoom) y mover. Bajo la onda hay una franja con las palabras dudosas.
 */

/** Picos por segundo que se guardan del audio. Alcanza para acercarse a unos pocos segundos. */
export const PEAKS_PER_SECOND = 50;

/** Calcula los picos (0 a 1) del audio, `PEAKS_PER_SECOND` por segundo. */
export function computePeaks(audio: Float32Array, sampleRate = 16000): Float32Array {
  const n = Math.max(1, Math.ceil((audio.length / sampleRate) * PEAKS_PER_SECOND));
  const peaks = new Float32Array(n);
  const step = audio.length / n;
  for (let i = 0; i < n; i++) {
    const from = Math.floor(i * step);
    const to = Math.min(audio.length, Math.floor((i + 1) * step));
    let max = 0;
    for (let j = from; j < to; j += 4) {
      const v = Math.abs(audio[j]);
      if (v > max) max = v;
    }
    peaks[i] = max;
  }
  // Normalizar con el percentil 98 para que un golpe fuerte no aplaste el resto.
  const sorted = Float32Array.from(peaks).sort();
  const ref = sorted[Math.floor(sorted.length * 0.98)] || 1;
  for (let i = 0; i < n; i++) peaks[i] = Math.min(1, Math.sqrt(peaks[i] / ref));
  return peaks;
}

export interface Mark {
  /** Segundos desde el inicio. */
  time: number;
  id: number;
}

/**
 * Animaciones:
 * - 'lava': manchas lentas que se juntan y se separan, como una lámpara de lava
 *   (sin archivo o mientras se abre).
 * - 'swell': la onda real con esas mismas manchas pasando por encima (preparando el modelo).
 */
export type Motion = 'lava' | 'swell' | null;

const LANE = 10; // alto de la franja de palabras dudosas
const MIN_SPAN = 4; // segundos visibles con el máximo acercamiento

/* Ruido suave en una dimensión: valores al azar en puntos enteros, unidos con curvas. */
const LATTICE = Float32Array.from({ length: 512 }, () => Math.random());
function noise(x: number): number {
  const i = Math.floor(x);
  const f = x - i;
  const a = LATTICE[i & 511];
  const b = LATTICE[(i + 1) & 511];
  const s = f * f * (3 - 2 * f);
  return a + (b - a) * s;
}

export class Waveform {
  private ctx: CanvasRenderingContext2D;
  private peaks: Float32Array | null = null;
  private duration = 0;
  private progress = 0;
  private playhead: number | null = null;
  private marks: Mark[] = [];
  private motion: Motion = null;
  private raf = 0;
  private t = 0;
  private reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  /** Parte visible, en segundos. */
  private view = { start: 0, end: 0 };
  private pointers = new Map<number, { x: number; startX: number }>();
  private dragged = false;
  private pinch: { dist: number; span: number; anchor: number } | null = null;

  onSeek: (seconds: number) => void = () => {};
  onMark: (id: number) => void = () => {};
  /** Avisa cuando cambia la parte visible. */
  onView: (start: number, end: number, zoomed: boolean) => void = () => {};
  /** Se puede hacer clic, acercar y mover cuando el audio ya se puede escuchar. */
  interactive = false;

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
    this.progress = 0;
    this.playhead = null;
    this.marks = [];
    this.view = { start: 0, end: duration };
    this.emitView();
    this.draw();
  }

  setProgress(fraction: number) {
    this.progress = Math.max(0, Math.min(1, fraction));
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
    const a = anchor ?? (this.playhead != null && this.playhead >= this.view.start && this.playhead <= this.view.end
      ? this.playhead
      : this.view.start + this.span / 2);
    const rel = (a - this.view.start) / this.span;
    this.setView(a - rel * span, span);
  }

  /** Muestra un instante con el acercamiento actual (o con `span` segundos). */
  reveal(seconds: number, span = this.span) {
    if (seconds >= this.view.start && seconds <= this.view.end && span === this.span) return;
    this.setView(seconds - span / 2, span);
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
    return this.view.start + ((clientX - r.left) / r.width) * this.span;
  }

  private down(e: PointerEvent) {
    if (!this.interactive || !this.duration) return;
    this.canvas.setPointerCapture(e.pointerId);
    this.pointers.set(e.pointerId, { x: e.clientX, startX: e.clientX });
    this.dragged = false;
    if (this.pointers.size === 2) {
      const [p, q] = [...this.pointers.values()];
      this.pinch = { dist: Math.abs(p.x - q.x) || 1, span: this.span, anchor: this.timeAt((p.x + q.x) / 2) };
    }
  }

  private move(e: PointerEvent) {
    if (!this.interactive || !this.duration) return;
    const p = this.pointers.get(e.pointerId);
    if (!p) {
      this.canvas.style.cursor = this.markAt(e) ? 'pointer' : this.zoomed ? 'grab' : 'col-resize';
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
    if (this.dragged && this.zoomed) {
      // Arrastrar: mover la vista.
      const r = this.canvas.getBoundingClientRect();
      this.setView(this.view.start - (dx / r.width) * this.span, this.span);
      this.canvas.style.cursor = 'grabbing';
    }
  }

  private up(e: PointerEvent) {
    const had = this.pointers.delete(e.pointerId);
    if (this.pointers.size < 2) this.pinch = null;
    if (!had || this.dragged || this.pointers.size > 0) return;
    const m = this.markAt(e);
    if (m) this.onMark(m.id);
    else this.onSeek(this.timeAt(e.clientX));
  }

  private wheel(e: WheelEvent) {
    if (!this.interactive || !this.duration) return;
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
   * Campo de lava (0 a 1) en la barra `i`: dos capas de manchas grandes que se mueven
   * lento en sentidos opuestos y se suman, más un poco de detalle fino.
   */
  private lava(i: number) {
    const t = this.t * (this.reduced ? 0.25 : 1);
    // Dos capas de manchas que se mueven en sentidos opuestos. Donde se superponen
    // aparece una gota; donde no, queda casi plano.
    const a = noise(i * 0.085 + t * 0.16);
    const b = noise(i * 0.06 - t * 0.11 + 97);
    const e = Math.min(1, Math.max(0, ((a + b) / 2 - 0.47) / 0.22));
    const dome = Math.sqrt(e * (2 - e)); // borde redondeado, como una gota
    // Cada gota tiene su propia altura, que también cambia lento.
    const height = 0.35 + 0.65 * noise(i * 0.025 + t * 0.05 + 500);
    return dome * height;
  }

  /** Pico más alto entre dos instantes, usando los picos guardados. */
  private peakBetween(t0: number, t1: number) {
    const p = this.peaks!;
    const i0 = Math.floor(t0 * PEAKS_PER_SECOND);
    const i1 = Math.max(i0 + 1, Math.ceil(t1 * PEAKS_PER_SECOND));
    let max = 0;
    for (let i = i0; i < i1 && i < p.length; i++) if (p[i] > max) max = p[i];
    return max;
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
    const mid = waveH / 2;
    const bar = 2;
    const gap = 1.5;
    const count = Math.floor(w / (bar + gap));
    const { start } = this.view;
    const span = this.span || 1;
    const idle = this.color('--wave-idle');
    const done = this.color('--wave-done');

    for (let i = 0; i < count; i++) {
      const x = i * (bar + gap);
      const t0 = start + (i / count) * span;
      const t1 = start + ((i + 1) / count) * span;
      let v: number;
      if (this.motion === 'lava' || !this.peaks) {
        v = this.motion === 'lava' ? 0.04 + 0.8 * this.lava(i) : 0.05;
      } else {
        v = Math.max(0.04, this.peakBetween(t0, t1));
        if (this.motion === 'swell') v *= 0.35 + 0.65 * this.lava(i);
      }
      const bh = Math.max(1.5, Math.min(1, v) * (mid - 2));
      ctx.fillStyle = this.duration && t0 / this.duration < this.progress ? done : idle;
      ctx.fillRect(x, mid - bh, bar, bh * 2);
    }

    const toX = (sec: number) => ((sec - start) / span) * w;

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
