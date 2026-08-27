export interface AudioFile {
  file: File;
  name: string;
  size: number;
  type: string;
  previewUrl: string;
  duration?: number;
}

export interface TranscriptionSingleResult {
  text: string;
  useVocabulary: boolean;
  vocabularyApplied: string[];
  filename: string;
  timestamp: string;
  durationSeconds?: number;
}

export interface TranscriptionCompareResult {
  withVocabulary: string;
  withoutVocabulary: string;
  vocabularyApplied: string[];
  filename: string;
  timestamp: string;
}

export type ProcessingStatus = "idle" | "uploading" | "transcribing" | "comparing" | "completed" | "error";

export interface ProgressStep {
  id: string;
  label: string;
  status: "pending" | "in_progress" | "completed";
}

export interface ApiError {
  statusCode?: number;
  isRateLimit: boolean;
  message: string;
}
