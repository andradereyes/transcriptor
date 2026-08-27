import React, { useState, useMemo } from "react";
import {
  Copy,
  Check,
  Download,
  FileText,
  Highlighter,
  ZoomIn,
  ZoomOut,
  Sparkles,
  Share2,
} from "lucide-react";
import { TranscriptionSingleResult } from "../types";
import { downloadAsTxt, countOccurrences, escapeRegExp } from "../utils/vocabulary";

interface TranscriptionViewProps {
  result: TranscriptionSingleResult;
  allVocabulary: string[];
}

export const TranscriptionView: React.FC<TranscriptionViewProps> = ({
  result,
  allVocabulary,
}) => {
  const [copied, setCopied] = useState(false);
  const [highlightTerms, setHighlightTerms] = useState(true);
  const [fontSize, setFontSize] = useState<"sm" | "base" | "lg">("base");

  const wordCount = useMemo(() => {
    return result.text.trim().split(/\s+/).filter(Boolean).length;
  }, [result.text]);

  const charCount = result.text.length;

  // Find occurrences of terms in this transcription
  const matchedTerms = useMemo(() => {
    const list = result.useVocabulary ? result.vocabularyApplied : allVocabulary;
    const found: { term: string; count: number }[] = [];
    list.forEach((t) => {
      const count = countOccurrences(result.text, t);
      if (count > 0) {
        found.push({ term: t, count });
      }
    });
    return found;
  }, [result.text, result.useVocabulary, result.vocabularyApplied, allVocabulary]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(result.text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (e) {
      console.error("Error copying text:", e);
    }
  };

  const handleDownload = () => {
    const header = [
      "============================================================",
      "TRANSCRIPCIÓN DE CLASE - ESPAÑOL CHILENO (VERBATIM)",
      "============================================================",
      `Archivo: ${result.filename}`,
      `Fecha: ${new Date(result.timestamp).toLocaleString("es-CL")}`,
      `Modo: ${result.useVocabulary ? "Con Vocabulario Especializado" : "Sin Vocabulario"}`,
      `Modelo: gemini-3.5-transcribe (Interactions API es-419)`,
      result.useVocabulary
        ? `Términos cargados: ${result.vocabularyApplied.join(", ")}`
        : "",
      "============================================================\n\n",
    ]
      .filter(Boolean)
      .join("\n");

    const fullContent = header + result.text;
    const filenameClean = (result.filename || "transcripcion")
      .replace(/\.[^/.]+$/, "")
      .replace(/\s+/g, "_");
    downloadAsTxt(fullContent, `${filenameClean}_transcripcion.txt`);
  };

  // Render text with optional highlighted custom vocabulary tags
  const renderHighlightedText = () => {
    if (!highlightTerms || matchedTerms.length === 0) {
      return result.text;
    }

    const termsToHighlight = matchedTerms.map((m) => m.term);
    // Sort terms by length descending to match longer multi-word phrases first
    const sortedTerms = [...termsToHighlight].sort((a, b) => b.length - a.length);
    const pattern = new RegExp(`(${sortedTerms.map(escapeRegExp).join("|")})`, "gi");

    const parts = result.text.split(pattern);

    return parts.map((part, index) => {
      const isMatch = termsToHighlight.some(
        (t) => t.toLowerCase() === part.toLowerCase()
      );

      if (isMatch) {
        return (
          <span
            key={index}
            className="bg-yellow-100 border-b border-yellow-400 text-slate-900 font-medium px-0.5"
            title="Término técnico detectado del vocabulario"
          >
            {part}
          </span>
        );
      }
      return part;
    });
  };

  const fontSizeClasses = {
    sm: "text-xs sm:text-sm leading-relaxed",
    base: "text-sm sm:text-base leading-relaxed",
    lg: "text-base sm:text-lg leading-loose",
  };

  return (
    <div className="bg-white rounded-xl border border-slate-200 shadow-sm flex flex-col flex-1 overflow-hidden transition-all">
      {/* Header controls and tabs */}
      <div className="min-h-14 border-b border-slate-100 flex flex-wrap items-center justify-between px-4 sm:px-6 py-2 sm:py-0 bg-slate-50/50 shrink-0 gap-2">
        <div className="flex items-center gap-4">
          <div className="px-3 py-2 text-xs sm:text-sm font-semibold border-b-2 border-blue-600 text-blue-600 flex items-center gap-1.5">
            <FileText className="w-4 h-4" />
            <span>Transcripción Verbatim</span>
          </div>

          <span
            className={`text-[11px] font-semibold px-2 py-0.5 rounded-full border ${
              result.useVocabulary
                ? "bg-blue-50 text-blue-700 border-blue-200"
                : "bg-slate-100 text-slate-600 border-slate-200"
            }`}
          >
            {result.useVocabulary ? "Vocabulario Activo" : "Modo Estándar"}
          </span>
        </div>

        {/* Action Toolbar */}
        <div className="flex items-center gap-2">
          {/* Highlight toggle */}
          <button
            onClick={() => setHighlightTerms(!highlightTerms)}
            className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium border transition-all ${
              highlightTerms
                ? "bg-blue-50 border-blue-200 text-blue-700"
                : "bg-white border-slate-200 text-slate-600 hover:bg-slate-50"
            }`}
            title="Resaltar términos técnicos encontrados en la clase"
          >
            <Highlighter className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Resaltar</span>
            {matchedTerms.length > 0 && (
              <span className="ml-0.5 px-1.5 py-0.2 rounded-full bg-blue-200 text-blue-800 text-[10px] font-bold">
                {matchedTerms.length}
              </span>
            )}
          </button>

          {/* Font Zoom */}
          <div className="flex items-center bg-white border border-slate-200 rounded-lg p-0.5">
            <button
              onClick={() => setFontSize(fontSize === "lg" ? "base" : "sm")}
              className="p-1 text-slate-500 hover:text-slate-800 hover:bg-slate-100 rounded"
              title="Reducir tamaño de fuente"
            >
              <ZoomOut className="h-3.5 w-3.5" />
            </button>
            <button
              onClick={() => setFontSize(fontSize === "sm" ? "base" : "lg")}
              className="p-1 text-slate-500 hover:text-slate-800 hover:bg-slate-100 rounded"
              title="Aumentar tamaño de fuente"
            >
              <ZoomIn className="h-3.5 w-3.5" />
            </button>
          </div>

          {/* Copy button */}
          <button
            onClick={handleCopy}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold border border-slate-200 rounded-lg hover:bg-white bg-slate-100 text-slate-700 transition-all shadow-2xs"
          >
            {copied ? (
              <>
                <Check className="h-3.5 w-3.5 text-emerald-600" />
                <span className="text-emerald-700">Copiado</span>
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5 text-slate-500" />
                <span>Copiar</span>
              </>
            )}
          </button>

          {/* Download button */}
          <button
            onClick={handleDownload}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold bg-slate-900 text-white rounded-lg hover:bg-slate-800 transition-all shadow-2xs"
          >
            <Download className="h-3.5 w-3.5" />
            <span>Descargar .txt</span>
          </button>
        </div>
      </div>

      {/* Matched terms summary bar */}
      {matchedTerms.length > 0 && highlightTerms && (
        <div className="bg-slate-50 border-b border-slate-100 px-6 py-2 flex items-center justify-between gap-2 overflow-x-auto text-xs">
          <div className="flex items-center gap-2 text-xs text-slate-600 shrink-0">
            <Sparkles className="h-3.5 w-3.5 text-blue-600" />
            <span className="font-semibold text-slate-700">Términos Identificados ({matchedTerms.length}):</span>
          </div>
          <div className="flex items-center gap-1.5 flex-nowrap py-0.5">
            {matchedTerms.map((item, idx) => (
              <span
                key={idx}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-white border border-slate-200 text-slate-700 text-[11px] font-medium shrink-0"
              >
                <span>{item.term}</span>
                <span className="text-[10px] text-blue-600 font-bold">
                  ×{item.count}
                </span>
              </span>
            ))}
          </div>
        </div>
      )}

      {/* Main transcription body */}
      <div className="flex-1 p-6 sm:p-8 overflow-y-auto bg-white">
        <div
          className={`${fontSizeClasses[fontSize]} text-slate-800 whitespace-pre-wrap font-serif leading-relaxed`}
        >
          {renderHighlightedText()}
        </div>
      </div>

      {/* Bottom status bar */}
      <div className="bg-slate-50/70 border-t border-slate-100 px-6 py-2.5 flex items-center justify-between text-xs text-slate-500">
        <span>{wordCount.toLocaleString("es-CL")} palabras • {charCount.toLocaleString("es-CL")} caracteres</span>
        <span>Español Chileno (es-419) • gemini-3.5-transcribe</span>
      </div>
    </div>
  );
};
