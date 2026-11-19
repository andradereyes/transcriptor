import { defineConfig, type Plugin } from 'vite';

// Transformers.js descarga el runtime wasm de ONNX desde el CDN de jsDelivr, pero Vite
// igual copia una versión al build. Ese archivo pesa más de 25 MiB (el límite por archivo
// de Cloudflare) y nunca se usa, así que se quita.
const dropUnusedWasm = (): Plugin => ({
  name: 'drop-unused-wasm',
  generateBundle(_, bundle) {
    for (const name of Object.keys(bundle)) if (name.endsWith('.wasm')) delete bundle[name];
  },
});

/** Fecha y hora de compilación en hora de Chile, para mostrar la versión en la página. */
const build = new Intl.DateTimeFormat('es-CL', {
  timeZone: 'America/Santiago', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit',
}).format(new Date());

export default defineConfig({
  define: { __BUILD__: JSON.stringify(build) },
  optimizeDeps: { exclude: ['@huggingface/transformers'] },
  plugins: [dropUnusedWasm()],
  worker: { format: 'es', plugins: () => [dropUnusedWasm()] },
  build: { target: 'es2022' },
});
