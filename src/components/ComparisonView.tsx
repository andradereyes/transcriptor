import React, { useState, useMemo } from "react";
import {
  Copy,
  Check,
  Download,
  Columns,
  Sparkles,
  BookMarked,
  FileText,
  Highlighter,
} from "lucide-react";
import { TranscriptionCompareResult } from "../types";
import { downloadAsTxt, countOccurrences, escapeRegExp } from "../utils/vocabulary";

interface ComparisonViewProps {
  result: TranscriptionCompareResult;
}

export const ComparisonView: React.FC<ComparisonViewProps> = ({ result }) => {
  const [copiedWith, setCopiedWith] = useState(false);
  const [copiedWithout, setCopiedWithout] = useState(false);
  const [highlightDifferences, setHighlightDifferences] = useState(true);

  // Term occurrence analysis for both
  const termAnalysis = useMemo(() => {
    const terms = result.vocabularyApplied || [];
    return terms.map((term) => {
      const countWith = countOccurrences(result.withVocabulary, term);
      const countWithout = countOccurrences(result.withoutVocabulary, term);
      return {
        term,
        countWith,
        countWithout,
        difference: countWith - countWithout,
      };
    });
  }, [result.withVocabulary, result.withoutVocabulary, result.vocabularyApplied]);

  const termsBenefited = termAnalysis.filter((t) => t.countWith > t.countWithout);

  const handleCopyWith = async () => {
    try {
      await navigator.clipboard.writeText(result.withVocabulary);
      setCopiedWith(true);
      setTimeout(() => setCopiedWith(false), 2000);
    } catch (e) {
      console.error("Error copying:", e);
    }
  };

  const handleCopyWithout = async () => {
    try {
      await navigator.clipboard.writeText(result.withoutVocabulary);
      setCopiedWithout(true);
      setTimeout(() => setCopiedWithout(false), 2000);
    } catch (e) {
      console.error("Error copying:", e);
    }
  };

  const handleDownloadCombined = () => {
    const combinedContent = [
      "============================================================",
      "COMPARACIÓN DE TRANSCRIPCIÓN: CON VS SIN VOCABULARIO",
      "Modelo: gemini-3.5-transcribe (Interactions API es-419)",
      `Archivo: ${result.filename}`,
      `Fecha: ${new Date(result.timestamp).toLocaleString("es-CL")}`,
      "============================================================\n\n",
      "--- [1] TRANSCRIPCIÓN CON VOCABULARIO TÉCNICO PERSONALIZADO ---",
      `Términos provistos: ${result.vocabularyApplied.join(", ")}\n`,
      result.withVocabulary,
      "\n\n============================================================\n",
      "--- [2] TRANSCRIPCIÓN SIN VOCABULARIO (ESTÁNDAR) ---\n",
      result.withoutVocabulary,
    ].join("\n");

    const cleanFilename = (result.filename || "audio")
      .replace(/\.[^/.]+$/, "")
      .replace(/\s+/g, "_");
    downloadAsTxt(combinedContent, `${cleanFilename}_comparacion_transcripcion.txt`);
  };

  const renderWithHighlights = (text: string, isWithVocab: boolean) => {
    if (!highlightDifferences || result.vocabularyApplied.length === 0) {
      return text;
    }

    const terms = [...result.vocabularyApplied].sort((a, b) => b.length - a.length);
    const pattern = new RegExp(`(${terms.map(escapeRegExp).join("|")})`, "gi");
    const parts = text.split(pattern);

    return parts.map((part, idx) => {
      const isMatch = terms.some((t) => t.toLowerCase() === part.toLowerCase());
      if (isMatch) {
        return (
          <span
            key={idx}
            className={
              isWithVocab
                ? "bg-yellow-100 border-b border-yellow-400 text-slate-900 font-medium px-0.5"
                : "bg-amber-100/70 border-b border-amber-300 text-slate-700 px-0.5"
            }
          >
            {part}
          </span>
        );
      }
      return part;
    });
  };

  return (
    <div className="bg-white rounded-xl border border-slate-200 shadow-sm flex flex-col flex-1 overflow-hidden transition-all">
      {/* Top action bar with tabs */}
      <div className="min-h-14 border-b border-slate-100 flex flex-wrap items-center justify-between px-4 sm:px-6 py-2 sm:py-0 bg-slate-50/50 shrink-0 gap-2">
        <div className="flex items-center gap-4">
          <div className="px-3 py-2 text-xs sm:text-sm font-semibold border-b-2 border-blue-600 text-blue-600 flex items-center gap-1.5">
            <Columns className="w-4 h-4" />
            <span>Vista Comparativa</span>
          </div>

          <button
            onClick={() => setHighlightDifferences(!highlightDifferences)}
            className={`text-xs font-medium px-2.5 py-1 rounded-md border transition-all ${
              highlightDifferences
                ? "bg-blue-50 border-blue-200 text-blue-700"
                : "bg-white border-slate-200 text-slate-500 hover:text-slate-700"
            }`}
          >
            <span className="flex items-center gap-1">
              <Highlighter className="w-3 h-3" />
              {highlightDifferences ? "Resaltado activo" : "Sin resaltado"}
            </span>
          </button>
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={handleCopyWith}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold border border-slate-200 rounded-lg hover:bg-white bg-slate-100 text-slate-700 transition-all shadow-2xs"
          >
            {copiedWith ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5 text-slate-500" />}
            <span>{copiedWith ? "Copiado" : "Copiar"}</span>
          </button>

          <button
            onClick={handleDownloadCombined}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold bg-slate-900 text-white rounded-lg hover:bg-slate-800 transition-all shadow-2xs"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Descargar .txt</span>
          </button>
        </div>
      </div>

      {/* Impact summary banner if terms detected */}
      {termsBenefited.length > 0 && (
        <div className="bg-blue-50/60 border-b border-blue-100 px-6 py-2.5 text-xs text-blue-900 flex items-center gap-2 flex-wrap">
          <Sparkles className="h-4 w-4 text-blue-600 shrink-0" />
          <span className="font-semibold text-blue-950">Mejoras de Reconocimiento Verificadas:</span>
          <div className="flex flex-wrap gap-1.5">
            {termsBenefited.map((item, idx) => (
              <span
                key={idx}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-white border border-blue-200 text-blue-800 text-[11px] font-medium"
              >
                <span>{item.term}</span>
                <span className="text-[10px] text-blue-600 font-mono">
                  ({item.countWith}x con vocabulario)
                </span>
              </span>
            ))}
          </div>
        </div>
      )}

      {/* Side by side columns */}
      <div className="flex-1 grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:divide-x divide-slate-100 overflow-hidden">
        {/* Column 1: Without Vocab */}
        <div className="flex flex-col overflow-hidden">
          <div className="p-3 bg-white text-[10px] font-bold uppercase text-slate-400 border-b border-slate-50 flex justify-between items-center">
            <span>Transmisión Estándar</span>
            <span className="text-slate-400 font-normal">(Sin Vocabulario)</span>
          </div>
          <div className="flex-1 p-6 overflow-y-auto text-sm leading-relaxed text-slate-600 font-serif italic bg-slate-50/40 whitespace-pre-wrap">
            {renderWithHighlights(result.withoutVocabulary, false)}
          </div>
        </div>

        {/* Column 2: With Vocab */}
        <div className="flex flex-col overflow-hidden bg-white">
          <div className="p-3 bg-white text-[10px] font-bold uppercase text-blue-600 border-b border-slate-50 flex justify-between items-center">
            <span>Optimizado para Chile (es-419)</span>
            <span className="bg-blue-100 text-blue-700 px-2 py-0.5 rounded-full text-[10px] font-bold">
              Vocabulario Activo
            </span>
          </div>
          <div className="flex-1 p-6 overflow-y-auto text-sm leading-relaxed text-slate-800 font-serif whitespace-pre-wrap">
            {renderWithHighlights(result.withVocabulary, true)}
          </div>
        </div>
      </div>
    </div>
  );
};
