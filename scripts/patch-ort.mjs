// Prepara una copia del motor de ONNX Runtime para iPhone y iPad.
//
// El motor reserva un bloque de memoria compartida con un máximo de 4 GB. Safari en iOS
// tiene que apartar ese máximo de antemano y falla con «RangeError: Out of memory» antes
// de cargar cualquier modelo. Esta copia baja el máximo a 1 GB, que alcanza para los
// modelos Rápido y Equilibrado. Se genera en cada build a partir de la versión instalada,
// para que siempre calce con ella.
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const src = 'node_modules/onnxruntime-web/dist';
const out = 'public/ort';
const PAGES_1GB = 16384; // páginas de 64 KB

mkdirSync(out, { recursive: true });
for (const name of ['ort-wasm-simd-threaded', 'ort-wasm-simd-threaded.asyncify']) {
  const js = readFileSync(`${src}/${name}.mjs`, 'utf8');
  const patched = js.replace('maximum:65536', `maximum:${PAGES_1GB}`);
  if (patched === js) throw new Error(`No se encontró el máximo de memoria en ${name}.mjs`);
  writeFileSync(`${out}/${name}.ios.mjs`, patched);
}
// El binario sin asyncify pesa ~14 MB y se sirve desde la página; el asyncify (~26 MB)
// supera el límite por archivo de Cloudflare y se toma del CDN.
copyFileSync(`${src}/ort-wasm-simd-threaded.wasm`, `${out}/ort-wasm-simd-threaded.wasm`);
// La versión normal también se sirve desde la página: en CPU se usan varios hilos, y el
// motor solo puede crearlos si su archivo viene del mismo sitio.
copyFileSync(`${src}/ort-wasm-simd-threaded.mjs`, `${out}/ort-wasm-simd-threaded.mjs`);
console.log('Motor de ONNX Runtime listo en public/ort/');
