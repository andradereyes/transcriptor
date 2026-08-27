import React, { useState, useEffect } from "react";
import { Header } from "./components/Header";
import { AudioUploader } from "./components/AudioUploader";
import { VocabularyManager } from "./components/VocabularyManager";
import { ProgressIndicator } from "./components/ProgressIndicator";
import { ErrorAlert } from "./components/ErrorAlert";
import { TranscriptionView } from "./components/TranscriptionView";
import { ComparisonView } from "./components/ComparisonView";
import { ApiKeyModal } from "./components/ApiKeyModal";
import {
  AudioFile,
  TranscriptionSingleResult,
  TranscriptionCompareResult,
  ProcessingStatus,
  ApiError,
} from "./types";
import {
  DEFAULT_VOCABULARY,
  loadSavedVocabulary,
  saveVocabulary,
} from "./utils/vocabulary";
import {
  getStoredApiKey,
  uploadAudioToGemini,
  transcribeAudioClient,
  deleteGeminiFile,
} from "./services/gemini";
import { Sparkles, ArrowRight, Sliders, Key } from "lucide-react";

export default function App() {
  const [audioFile, setAudioFile] = useState<AudioFile | null>(null);
  const [vocabulary, setVocabulary] = useState<string[]>(loadSavedVocabulary);
  const [useVocabularySwitch, setUseVocabularySwitch] = useState<boolean>(true);
  const [compareMode, setCompareMode] = useState<boolean>(false);
  const [status, setStatus] = useState<ProcessingStatus>("idle");
  const [error, setError] = useState<ApiError | null>(null);

  const [singleResult, setSingleResult] = useState<TranscriptionSingleResult | null>(null);
  const [compareResult, setCompareResult] = useState<TranscriptionCompareResult | null>(null);

  const [apiKey, setApiKey] = useState<string>(getStoredApiKey());
  const [isApiKeyModalOpen, setIsApiKeyModalOpen] = useState<boolean>(false);

  // Keep vocabulary synced with localStorage
  useEffect(() => {
    saveVocabulary(vocabulary);
  }, [vocabulary]);

  const handleFileSelect = (file: File) => {
    const previewUrl = URL.createObjectURL(file);
    setAudioFile({
      file,
      name: file.name,
      size: file.size,
      type: file.type,
      previewUrl,
    });
    // Clear prior results on new file
    setSingleResult(null);
    setCompareResult(null);
    setError(null);
  };

  const handleFileRemove = () => {
    if (audioFile?.previewUrl) {
      URL.revokeObjectURL(audioFile.previewUrl);
    }
    setAudioFile(null);
    setSingleResult(null);
    setCompareResult(null);
    setError(null);
  };

  const handleAddTerm = (term: string) => {
    const clean = term.trim();
    if (!clean) return;
    if (!vocabulary.includes(clean)) {
      setVocabulary((prev) => [...prev, clean]);
    }
  };

  const handleRemoveTerm = (index: number) => {
    setVocabulary((prev) => prev.filter((_, i) => i !== index));
  };

  const handleResetVocabulary = () => {
    setVocabulary(DEFAULT_VOCABULARY);
  };

  const handleKeySaved = (newKey: string) => {
    setApiKey(newKey);
    if (error && error.message.includes("API Key")) {
      setError(null);
    }
  };

  const startTranscription = async () => {
    if (!audioFile) return;

    // Check if API key is present
    const activeKey = apiKey || getStoredApiKey();
    if (!activeKey) {
      setIsApiKeyModalOpen(true);
      setError({
        statusCode: 401,
        message: "Por favor ingresa tu Gemini API Key para iniciar la transcripción.",
      });
      return;
    }

    setError(null);
    setStatus("uploading");

    let uploadedFileRef: { uri: string; name: string; mimeType: string } | null = null;

    try {
      // 1. Upload audio file directly from browser to Gemini Files API
      uploadedFileRef = await uploadAudioToGemini(audioFile.file, activeKey);

      // 2. Transcribe with Gemini 3.5 Transcribe
      setStatus(compareMode ? "comparing" : "transcribing");

      if (compareMode) {
        // Dual mode: Run transcription with and without vocabulary in parallel
        const [withVocabText, withoutVocabText] = await Promise.all([
          transcribeAudioClient(
            uploadedFileRef.uri,
            uploadedFileRef.mimeType,
            true,
            vocabulary,
            activeKey
          ),
          transcribeAudioClient(
            uploadedFileRef.uri,
            uploadedFileRef.mimeType,
            false,
            [],
            activeKey
          ),
        ]);

        setCompareResult({
          withVocabulary: withVocabText,
          withoutVocabulary: withoutVocabText,
          vocabularyApplied: vocabulary,
          filename: audioFile.name,
          timestamp: new Date().toISOString(),
        });
        setSingleResult(null);
      } else {
        // Single mode
        const text = await transcribeAudioClient(
          uploadedFileRef.uri,
          uploadedFileRef.mimeType,
          useVocabularySwitch,
          vocabulary,
          activeKey
        );

        setSingleResult({
          text,
          useVocabulary: useVocabularySwitch,
          vocabularyApplied: useVocabularySwitch ? vocabulary : [],
          filename: audioFile.name,
          timestamp: new Date().toISOString(),
        });
        setCompareResult(null);
      }

      setStatus("completed");
    } catch (err: any) {
      console.error("Transcription error:", err);
      const isRateLimit =
        err?.statusCode === 429 ||
        err?.isRateLimit === true ||
        (typeof err?.message === "string" && err.message.includes("429"));

      setError({
        statusCode: err?.statusCode || 500,
        isRateLimit,
        message:
          err?.message ||
          (isRateLimit
            ? "Límite de solicitudes alcanzado (Error 429). Por favor espera un momento y vuelve a intentar."
            : "No fue posible conectar con el servicio de transcripción de Gemini."),
      });
      setStatus("error");
    } finally {
      // Clean up uploaded audio file from Gemini project
      if (uploadedFileRef?.name) {
        deleteGeminiFile(uploadedFileRef.name, activeKey);
      }
    }
  };

  const isBusy = status === "uploading" || status === "transcribing" || status === "comparing";

  return (
    <div className="min-h-screen bg-[#F8FAFC] text-slate-900 flex flex-col font-sans">
      <Header
        hasKey={Boolean(apiKey)}
        onOpenApiKeyModal={() => setIsApiKeyModalOpen(true)}
      />

      <main className="flex-1 max-w-7xl w-full mx-auto p-4 sm:p-6 lg:p-8 flex flex-col gap-6">
        {/* Intro banner */}
        <div className="bg-white rounded-xl border border-slate-200 p-5 sm:p-6 shadow-sm">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
            <div>
              <h2 className="text-base sm:text-lg font-bold text-slate-900">
                Transcripción Especializada para Clases en Chile
              </h2>
              <p className="text-xs sm:text-sm text-slate-500 mt-1 max-w-3xl leading-relaxed">
                Ejecuta directamente en tu navegador el modelo <code className="px-1.5 py-0.5 rounded bg-blue-50 text-blue-700 font-mono text-xs font-semibold">gemini-3.5-transcribe</code> con
                la Interactions API (<span className="font-semibold text-slate-700">es-419</span>, modo <span className="font-semibold text-slate-700">verbatim</span>) y
                vocabulario legal y técnico de salud ocupacional chilena.
              </p>
            </div>

            {/* Quick stats pill */}
            <div className="flex items-center gap-2 shrink-0">
              <button
                onClick={() => setIsApiKeyModalOpen(true)}
                className="px-3.5 py-2 rounded-lg bg-slate-50 hover:bg-slate-100 border border-slate-200 text-xs transition-colors flex items-center gap-2"
                title="Configurar clave de API"
              >
                <Key className={`w-3.5 h-3.5 ${apiKey ? "text-emerald-600" : "text-amber-500"}`} />
                <div className="text-left">
                  <span className="text-slate-400 block text-[10px] uppercase font-bold tracking-wider">
                    API Key
                  </span>
                  <span className="font-semibold text-slate-800">
                    {apiKey ? "Configurada" : "Sin configurar"}
                  </span>
                </div>
              </button>
            </div>
          </div>
        </div>

        {/* Configuration & Inputs Grid */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          {/* Audio Upload & Controls (Col 5) */}
          <div className="lg:col-span-5 flex flex-col gap-6">
            <AudioUploader
              audioFile={audioFile}
              onFileSelect={handleFileSelect}
              onFileRemove={handleFileRemove}
              disabled={isBusy}
            />

            {/* Mode Controls Card */}
            <div className="bg-white p-5 rounded-xl border border-slate-200 shadow-sm">
              <h2 className="text-xs font-bold uppercase tracking-wider text-slate-500 mb-4 flex items-center gap-2">
                <Sliders className="h-4 w-4 text-blue-600" />
                <span>Modalidad de Transcripción</span>
              </h2>

              {/* Mode 1: Vocabulary Switch */}
              <div className="space-y-3">
                <div className="flex items-center justify-between p-3 bg-slate-50 rounded-lg border border-slate-100">
                  <div className="pr-3">
                    <label className="text-xs font-bold text-slate-800 cursor-pointer flex items-center gap-1.5">
                      <span>Vocabulario Personalizado</span>
                      {useVocabularySwitch && (
                        <span className="px-1.5 py-0.2 rounded bg-blue-100 text-blue-800 text-[10px] font-bold">
                          ACTIVO
                        </span>
                      )}
                    </label>
                    <p className="text-[11px] text-slate-500 mt-0.5">
                      Prioriza términos legales, siglas y autores chilenos guardados.
                    </p>
                  </div>
                  <label className="relative inline-flex items-center cursor-pointer shrink-0">
                    <input
                      type="checkbox"
                      checked={useVocabularySwitch}
                      onChange={(e) => setUseVocabularySwitch(e.target.checked)}
                      disabled={compareMode || isBusy}
                      className="sr-only peer"
                    />
                    <div className="w-9 h-5 bg-slate-200 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-slate-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-blue-600 peer-disabled:opacity-50"></div>
                  </label>
                </div>

                {/* Mode 2: Side-by-Side Comparison Switch */}
                <div className="flex items-center justify-between p-3 bg-slate-50 rounded-lg border border-slate-100">
                  <div className="pr-3">
                    <label className="text-xs font-bold text-slate-800 cursor-pointer flex items-center gap-1.5">
                      <span>Comparación Lado a Lado</span>
                      {compareMode && (
                        <span className="px-1.5 py-0.2 rounded bg-blue-100 text-blue-800 text-[10px] font-bold">
                          DUAL
                        </span>
                      )}
                    </label>
                    <p className="text-[11px] text-slate-500 mt-0.5">
                      Ejecuta el mismo audio con y sin vocabulario para ver la diferencia.
                    </p>
                  </div>
                  <label className="relative inline-flex items-center cursor-pointer shrink-0">
                    <input
                      type="checkbox"
                      checked={compareMode}
                      onChange={(e) => setCompareMode(e.target.checked)}
                      disabled={isBusy}
                      className="sr-only peer"
                    />
                    <div className="w-9 h-5 bg-slate-200 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-slate-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-blue-600 peer-disabled:opacity-50"></div>
                  </label>
                </div>
              </div>

              {/* Action CTA Button */}
              <div className="mt-5">
                <button
                  onClick={startTranscription}
                  disabled={!audioFile || isBusy}
                  className={`w-full py-2.5 px-4 rounded-lg font-bold text-xs sm:text-sm text-white flex items-center justify-center gap-2 shadow-sm transition-all ${
                    !audioFile || isBusy
                      ? "bg-slate-300 cursor-not-allowed text-slate-500"
                      : "bg-blue-600 hover:bg-blue-700 active:scale-[0.99]"
                  }`}
                >
                  <Sparkles className="h-4 w-4" />
                  <span>
                    {isBusy
                      ? "Procesando transcripción..."
                      : compareMode
                      ? "Transcribir y Comparar Lado a Lado"
                      : useVocabularySwitch
                      ? "Transcribir con Vocabulario"
                      : "Transcribir sin Vocabulario"}
                  </span>
                  {!isBusy && <ArrowRight className="h-4 w-4 ml-1" />}
                </button>
              </div>
            </div>
          </div>

          {/* Vocabulary Manager (Col 7) */}
          <div className="lg:col-span-7">
            <VocabularyManager
              vocabulary={vocabulary}
              onAddTerm={handleAddTerm}
              onRemoveTerm={handleRemoveTerm}
              onResetDefault={handleResetVocabulary}
              disabled={isBusy}
            />
          </div>
        </div>

        {/* Progress feedback */}
        <ProgressIndicator status={status} isCompareMode={compareMode} />

        {/* Error Feedback */}
        <ErrorAlert
          error={error}
          onRetry={startTranscription}
          onDismiss={() => setError(null)}
        />

        {/* Results Area */}
        {singleResult && (
          <div>
            <TranscriptionView
              result={singleResult}
              allVocabulary={vocabulary}
            />
          </div>
        )}

        {compareResult && (
          <div>
            <ComparisonView result={compareResult} />
          </div>
        )}
      </main>

      {/* API Key Modal */}
      <ApiKeyModal
        isOpen={isApiKeyModalOpen}
        onClose={() => setIsApiKeyModalOpen(false)}
        onKeySaved={handleKeySaved}
      />
    </div>
  );
}
