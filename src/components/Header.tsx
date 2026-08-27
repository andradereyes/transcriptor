import React from "react";
import { Sparkles, Key } from "lucide-react";

interface HeaderProps {
  hasKey?: boolean;
  onOpenApiKeyModal?: () => void;
}

export const Header: React.FC<HeaderProps> = ({ hasKey = false, onOpenApiKeyModal }) => {
  return (
    <nav className="h-16 bg-white border-b border-slate-200 flex items-center justify-between px-4 sm:px-8 shrink-0 sticky top-0 z-30 shadow-xs">
      <div className="flex items-center gap-3">
        <div className="w-8 h-8 bg-blue-600 rounded-lg flex items-center justify-center text-white font-bold shadow-xs">
          T
        </div>
        <div className="flex items-baseline gap-2">
          <h1 className="text-lg sm:text-xl font-semibold tracking-tight text-slate-900">
            Transcribe<span className="text-blue-600">CL</span>
          </h1>
          <span className="hidden sm:inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-red-50 text-red-700 border border-red-200">
            <span>🇨🇱</span> Español Chileno
          </span>
        </div>
      </div>

      <div className="flex items-center gap-3">
        <div className="hidden md:flex items-center gap-2 px-3 py-1 rounded-lg bg-slate-100 border border-slate-200 text-xs font-medium text-slate-600">
          <Sparkles className="w-3.5 h-3.5 text-blue-600" />
          <span className="font-mono">gemini-3.5-transcribe</span>
          <span className="text-slate-400">|</span>
          <span className="text-slate-500 font-mono">es-419</span>
        </div>

        {onOpenApiKeyModal && (
          <button
            onClick={onOpenApiKeyModal}
            className={`flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-xs font-medium transition-all ${
              hasKey
                ? "bg-slate-50 border-slate-200 text-slate-700 hover:bg-slate-100"
                : "bg-amber-50 border-amber-300 text-amber-800 hover:bg-amber-100 animate-pulse"
            }`}
            title="Configurar Gemini API Key"
          >
            <Key className={`w-3.5 h-3.5 ${hasKey ? "text-blue-600" : "text-amber-600"}`} />
            <span className="hidden sm:inline">{hasKey ? "API Key Configurada" : "Ingresar API Key"}</span>
            <span className="sm:hidden">API Key</span>
          </button>
        )}

        <div className="flex items-center gap-2 pl-2 border-l border-slate-200">
          <div className={`w-2 h-2 rounded-full ${hasKey ? "bg-emerald-500 animate-pulse" : "bg-amber-500"}`}></div>
          <span className="text-xs font-medium text-slate-500 uppercase tracking-tighter hidden sm:inline">
            100% Client-Side
          </span>
        </div>
      </div>
    </nav>
  );
};
