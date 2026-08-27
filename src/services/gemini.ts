/**
 * Client-Side Gemini Service
 * 
 * WARNING: All API calls and Files API uploads are executed directly from the client's browser
 * as explicitly requested by the user for a 100% static frontend architecture.
 */

const API_KEY_STORAGE_KEY = "gemini_api_key";

export function getStoredApiKey(): string {
  if (typeof window === "undefined") return "";
  const stored = localStorage.getItem(API_KEY_STORAGE_KEY);
  if (stored && stored.trim()) return stored.trim();
  
  // Fallback to environment variable if configured during build/dev
  const envKey = (import.meta as any).env?.VITE_GEMINI_API_KEY;
  if (envKey && typeof envKey === "string" && envKey.trim()) {
    return envKey.trim();
  }
  return "";
}

export function saveStoredApiKey(key: string): void {
  if (typeof window === "undefined") return;
  if (key && key.trim()) {
    localStorage.setItem(API_KEY_STORAGE_KEY, key.trim());
  } else {
    localStorage.removeItem(API_KEY_STORAGE_KEY);
  }
}

export function hasApiKey(): boolean {
  return getStoredApiKey().length > 0;
}

export interface UploadedFileResponse {
  uri: string;
  name: string; // e.g. "files/xyz123"
  mimeType: string;
}

/**
 * Uploads an audio file directly from the browser to Google Gemini Files API.
 */
export async function uploadAudioToGemini(
  file: File,
  apiKey: string
): Promise<UploadedFileResponse> {
  const mimeType = file.type || "audio/mp3";
  const size = file.size;

  // Step 1: Initiate resumable upload session
  const initRes = await fetch(
    `https://generativelanguage.googleapis.com/upload/v1beta/files?key=${apiKey}`,
    {
      method: "POST",
      headers: {
        "X-Goog-Upload-Protocol": "resumable",
        "X-Goog-Upload-Command": "start",
        "X-Goog-Upload-Header-Content-Length": size.toString(),
        "X-Goog-Upload-Header-Content-Type": mimeType,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        file: {
          display_name: file.name,
        },
      }),
    }
  );

  if (!initRes.ok) {
    let errBody: any = {};
    try {
      errBody = await initRes.json();
    } catch (_) {}
    const errorMsg =
      errBody?.error?.message ||
      `Error al iniciar subida a Files API (Status ${initRes.status})`;
    throw {
      statusCode: initRes.status,
      isRateLimit: initRes.status === 429,
      message: errorMsg,
    };
  }

  const uploadUrl =
    initRes.headers.get("x-goog-upload-url") ||
    initRes.headers.get("Location") ||
    initRes.headers.get("location");

  if (!uploadUrl) {
    throw {
      statusCode: 500,
      message: "No se recibió la URL de subida de la Files API de Gemini.",
    };
  }

  // Step 2: Upload file bytes directly
  const uploadRes = await fetch(uploadUrl, {
    method: "POST",
    headers: {
      "Content-Length": size.toString(),
      "X-Goog-Upload-Offset": "0",
      "X-Goog-Upload-Command": "upload, finalize",
    },
    body: file,
  });

  if (!uploadRes.ok) {
    let errBody: any = {};
    try {
      errBody = await uploadRes.json();
    } catch (_) {}
    const errorMsg =
      errBody?.error?.message ||
      `Error al subir archivo a Gemini (Status ${uploadRes.status})`;
    throw {
      statusCode: uploadRes.status,
      isRateLimit: uploadRes.status === 429,
      message: errorMsg,
    };
  }

  const uploadData = await uploadRes.json();
  const fileInfo = uploadData.file;

  if (!fileInfo || !fileInfo.uri) {
    throw {
      statusCode: 500,
      message: "Respuesta inválida de Gemini Files API.",
    };
  }

  // Check state and wait if processing
  if (fileInfo.state === "PROCESSING") {
    let attempts = 0;
    while (attempts < 20) {
      await new Promise((r) => setTimeout(r, 1500));
      attempts++;
      const checkRes = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/${fileInfo.name}?key=${apiKey}`
      );
      if (checkRes.ok) {
        const checkData = await checkRes.json();
        if (checkData.state === "ACTIVE") {
          return {
            uri: checkData.uri || fileInfo.uri,
            name: checkData.name || fileInfo.name,
            mimeType: checkData.mimeType || mimeType,
          };
        } else if (checkData.state === "FAILED") {
          throw {
            statusCode: 500,
            message: "El procesamiento del archivo de audio en Gemini falló.",
          };
        }
      }
    }
  }

  return {
    uri: fileInfo.uri,
    name: fileInfo.name,
    mimeType: fileInfo.mimeType || mimeType,
  };
}

/**
 * Deletes a file from Gemini Files API to clean up temporary resources.
 */
export async function deleteGeminiFile(
  fileName: string,
  apiKey: string
): Promise<void> {
  try {
    if (!fileName || !apiKey) return;
    const cleanName = fileName.startsWith("files/") ? fileName : `files/${fileName}`;
    await fetch(
      `https://generativelanguage.googleapis.com/v1beta/${cleanName}?key=${apiKey}`,
      { method: "DELETE" }
    );
  } catch (e) {
    console.warn("Could not delete temporary Gemini file:", e);
  }
}

