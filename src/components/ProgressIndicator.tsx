import React, { useEffect, useState } from "react";
import { Loader2, Sparkles, CloudUpload, Cpu, FileCheck } from "lucide-react";
import { ProcessingStatus } from "../types";

interface ProgressIndicatorProps {
  status: ProcessingStatus;
  isCompareMode: boolean;
}

export const ProgressIndicator: React.FC<ProgressIndicatorProps> = ({
  status,
  isCompareMode,
}) => {
  const [secondsElapsed, setSecondsElapsed] = useState(0);

  useEffect(() => {
    let timer: any;
    if (status === "uploading" || status === "transcribing" || status === "comparing") {
      setSecondsElapsed(0);
      timer = setInterval(() => {
        setSecondsElapsed((prev) => prev + 1);
      }, 1000);
    } else {
      setSecondsElapsed(0);
    }
    return () => clearInterval(timer);
  }, [status]);

  if (status !== "uploading" && status !== "transcribing" && status !== "comparing") {
    return null;
  }

  const steps = isCompareMode
    ? [
        {
          label: "Subiendo audio con Files API",
          icon: CloudUpload,
          active: status === "uploading",
          completed: status === "transcribing" || status === "comparing",
        },
        {
          label: "Transcribiendo CON vocabulario técnico",
          icon: Cpu,
          active: status === "transcribing" || status === "comparing",
          completed: false,
        },
        {
          label: "Transcribiendo SIN vocabulario para comparación",
          icon: FileCheck,
          active: status === "comparing",
          completed: false,
        },
      ]
    : [
        {
          label: "Subiendo audio con Files API",
          icon: CloudUpload,
          active: status === "uploading",
          completed: status === "transcribing",
        },
        {
          label: "Ejecutando gemini-3.5-transcribe (Interactions API)",
          icon: Cpu,
          active: status === "transcribing",
          completed: false,
        },
        {
          label: "Generando transcripción verbatim es-419",
          icon: FileCheck,
          active: status === "transcribing" && secondsElapsed > 8,
          completed: false,
        },
      ];

  const progressPercentage = Math.min(95, Math.max(15, secondsElapsed * 10));

  return (
    <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-4 sm:px-6 sm:py-4 mb-6 transition-all">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-3">
        <div className="flex items-center gap-3">
          <div className="w-8 h-8 rounded-lg bg-blue-50 text-blue-600 flex items-center justify-center shrink-0">
            <Loader2 className="w-4 h-4 animate-spin" />
          </div>
          <div>
            <span className="text-xs font-bold text-slate-800 block">
              {isCompareMode ? "Procesando transcripción comparativa..." : "Procesando transcripción con Gemini 3.5 Transcribe..."}
            </span>
            <span className="text-[11px] text-slate-500">
              Modo verbatim • es-419 • {secondsElapsed}s transcurridos
            </span>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <span className="text-xs font-semibold text-blue-600">
            {progressPercentage}% completado
          </span>
          <div className="flex items-center gap-2 pl-3 border-l border-slate-200">
            <div className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse"></div>
            <span className="text-[11px] font-medium text-slate-500 uppercase tracking-tighter">
              API Activa
            </span>
          </div>
        </div>
      </div>

      {/* Progress Bar */}
      <div className="w-full bg-slate-100 h-2 rounded-full overflow-hidden mb-3">
        <div
          className="bg-blue-600 h-full rounded-full transition-all duration-300"
          style={{ width: `${progressPercentage}%` }}
        />
      </div>

      {/* Steps checklist */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
        {steps.map((step, idx) => {
          const Icon = step.icon;
          return (
            <div
              key={idx}
              className={`px-3 py-2 rounded-lg border flex items-center gap-2 text-xs transition-all ${
                step.active
                  ? "bg-blue-50/80 border-blue-200 text-blue-900 font-medium"
                  : step.completed
                  ? "bg-emerald-50/50 border-emerald-200 text-emerald-800"
                  : "bg-slate-50 border-slate-200 text-slate-400"
              }`}
            >
              <Icon
                className={`h-3.5 w-3.5 shrink-0 ${
                  step.active ? "text-blue-600 animate-spin" : step.completed ? "text-emerald-600" : "text-slate-400"
                }`}
              />
              <span className="truncate">{step.label}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
};
