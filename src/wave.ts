/**
 * Forma de onda del audio dibujada en un canvas. Sirve de barra de progreso mientras
 * se transcribe y de reproductor al terminar: clic para saltar a ese momento.
 * Encima muestra marcas donde hay palabras dudosas.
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

export class Waveform {
  private ctx: CanvasRenderingContext2D;
  private peaks: Float32Array | null = null;
  private duration = 0;
  private progress = 0;
  private playhead: number | null = null;
  private marks: Mark[] = [];
  private loading = false;
  private raf = 0;
  private shimmer = 0;

  onSeek: (seconds: number) => void = () => {};
  onMark: (id: number) => void = () => {};

  constructor(private canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext('2d')!;
    new ResizeObserver(() => this.draw()).observe(canvas);
    canvas.addEventListener('click', (e) => this.click(e));
    canvas.addEventListener('mousemove', (e) => {
      canvas.style.cursor = this.duration && this.interactive ? (this.markAt(e) ? 'pointer' : 'col-resize') : '';
    });
  }

  /** Solo se puede hacer clic al terminar la transcripción. */
  interactive = false;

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

  /** Brillo que recorre la onda, para las etapas sin avance medible. */
  setLoading(on: boolean) {
    if (on === this.loading) return;
    this.loading = on;
    cancelAnimationFrame(this.raf);
    if (on) {
      const tick = (t: number) => {
        this.shimmer = (t / 1800) % 1;
        this.draw();
        this.raf = requestAnimationFrame(tick);
      };
      this.raf = requestAnimationFrame(tick);
    } else this.draw();
  }

  private color(name: string) {
    return getComputedStyle(this.canvas).getPropertyValue(name).trim();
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

    const markZone = 12;
    const top = markZone + 4;
    const mid = top + (h - top) / 2;
    const maxH = (h - top) / 2;
    const bar = 2;
    const gap = 1.5;
    const count = Math.floor(w / (bar + gap));

    const idle = this.color('--wave-idle');
    const done = this.color('--wave-done');
    const glow = this.color('--wave-glow');

    for (let i = 0; i < count; i++) {
      const x = i * (bar + gap);
      const f = i / count;
      let v = 0.04;
      if (this.peaks) v = Math.max(0.04, this.peaks[Math.floor(f * this.peaks.length)]);
      else v = 0.04 + 0.03 * Math.sin(i * 0.5);
      const bh = Math.max(1.5, v * maxH);
      let fill = f < this.progress ? done : idle;
      if (this.loading) {
        const d = Math.abs(f - (this.shimmer * 1.4 - 0.2));
        if (d < 0.12) fill = glow;
      }
      ctx.fillStyle = fill;
      ctx.fillRect(x, mid - bh, bar, bh * 2);
    }

    // Marcas de palabras dudosas.
    if (this.duration && this.marks.length) {
      ctx.fillStyle = this.color('--tick');
      for (const m of this.marks) {
        const x = (m.time / this.duration) * w;
        ctx.beginPath();
        ctx.moveTo(x - 4, 2);
        ctx.lineTo(x + 4, 2);
        ctx.lineTo(x, 9);
        ctx.closePath();
        ctx.fill();
      }
    }

    // Cabezal de reproducción.
    if (this.duration && this.playhead != null) {
      const x = (this.playhead / this.duration) * w;
      ctx.fillStyle = this.color('--playhead');
      ctx.fillRect(Math.round(x) - 1, top - 2, 2, h - top + 2);
    }
  }

  private markAt(e: MouseEvent): Mark | null {
    const r = this.canvas.getBoundingClientRect();
    const y = e.clientY - r.top;
    if (y > 16) return null;
    const x = e.clientX - r.left;
    let best: Mark | null = null;
    let bestD = 7;
    for (const m of this.marks) {
      const d = Math.abs((m.time / this.duration) * r.width - x);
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
