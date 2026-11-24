import { defineConfig, type Plugin } from 'vite';

// Transformers.js descarga el runtime wasm de ONNX desde el CDN de jsDelivr, pero Vite
// igual copia una versión al build. Ese archivo pesa más de 25 MiB (el límite por archivo
// de Cloudflare) y nunca se usa, así que se quita.
const dropUnusedWasm = (): Plugin => ({
  name: 'drop-unused-wasm',
  generateBundle(_, bundle) {
    // Solo el de ONNX Runtime: el del compresor MP3 (mp3-*.wasm) sí se usa.
    for (const name of Object.keys(bundle)) if (name.endsWith('.wasm') && /ort|onnx/i.test(name)) delete bundle[name];
  },
});

/** Fecha y hora de compilación en hora de Chile, para mostrar la versión en la página. */
const build = new Intl.DateTimeFormat('es-CL', {
  timeZone: 'America/Santiago', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit',
}).format(new Date());

const isolation = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

export default defineConfig({
  define: { __BUILD__: JSON.stringify(build) },
  optimizeDeps: { exclude: ['@huggingface/transformers'] },
  plugins: [dropUnusedWasm()],
  worker: { format: 'es', plugins: () => [dropUnusedWasm()] },
  build: { target: 'es2022' },
  // Aislamiento entre orígenes: sin él, el modelo en CPU solo puede usar un núcleo.
  // En Cloudflare lo ponen las mismas cabeceras, en public/_headers.
  server: { headers: isolation },
  preview: { headers: isolation },
});
