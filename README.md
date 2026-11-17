# Transcriptor

Transcribe audios en español directamente en el navegador, con Whisper. El audio no sale del computador: no hay servidor, ni cuenta, ni límite de minutos.

Lo hice para transcribir mis clases. Reemplaza una versión anterior que dependía de un modelo de Google en vista previa y fallaba cuando había mucha demanda.

## Qué hace (por ahora)

- Transcribe en español fijo, sin detección automática de idioma.
- Marca con un subrayado las palabras de las que el modelo no está seguro, para revisar solo esas. El umbral se puede mover.
- Al hacer clic en una palabra, el audio salta a ese momento.
- Copia el texto o lo descarga como `.txt` con marcas de tiempo.

Está en una etapa temprana. Lo que viene: corregir el texto, vocabulario propio que aprende de las correcciones, exportar a Word y subtítulos, y un modo que usa un servicio externo para computadores lentos.

## Cómo funciona

- **Modelo:** Whisper large-v3-turbo (o small/base en computadores débiles), versión ONNX de [onnx-community](https://huggingface.co/onnx-community), ejecutado con [Transformers.js](https://github.com/huggingface/transformers.js) sobre WebGPU. Se descarga una vez (~1,4 GB el grande) y queda en la caché del navegador.
- **Audio largo:** Whisper procesa 30 segundos a la vez. El audio se corta en tramos de menos de 30 s, siempre en el punto más silencioso entre los 18 y los 29,5 s, para no partir palabras. Los tramos sin voz se saltan, porque Whisper tiende a inventar frases en el silencio.
- **Palabras dudosas:** durante la generación se guarda la probabilidad que el modelo le dio a cada token. Una palabra es tan segura como su token menos seguro. La puntuación no cuenta.

## Requisitos

- Chrome o Edge reciente, con WebGPU. Sin WebGPU funciona solo con el procesador y es muy lento.
- Para el modelo grande, una tarjeta gráfica con unos 4 GB de memoria o más. En computadores con gráfica integrada conviene el modelo mediano, y aun así va a tardar más que la duración del audio.
- Un audio de una hora ocupa más de 1 GB de memoria por un momento al leerlo. En computadores con 8 GB de RAM puede fallar.

## Desarrollo

```bash
npm install
npm run dev
```

`npm run build` deja la página estática en `dist/`.

## Créditos

Hecho con ayuda de IA (Claude). Usa Whisper de OpenAI y Transformers.js de Hugging Face.
