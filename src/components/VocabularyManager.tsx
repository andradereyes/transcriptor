import React, { useState } from "react";
import { BookMarked, Plus, X, RotateCcw, Search, Sparkles, Tag } from "lucide-react";
import { DEFAULT_VOCABULARY } from "../utils/vocabulary";

interface VocabularyManagerProps {
  vocabulary: string[];
  onAddTerm: (term: string) => void;
  onRemoveTerm: (index: number) => void;
  onResetDefault: () => void;
  disabled?: boolean;
}

export const VocabularyManager: React.FC<VocabularyManagerProps> = ({
  vocabulary,
  onAddTerm,
  onRemoveTerm,
  onResetDefault,
  disabled = false,
}) => {
  const [newTerm, setNewTerm] = useState("");
  const [searchTerm, setSearchTerm] = useState("");
  const [isInputOpen, setIsInputOpen] = useState(false);

  const handleAdd = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTerm.trim() || disabled) return;

    // Handle comma or newline separated entries
    const items = newTerm
      .split(/[,\n]/)
      .map((t) => t.trim())
      .filter((t) => t.length > 0);

    items.forEach((item) => {
      onAddTerm(item);
    });

    setNewTerm("");
  };

  const filteredVocabulary = vocabulary.filter((term) =>
    term.toLowerCase().includes(searchTerm.toLowerCase())
  );

  return (
    <div className="bg-white p-5 rounded-xl border border-slate-200 shadow-sm flex flex-col h-full overflow-hidden transition-all">
      {/* Header */}
      <div className="flex items-center justify-between mb-4">
        <div className="flex items-center gap-2">
          <h2 className="text-xs font-bold uppercase tracking-wider text-slate-500 flex items-center gap-2">
            <BookMarked className="h-4 w-4 text-blue-600" />
            <span>Vocabulario Clave</span>
          </h2>
          <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-blue-50 text-blue-700 border border-blue-100">
            {vocabulary.length}
          </span>
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={() => setIsInputOpen(!isInputOpen)}
            disabled={disabled}
            className="text-blue-600 hover:text-blue-700 text-xs font-bold transition-colors"
          >
            {isInputOpen ? "Cerrar" : "+ Agregar"}
          </button>

          <button
            onClick={onResetDefault}
            disabled={disabled}
            className="text-slate-400 hover:text-slate-600 text-xs p-1 transition-colors"
            title="Restaurar vocabulario sugerido"
          >
            <RotateCcw className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Input to add terms */}
      {isInputOpen && (
        <form onSubmit={handleAdd} className="flex gap-2 mb-3 animate-fadeIn">
          <div className="relative flex-1">
            <input
              type="text"
              value={newTerm}
              onChange={(e) => setNewTerm(e.target.value)}
              placeholder="Ej: Ley Karin, Fonasa (separar con comas)"
              disabled={disabled}
              autoFocus
              className="w-full px-3 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg focus:bg-white focus:outline-none focus:ring-1 focus:ring-blue-500 focus:border-blue-500 transition-all"
            />
          </div>
          <button
            type="submit"
            disabled={!newTerm.trim() || disabled}
            className="px-3 py-1.5 bg-blue-600 hover:bg-blue-700 disabled:bg-slate-200 text-white font-bold text-xs rounded-lg transition-all shadow-2xs shrink-0"
          >
            Guardar
          </button>
        </form>
      )}

      {/* Search Input */}
      {vocabulary.length > 6 && (
        <div className="relative mb-2">
          <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-slate-400" />
          <input
            type="text"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="Filtrar términos..."
            className="w-full pl-8 pr-3 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-blue-400 text-slate-700"
          />
        </div>
      )}

      {/* Vocabulary List Rows */}
      <div className="flex-1 overflow-y-auto space-y-1 pr-1 max-h-[300px]">
        {filteredVocabulary.length === 0 ? (
          <div className="py-6 text-center text-xs text-slate-400">
            {searchTerm ? "No se encontraron términos coincidentes." : "No hay términos en la lista."}
          </div>
        ) : (
          filteredVocabulary.map((term) => {
            const originalIndex = vocabulary.indexOf(term);
            return (
              <div
                key={`${term}-${originalIndex}`}
                className="group flex items-center justify-between p-2 rounded hover:bg-slate-50 border border-transparent hover:border-slate-200 text-xs text-slate-700 transition-all"
              >
                <span className="font-medium text-slate-800 truncate mr-2">{term}</span>
                <button
                  type="button"
                  onClick={() => onRemoveTerm(originalIndex)}
                  disabled={disabled}
                  className="text-slate-300 hover:text-red-500 text-base leading-none font-bold p-0.5 transition-colors"
                  title={`Eliminar "${term}"`}
                >
                  ×
                </button>
              </div>
            );
          })
        )}
      </div>

      <div className="mt-3 pt-2 border-t border-slate-100 flex items-center justify-between text-[11px] text-slate-400">
        <span className="flex items-center gap-1">
          <Sparkles className="h-3 w-3 text-blue-500" />
          Vocabulario priorizado
        </span>
        <span>Modo Verbatim es-419</span>
      </div>
    </div>
  );
};

