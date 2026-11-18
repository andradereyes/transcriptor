/**
 * Fondo animado del panel, como el de RomSync: degradado del color de acento, una
 * «cinta de seda» de muchas líneas finas que ondulan juntas y chispas que suben y
 * titilan. Se mueve al inicio, al elegir el audio y mientras se prepara el modelo;
 * mientras se transcribe y al terminar queda quieto para no gastar recursos.
 */

type Rgb = [number, number, number];

function hexToRgb(hex: string): Rgb {
  const h = hex.replace('#', '');
  const n = parseInt(h.length === 3 ? [...h].map((c) => c + c).join('') : h, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

const mix = (a: Rgb, b: Rgb, t: number): Rgb => [0, 1, 2].map((i) => Math.round(a[i] + (b[i] - a[i]) * t)) as Rgb;
const css = (c: Rgb, alpha = 1) => `rgb(${c[0]} ${c[1]} ${c[2]} / ${alpha})`;

const RIBBONS = 2;
const LINES = 14;
const SPARKS = 22;

export class StageBackground {
  private ctx: CanvasRenderingContext2D;
  private raf = 0;
  private running = false;
  private start = performance.now();
  private reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  accent = '#ff6b57';
  dark = true;

  constructor(private canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext('2d')!;
    new ResizeObserver(() => this.draw()).observe(canvas);
  }

  /**
   * Muestra el fondo y decide si se mueve. Mientras se transcribe queda quieto (un solo
   * cuadro dibujado), para no restarle rendimiento al modelo.
   */
  set(visible: boolean, animated: boolean) {
    this.canvas.classList.toggle('on', visible);
    const run = visible && animated;
    if (run === this.running) {
      if (visible && !run) this.draw();
      return;
    }
    this.running = run;
    cancelAnimationFrame(this.raf);
    if (run) {
      const tick = () => {
        this.draw();
        this.raf = requestAnimationFrame(tick);
      };
      this.raf = requestAnimationFrame(tick);
    } else if (visible) this.draw();
  }

  draw() {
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
    const t = ((performance.now() - this.start) / 1000) * (this.reduced ? 0.25 : 1);
    const accent = hexToRgb(this.accent);
    const black: Rgb = [0, 0, 0];
    const white: Rgb = [255, 255, 255];

    // Degradado del color elegido: oscuro en modo oscuro, claro en modo claro.
    const top = this.dark ? mix(accent, black, 0.6) : mix(accent, white, 0.55);
    const bottom = this.dark ? mix(accent, black, 0.88) : mix(accent, white, 0.85);
    const bg = ctx.createLinearGradient(0, 0, 0, h);
    bg.addColorStop(0, css(top));
    bg.addColorStop(1, css(bottom));
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    // Brillo suave detrás de la cinta.
    const glow = ctx.createLinearGradient(0, h * 0.3, 0, h * 0.8);
    glow.addColorStop(0, css(white, 0));
    glow.addColorStop(0.5, css(white, this.dark ? 0.06 : 0.2));
    glow.addColorStop(1, css(white, 0));
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, w, h);

    // Dos cintas, cada una de muchas líneas con la fase apenas corrida: juntas parecen tela.
    ctx.lineWidth = 1.4;
    for (let r = 0; r < RIBBONS; r++) {
      const base = h * (0.56 + r * 0.05);
      const amp = h * (0.13 - r * 0.035);
      const spread = h * (0.07 + r * 0.03);
      for (let i = 0; i < LINES; i++) {
        const f = i / (LINES - 1);
        const edge = 1 - Math.abs(f - 0.5) * 2; // más opacas al centro de la cinta
        ctx.strokeStyle = css(white, (this.dark ? 0.16 : 0.42) * (0.25 + 0.75 * edge));
        ctx.beginPath();
        for (let x = 0; x <= w + 16; x += 16) {
          const u = x / Math.max(w, 1);
          const y =
            base +
            amp *
              Math.sin(u * 5.2 + t * (0.22 + r * 0.07) + f * 1.4 + r * 2) *
              (0.55 + 0.45 * Math.sin(u * 2.3 - t * 0.11 + r)) +
            spread * (f - 0.5) * Math.cos(u * 3.1 + t * 0.17 + r * 1.7);
          if (x === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.stroke();
      }
    }

    // Chispas que suben despacio y titilan.
    for (let i = 0; i < SPARKS; i++) {
      const period = 40 + (i % 7) * 6;
      const y = ((((i * 0.37) % 1) - t / period) % 1 + 1) % 1;
      const x = ((i * 0.618) % 1) * w + 20 * Math.sin(t * 0.4 + i);
      const twinkle = 0.5 + 0.5 * Math.sin(t * (1.2 + (i % 4) * 0.3) + i);
      ctx.fillStyle = css(white, (this.dark ? 0.4 : 0.75) * twinkle);
      ctx.beginPath();
      ctx.arc(x, y * h, 1 + (i % 3) * 0.7, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}
