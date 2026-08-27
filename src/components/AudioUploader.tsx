import React, { useRef, useState } from "react";
import { UploadCloud, Music, X, Play, Pause, Volume2, FileAudio } from "lucide-react";
import { AudioFile } from "../types";
import { formatFileSize, formatDuration } from "../utils/vocabulary";

interface AudioUploaderProps {
  audioFile: AudioFile | null;
  onFileSelect: (file: File) => void;
  onFileRemove: () => void;
  disabled?: boolean;
}

export const AudioUploader: React.FC<AudioUploaderProps> = ({
  audioFile,
  onFileSelect,
  onFileRemove,
  disabled = false,
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const audioPlayerRef = useRef<HTMLAudioElement>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    if (!disabled) {
      setIsDragging(true);
    }
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    if (disabled) return;

    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      const droppedFile = e.dataTransfer.files[0];
      if (droppedFile.type.startsWith("audio/") || /\.(mp3|wav|m4a|aac|ogg|webm|flac)$/i.test(droppedFile.name)) {
        onFileSelect(droppedFile);
      }
    }
  };

  const handleFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      onFileSelect(e.target.files[0]);
    }
  };

  const togglePlayPause = () => {
    if (!audioPlayerRef.current) return;
    if (isPlaying) {
      audioPlayerRef.current.pause();
      setIsPlaying(false);
    } else {
      audioPlayerRef.current.play();
      setIsPlaying(true);
    }
  };

  const handleTimeUpdate = () => {
    if (audioPlayerRef.current) {
      setCurrentTime(audioPlayerRef.current.currentTime);
    }
  };

  const handleLoadedMetadata = () => {
    if (audioPlayerRef.current) {
      setDuration(audioPlayerRef.current.duration);
    }
  };

  const handleSeek = (e: React.ChangeEvent<HTMLInputElement>) => {
    const time = parseFloat(e.target.value);
    setCurrentTime(time);
    if (audioPlayerRef.current) {
      audioPlayerRef.current.currentTime = time;
    }
  };

  return (
    <div className="bg-white p-5 rounded-xl border border-slate-200 shadow-sm transition-all">
      <div className="flex items-center justify-between mb-4">
        <h2 className="text-xs font-bold uppercase tracking-wider text-slate-500 flex items-center gap-2">
          <FileAudio className="h-4 w-4 text-blue-600" />
          <span>Configuración de Carga</span>
        </h2>
        {audioFile && (
          <span className="text-xs font-medium text-slate-500">
            {formatFileSize(audioFile.size)}
          </span>
        )}
      </div>

      {!audioFile ? (
        <div
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          onClick={() => !disabled && fileInputRef.current?.click()}
          className={`border-2 border-dashed border-slate-300 rounded-lg p-6 flex flex-col items-center justify-center text-center cursor-pointer transition-all ${
            isDragging
              ? "border-blue-400 bg-blue-50/70 scale-[0.99]"
              : "hover:border-blue-400 hover:bg-blue-50/40 bg-slate-50/50"
          } ${disabled ? "opacity-50 cursor-not-allowed" : ""}`}
        >
          <input
            ref={fileInputRef}
            type="file"
            accept="audio/*,.mp3,.wav,.m4a,.aac,.ogg,.webm,.flac"
            onChange={handleFileInputChange}
            disabled={disabled}
            className="hidden"
          />

          <div className="w-10 h-10 rounded-full bg-blue-50 text-blue-600 flex items-center justify-center mb-2 shadow-2xs">
            <UploadCloud className="h-5 w-5" />
          </div>

          <p className="text-sm font-medium text-slate-800">
            Subir archivo de audio
          </p>
          <p className="text-xs text-slate-400 mt-1">
            MP3, WAV, M4A, OGG hasta 100MB
          </p>
        </div>
      ) : (
        <div className="rounded-lg bg-slate-50 border border-slate-200 p-4">
          <div className="flex items-start justify-between gap-3 mb-3">
            <div className="flex items-center gap-3 overflow-hidden">
              <div className="w-9 h-9 rounded-lg bg-blue-600 text-white flex items-center justify-center shrink-0 shadow-xs">
                <Music className="h-4 w-4" />
              </div>
              <div className="overflow-hidden">
                <p className="text-sm font-semibold text-slate-900 truncate" title={audioFile.name}>
                  {audioFile.name}
                </p>
                <p className="text-xs text-slate-500 flex items-center gap-1.5">
                  <span>{formatFileSize(audioFile.size)}</span>
                  <span>•</span>
                  <span>{duration > 0 ? formatDuration(duration) : "Listo"}</span>
                </p>
              </div>
            </div>

            <button
              onClick={onFileRemove}
              disabled={disabled}
              className="p-1 rounded-md text-slate-400 hover:text-red-600 hover:bg-red-50 transition-colors"
              title="Quitar archivo"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          {/* Embedded Audio Player */}
          <div className="pt-2 border-t border-slate-200/80">
            <audio
              ref={audioPlayerRef}
              src={audioFile.previewUrl}
              onTimeUpdate={handleTimeUpdate}
              onLoadedMetadata={handleLoadedMetadata}
              onEnded={() => setIsPlaying(false)}
              className="hidden"
            />

            <div className="flex items-center gap-3">
              <button
                onClick={togglePlayPause}
                className="w-7 h-7 rounded-full bg-blue-600 hover:bg-blue-700 text-white flex items-center justify-center shrink-0 shadow-xs transition-colors"
              >
                {isPlaying ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5 ml-0.5" />}
              </button>

              <div className="flex-1 flex items-center gap-2">
                <span className="text-[11px] font-mono text-slate-500 min-w-[28px]">
                  {formatDuration(currentTime)}
                </span>
                <input
                  type="range"
                  min="0"
                  max={duration || 100}
                  value={currentTime}
                  onChange={handleSeek}
                  className="w-full h-1.5 bg-slate-200 rounded-lg appearance-none cursor-pointer accent-blue-600"
                />
                <span className="text-[11px] font-mono text-slate-500 min-w-[28px]">
                  {formatDuration(duration)}
                </span>
              </div>

              <Volume2 className="h-4 w-4 text-slate-400 shrink-0" />
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