/**
 * Calls Gemini 3.5 Transcribe with Interactions API directly from the browser.
 */
export async function transcribeAudioClient(
  fileUri: string,
  mimeType: string,
  useCustomVocabulary: boolean,
  vocabularyList: string[],
  apiKey: string
): Promise<string> {
  const transcriptionConfig: any = {
    language_codes: ["es-419"],
    mode: {
      type: "verbatim",
    },
  };

  if (useCustomVocabulary && Array.isArray(vocabularyList) && vocabularyList.length > 0) {
    const cleanedVocab = vocabularyList
      .map((v) => v.trim())
      .filter((v) => v.length > 0);
    if (cleanedVocab.length > 0) {
      transcriptionConfig.custom_vocabulary = cleanedVocab;
    }
  }

  const payload = {
    model: "gemini-3.5-transcribe",
    input: [
      {
        type: "audio",
        uri: fileUri,
        mime_type: mimeType || "audio/mp3",
      },
    ],
    generation_config: {
      transcription_config: transcriptionConfig,
    },
  };

  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/interactions?key=${apiKey}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    }
  );

  let responseData: any = {};
  try {
    responseData = await response.json();
  } catch (_) {}

  if (!response.ok) {
    const is429 = response.status === 429;
    const msg =
      responseData?.error?.message ||
      (is429
        ? "Límite de solicitudes de API alcanzado (429). Por favor espera unos segundos."
        : `Error de Gemini API (${response.status})`);

    throw {
      statusCode: response.status,
      isRateLimit: is429,
      message: msg,
    };
  }

  // Extract transcription text from Interactions API response
  let transcriptionText = "";
  if (Array.isArray(responseData.outputs)) {
    for (const out of responseData.outputs) {
      if (typeof out === "string") {
        transcriptionText += out;
      } else if (out && typeof out.text === "string") {
        transcriptionText += out.text;
      } else if (out && typeof out.data === "string") {
        transcriptionText += out.data;
      }
    }
  } else if (typeof responseData.output === "string") {
    transcriptionText = responseData.output;
  } else if (responseData.output && typeof responseData.output.text === "string") {
    transcriptionText = responseData.output.text;
  } else if (responseData.text && typeof responseData.text === "string") {
    transcriptionText = responseData.text;
  } else if (
    responseData.candidates &&
    Array.isArray(responseData.candidates) &&
    responseData.candidates[0]?.content?.parts
  ) {
    transcriptionText = responseData.candidates[0].content.parts
      .map((p: any) => p.text || "")
      .join("");
  }

  if (!transcriptionText.trim()) {
    transcriptionText = "[No se detectó contenido de audio transcrito]";
  }

  return transcriptionText.trim();
}
