import React, { useState, useEffect } from "react";
import { AlertTriangle, Clock, RefreshCw, XCircle } from "lucide-react";
import { ApiError } from "../types";

interface ErrorAlertProps {
  error: ApiError | null;
  onRetry: () => void;
  onDismiss: () => void;
}

export const ErrorAlert: React.FC<ErrorAlertProps> = ({
  error,
  onRetry,
  onDismiss,
}) => {
  const [countdown, setCountdown] = useState<number>(0);

  useEffect(() => {
    if (error?.isRateLimit) {
      setCountdown(10);
      const interval = setInterval(() => {
        setCountdown((prev) => {
          if (prev <= 1) {
            clearInterval(interval);
            return 0;
          }
          return prev - 1;
        });
      }, 1000);
      return () => clearInterval(interval);
    }
  }, [error]);

  if (!error) return null;

  return (
    <div
      className={`rounded-xl p-5 mb-6 border transition-all shadow-sm ${
        error.isRateLimit
          ? "bg-amber-50 border-amber-200 text-amber-900"
          : "bg-red-50 border-red-200 text-red-900"
      }`}
    >
      <div className="flex items-start gap-4">
        <div
          className={`w-10 h-10 rounded-full flex items-center justify-center shrink-0 ${
            error.isRateLimit ? "bg-amber-100 text-amber-600" : "bg-red-100 text-red-600"
          }`}
        >
          {error.isRateLimit ? (
            <Clock className="h-5 w-5" />
          ) : (
            <AlertTriangle className="h-5 w-5" />
          )}
        </div>

        <div className="flex-1">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-bold">
              {error.isRateLimit
                ? "Error de Servidor (429) - Límite de Cuota"
                : "Error al Procesar Transcripción"}
            </h3>
            <button
              onClick={onDismiss}
              className="text-slate-400 hover:text-slate-600 p-1"
              title="Cerrar aviso"
            >
              <XCircle className="h-4 w-4" />
            </button>
          </div>

          <p className="text-xs mt-1 leading-relaxed opacity-90">
            {error.message ||
              (error.isRateLimit
                ? "Demasiadas solicitudes en poco tiempo. Por favor, espera un momento antes de intentar de nuevo."
                : "No fue posible completar la transcripción con Gemini 3.5 Transcribe. Por favor verifica el formato de audio y reintenta.")}
          </p>

          <div className="mt-3 flex items-center gap-3">
            <button
              onClick={onRetry}
              disabled={countdown > 0}
              className={`inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-bold text-white shadow-2xs transition-all ${
                error.isRateLimit
                  ? "bg-amber-600 hover:bg-amber-700 disabled:bg-amber-300"
                  : "bg-red-600 hover:bg-red-700 disabled:bg-red-300"
              }`}
            >
              <RefreshCw className={`h-3.5 w-3.5 ${countdown > 0 ? "animate-spin" : ""}`} />
              <span>
                {countdown > 0 ? `Reintentar en ${countdown}s` : "Reintentar ahora"}
              </span>
            </button>

            {countdown === 0 && (
              <span className="text-[11px] text-slate-500">
                Haz clic en reintentar para volver a enviar la solicitud a la API.
              </span>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
