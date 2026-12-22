/** Direct file operations for the Rooms trial. CONTRACT_TESTS #17. */
import { api, q } from "./api.ts";

export type CaptureDraft =
  | { kind: "create"; path: string; text: string } // full relative path of a new .md file
  | { kind: "append"; path: string; title: string; text: string } // existing .md or .org
  | { kind: "tasks"; path: string; items: string[] }; // 1–100 plain single-line titles, max 500 each

export type CaptureTargets = { inbox?: string; folders: string[]; pages: string[] }; // "" is root
export type CapturePreview = {
  version: string; // opaque, binds draft and file revision. Never silently replace after conflict.
  path: string; kind: CaptureDraft["kind"]; count: number;
  lines: number[]; // 1-based lines of created entries
  insert: string; // exact text being added
};
export type CaptureRequest = { id: string; draft: CaptureDraft; version: string };
export type CaptureReceipt = {
  id: string; path: string; kind: CaptureDraft["kind"]; hash: string;
  lines: number[]; count: number; can_undo: boolean; undone: boolean;
};
export type CaptureStatus =
  | { state: "saved" | "undone"; receipt: CaptureReceipt }
  | { state: "missing" | "unknown" }; // use the SAME id and version to retry missing, never retry unknown

export const captureTargets = () => api.get<CaptureTargets>("/api/capture/targets");
export const previewCapture = (draft: CaptureDraft, signal?: AbortSignal) =>
  api.post<CapturePreview>("/api/capture/preview", draft, { timeoutMs: 12000, signal });
export const commitCapture = (request: CaptureRequest) =>
  api.post<CaptureReceipt>("/api/capture", request, { timeoutMs: 25000 });
export const captureStatus = (id: string) => api.get<CaptureStatus>("/api/capture/status?id=" + q(id));
export const undoCapture = (id: string) =>
  api.post<CaptureReceipt>("/api/capture/undo", { id }, { timeoutMs: 25000 });
