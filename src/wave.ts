/**
 * Forma de onda del audio dibujada en un canvas. Sirve de barra de progreso mientras
 * se transcribe y de reproductor: clic para saltar a ese momento. Bajo la onda hay
 * una franja con las palabras dudosas.
 */

/** Calcula `n` picos (0 a 1) a partir del audio, para dibujar la onda. */
export function computePeaks(audio: Float32Array, n = 1200): Float32Array {
  const peaks = new Float32Array(n);
  const step = audio.length / n;
  for (let i = 0; i < n; i++) {
    const from = Math.floor(i * step);
    const to = Math.min(audio.length, Math.floor((i + 1) * step));
    let max = 0;
    // Con audios largos basta mirar una muestra de cada 8.
    for (let j = from; j < to; j += 8) {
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
 * - 'live': una onda inventada que avanza, como audio en vivo (sin archivo o abriéndolo).
 * - 'swell': la onda real ondula suave (preparando el modelo).
 */
export type Motion = 'live' | 'swell' | null;

const LANE = 10; // alto de la franja de palabras dudosas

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

  onSeek: (seconds: number) => void = () => {};
  onMark: (id: number) => void = () => {};
  /** Se puede hacer clic cuando el audio ya se puede escuchar. */
  interactive = false;

  constructor(private canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext('2d')!;
    new ResizeObserver(() => this.draw()).observe(canvas);
    canvas.addEventListener('click', (e) => this.click(e));
    canvas.addEventListener('mousemove', (e) => {
      if (!this.interactive || !this.duration) {
        canvas.style.cursor = '';
        return;
      }
      canvas.style.cursor = this.markAt(e) ? 'pointer' : 'col-resize';
    });
  }

  set(peaks: Float32Array | null, duration: number) {
    this.peaks = peaks;
    this.duration = duration;
    this.progress = 0;
    this.playhead = null;
    this.marks = [];
    this.draw();
  }

  setProgress(fraction: number) {
    this.progress = Math.max(0, Math.min(1, fraction));
    this.draw();
  }

  setPlayhead(seconds: number | null) {
    this.playhead = seconds;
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

  private color(name: string) {
    return getComputedStyle(this.canvas).getPropertyValue(name).trim();
  }

  /** Altura (0 a 1) de una onda inventada que avanza: suma de ondas lentas y rápidas. */
  private liveValue(i: number) {
    const x = i * 0.18 - this.t * (this.reduced ? 0.6 : 3.2);
    const slow = 0.5 + 0.5 * Math.sin(x * 0.23) * Math.sin(x * 0.051 + 1.3);
    const fast = 0.55 + 0.45 * Math.sin(x * 1.7 + Math.sin(x * 0.37) * 2);
    return 0.08 + 0.62 * slow * fast;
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

    const idle = this.color('--wave-idle');
    const done = this.color('--wave-done');

    for (let i = 0; i < count; i++) {
      const x = i * (bar + gap);
      const f = i / count;
      let v: number;
      if (this.motion === 'live' || !this.peaks) {
        v = this.motion === 'live' ? this.liveValue(i) : 0.05;
      } else {
        v = Math.max(0.04, this.peaks[Math.floor(f * this.peaks.length)]);
        if (this.motion === 'swell') {
          v *= 0.72 + 0.28 * Math.sin(f * 14 - this.t * (this.reduced ? 0.8 : 2.6));
        }
      }
      const bh = Math.max(1.5, v * (mid - 2));
      ctx.fillStyle = f < this.progress ? done : idle;
      ctx.fillRect(x, mid - bh, bar, bh * 2);
    }

    // Franja de palabras dudosas: una rayita por palabra. Muchas juntas se ven como una mancha.
    if (this.duration && this.marks.length) {
      ctx.fillStyle = this.color('--tick');
      const y = h - LANE;
      for (const m of this.marks) {
        const x = (m.time / this.duration) * w;
        ctx.fillRect(Math.round(x) - 1, y, 2, LANE);
      }
    }

    // Cabezal de reproducción.
    if (this.duration && this.playhead != null) {
      const x = (this.playhead / this.duration) * w;
      ctx.fillStyle = this.color('--playhead');
      ctx.fillRect(Math.round(x) - 1, 0, 2, waveH);
    }
  }

  /** La palabra dudosa más cercana si el clic fue en la franja de abajo. */
  private markAt(e: MouseEvent): Mark | null {
    const r = this.canvas.getBoundingClientRect();
    if (e.clientY - r.top < r.height - LANE - 8 || !this.marks.length) return null;
    const t = ((e.clientX - r.left) / r.width) * this.duration;
    let best: Mark | null = null;
    let bestD = (10 / r.width) * this.duration; // hasta 10 px de distancia
    for (const m of this.marks) {
      const d = Math.abs(m.time - t);
      if (d < bestD) {
        bestD = d;
        best = m;
      }
    }
    return best;
  }

  private click(e: MouseEvent) {
    if (!this.interactive || !this.duration) return;
    const m = this.markAt(e);
    if (m) {
      this.onMark(m.id);
      return;
    }
    const r = this.canvas.getBoundingClientRect();
    this.onSeek(((e.clientX - r.left) / r.width) * this.duration);
  }
}
