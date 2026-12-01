# Transcriptor

Transcribe audios en español directamente en el navegador, con Whisper. El audio no sale del dispositivo: no hay servidor, ni cuenta, ni límite de minutos.

**[transcribe.andradereyes.cl](https://transcribe.andradereyes.cl)**

Reemplaza una versión anterior que dependía de un modelo de Google en vista previa y fallaba cuando había mucha demanda.

## Qué hace

- **Transcribe en español**, sin detección automática de idioma (la detección se equivoca con muletillas y frases cortas).
- **Muestra la forma de onda del audio.** Antes de transcribir se puede escuchar y elegir un tramo: arrastrando sobre la onda, escribiendo el minuto en «Desde» y «Hasta» o con «Marcar», que usa el momento que está sonando.
- **El texto aparece mientras avanza.** Se puede pausar, detener y seguir después desde donde quedó. Al detener o terminar se cierra el modelo y se libera la memoria; al seguir se vuelve a cargar desde la caché.
- **Marca las palabras dudosas**, las que el modelo no está seguro de haber oído bien, para revisar solo esas. Se elige en Ajustes (engranaje → Transcripción) cuántas marcar: pocas, normal o muchas. Bajo la onda aparecen como rayitas, y junto al contador hay una ⓘ que explica qué son.
- **Permite corregir en la página.** Al tocar una palabra suena ese momento y se puede corregir. «Revisar» recorre las dudosas una por una. Se pueden unir palabras («Lolla palooza» → «Lollapalooza») y aplicar una corrección a todas las veces que aparece.
- **Recuerda las correcciones.** Las que se marcan con «recordar» se aplican solas en lo que siga llegando y en los próximos audios. Quedan guardadas en el navegador y se pueden borrar en Ajustes.
- **Buscar en el texto:** la lupa (o Ctrl + F) abre una barra que resalta todas las coincidencias, sin importar mayúsculas, tildes ni signos, y salta entre ellas con Enter y Shift + Enter («3 de 18»). Funciona también mientras transcribe: se actualiza con el texto que va llegando.
- **Funciona como reproductor:** play, ±10 s, velocidad, zoom en la onda (botones, pellizco o Ctrl + rueda; Shift + rueda o arrastrar para moverse) y resaltado de la frase que suena.
- **Avisa al terminar** con un sonido corto, que se puede apagar.
- **Otra parte del mismo audio:** al terminar se puede transcribir lo que falta (todo o un tramo). Lo ya transcrito se ve en color en la onda y se salta; el texto nuevo queda en su lugar según el minuto.
- **Historial:** las últimas 30 transcripciones quedan guardadas en el navegador, con sus correcciones. El archivo de audio original también se guarda para las 8 más recientes (hasta 1,5 GB en total), así se pueden escuchar al abrirlas; en las más antiguas se puede volver a elegir el archivo.
- **Si se cierra a medias:** cada transcripción queda marcada como «en curso» en el historial mientras se hace. Si la pestaña o el navegador se cierran (o el iPad la cierra solo), al volver aparece un aviso para seguir desde donde quedó (con el audio guardado y el mismo modelo) o descartarla, lo que borra el texto y el audio guardados. En «Recientes» cada una dice si está lista, sin terminar o cuánto falta.
- **Una a la vez:** si ya hay una transcripción en otra pestaña, avisa antes de empezar otra (dos a la vez casi seguro se quedan sin memoria).
- **Avisos:** la pestaña muestra el avance en su título («Transcriptor – 23%»). Al terminar suena un jingle y, si la pestaña no está a la vista, llega una notificación (si se dio permiso). Sin internet y sin el modelo descargado, avisa antes de empezar. Si no queda espacio para guardar el audio en el historial, se guarda solo el texto y se avisa.
- **Botón atrás:** cierra lo que esté abierto, pide confirmación antes de detener y vuelve al inicio, en vez de salir de la página.
- **Seguir en otro equipo:** en el menú de descarga, «Para seguir en otro equipo» baja un archivo `.transcripcion` con el texto, las correcciones, lo que falta y una copia comprimida del audio: solo la voz que usa el modelo (MP3 de 32 kbps, un canal, 16 kHz), unos 14 MB por hora aunque el original sea un video de 700 MB. En el otro equipo se abre con «Elegir audio» y queda en su historial, lista para seguir. No pasa por ningún servidor: se lleva por WhatsApp, AirDrop, correo o un pendrive. La compresión usa [wasm-media-encoders](https://github.com/arseneyr/wasm-media-encoders) (LAME en WebAssembly).
- **Exporta:** copia el texto o lo descarga en Word (`.docx`), texto (`.txt`) o subtítulos (`.srt`), con o sin minutos.
- **Apariencia:** tema automático, claro u oscuro, ocho colores de acento (celeste por defecto), fondo de figuras sueltas que flotan (por defecto), puntos o liso, y texto normal o grande.

## Modelos

| Opción | Modelo | Para qué |
|---|---|---|
| Preciso | Whisper large-v3-turbo | El mejor resultado. Necesita una tarjeta gráfica razonable. |
| Equilibrado | Whisper small | Computadores con gráfica integrada. |
| Rápido | Whisper base | Equipos lentos. Se equivoca bastante. |

La página recomienda uno según el dispositivo y muestra, en cada modelo, cuánto demoraría transcribir lo elegido (contando solo la parte con voz, porque los silencios se saltan) y cuánto pesa su descarga. Esa estimación parte de valores aproximados según el equipo (con o sin tarjeta gráfica, cuántos núcleos) y después de cada transcripción de más de un minuto se ajusta con la velocidad real medida en ese equipo; la de un modelo también corrige las de los otros. El modelo se descarga una vez, queda en la caché del navegador y se puede borrar desde la misma página.

Como referencia, en un notebook con gráfica integrada Intel y 8 GB de RAM, el modelo Preciso transcribe más o menos a la velocidad del audio: una hora de audio tarda cerca de una hora. En un celular sin aceleración es varias veces más lento.

## Cómo funciona

- **Ejecución:** [Transformers.js](https://github.com/huggingface/transformers.js) corre el modelo (versión ONNX de [onnx-community](https://huggingface.co/onnx-community)) sobre WebGPU, o sobre el procesador si no hay WebGPU, dentro de un Web Worker para no congelar la página.
- **Varios núcleos en CPU:** la página se sirve con aislamiento entre orígenes (cabeceras COOP y COEP en `public/_headers`), que es lo que permite al motor usar varios hilos. Sin eso usa un solo núcleo. Se usan hasta 4 hilos (2 en iPhone y iPad); si no carga con varios, se recuerda y se usa uno.
- **Animaciones:** el fondo del panel y las figuras se detienen solo en el trabajo pesado (abrir el audio, preparar el modelo, transcribir). El resto del tiempo se mueven despacio: a 30 cuadros por segundo con tarjeta gráfica, a 20 sin ella y a 15 al terminar, mientras se escucha o corrige. Si el panel sale de la pantalla o se cambia de pestaña, se pausan. Las figuras se mueven con transformaciones, que hace la tarjeta gráfica.
- **Audios largos:** Whisper procesa 30 segundos a la vez. El audio se corta en tramos de menos de 30 s, en el punto más silencioso entre los 18 y los 29,5 s, para no partir palabras. Los tramos sin voz se saltan, porque Whisper tiende a inventar frases en el silencio. Si el modelo termina un tramo antes de tiempo y queda voz, ese resto se transcribe aparte.
- **Palabras dudosas:** durante la generación se guarda la probabilidad que el modelo le dio a cada token. Una palabra es tan segura como su token menos seguro, sin contar la puntuación.
- **Bucles de repetición:** con ruido o silencio, Whisper a veces repite lo mismo («. . . . .»). Cuando pasa, se detiene ese tramo y se reintenta con algo de azar (temperatura 0,4 y luego 0,8), como hace la versión original de Whisper. En equipos sin tarjeta gráfica se reintenta una sola vez, porque cada intento cuesta lo mismo que el tramo entero. Si no se arregla, se borra la parte repetida y queda un aviso para escuchar ese tramo.
- **Archivos m4a, mp4 y mov:** se decodifican por pedazos. Con [mp4box](https://github.com/gpac/mp4box.js) se saca solo la pista de audio, se decodifica de a poco con WebCodecs (el decodificador del sistema) y cada pedazo pasa a un canal y 16 kHz. Así un audio de una hora usa unos 400 MB en vez de más de 4 GB (lo que no cabía en un celular), y un video pesado no se carga entero. Si el navegador no tiene WebCodecs o algo falla, se usa decodeAudioData con el archivo completo, como con los otros formatos.
- **Sincronía con el audio:** en computadores se reproduce una copia en WAV del audio decodificado, no el archivo original, porque Chrome salta de forma imprecisa en los MP3 de tasa variable y el texto quedaba desfasado. En iPad y iPhone se reproduce el archivo original, para no gastar memoria en la copia.
- **Siempre se ve cómo va:** leer el archivo y descargar el modelo muestran su avance real. Los pasos que no lo informan (decodificar el audio, cargar el modelo, la primera prueba, recargarlo por falta de memoria) muestran un porcentaje estimado y los segundos que llevan; la estimación usa lo que demoró ese paso antes en el mismo equipo y se ajusta cada vez.
- **Datos al terminar:** la línea bajo el texto dice la velocidad (× tiempo real), el modelo, si usó tarjeta gráfica o cuántos núcleos, y cuántos tramos se repitieron y cuántas veces se reinició. Sirve para diagnosticar con una captura.
- **Versión:** abajo a la izquierda se ve la fecha y hora de la versión publicada (hora de Chile).

## Requisitos y límites

- Chrome o Edge reciente en computador. En iPad y iPhone, Safari con iPadOS/iOS 26 o posterior, que trae WebGPU. Sin WebGPU funciona, pero mucho más lento.
- En iPad y iPhone la página tiene poca memoria. Para gastar menos: el audio se guarda en 16 bits mientras se transcribe (115 MB por hora en vez de 230), se reproduce el archivo original en vez de una copia en WAV y el modelo usa dos hilos en vez de cuatro.
- **Resguardos:** si se acaba la memoria, el sistema cierra el proceso del modelo o este deja de responder por más de 2,5 minutos, se reinicia y sigue desde donde quedó, sin perder el texto. Mientras transcribe, la pantalla no se apaga (si el navegador lo permite), porque con la pantalla bloqueada el navegador congela la pestaña. Ante cualquier error, lo transcrito se guarda en el historial antes de mostrar el aviso.
- Un audio de una hora ocupa varios cientos de MB de memoria mientras se transcribe. En equipos con 8 GB de RAM puede fallar si hay muchas otras cosas abiertas.
- Las correcciones recordadas se aplican después de transcribir; no le enseñan nada al modelo.
- Los tiempos son por frase, no por palabra, así que el resaltado puede adelantarse o atrasarse un poco dentro de una frase.

## En prueba

Procesar varios tramos a la vez debería acelerar la transcripción en tarjetas gráficas dedicadas. Está desactivado por defecto y se prueba agregando `?lote=4` a la dirección. La consola del navegador muestra una tabla con el tiempo de cada lote.

## Desarrollo

```bash
npm install
npm run dev
```

`npm run build` deja la página estática en `dist/`. Se publica en Cloudflare (Workers con archivos estáticos, ver `wrangler.jsonc`) con cada cambio en `main`.

Archivos principales:

- `src/main.ts`: la página (estados, reproductor, revisión y corrección).
- `src/worker.ts`: carga el modelo y transcribe (confianza por token, lotes, reintentos).
- `src/audio.ts`: lectura del archivo, corte en tramos y conversión a WAV.
- `src/tokens.ts`: de tokens a palabras con su confianza y detección de repeticiones.
- `src/wave.ts`: la forma de onda (progreso, reproductor, zoom y elección de tramo).
- `src/bg.ts`: el fondo animado del panel.
- `src/export.ts`: Word y subtítulos.
- `src/history.ts`: el historial (IndexedDB).
- `src/decode.ts`: decodificación por pedazos de m4a, mp4 y mov.
- `src/bundle.ts`: el archivo para seguir en otro equipo (zip con los datos y el audio en MP3).

## Créditos

Hecho con apoyo de IA (Claude). Usa Whisper de OpenAI y Transformers.js de Hugging Face. Tipografías Bricolage Grotesque y Figtree. Compresión de audio con LAME (wasm-media-encoders). Lectura de MP4 con mp4box.js.
