import type { ServerResponse } from 'node:http';
import { AuthError } from './auth.js';

const HTTP_429_CODES = new Set([
  "project_room_limit",
  "project_connection_limit",
  "project_turn_limit",
  "project_budget_exceeded",
  "project_recording_limit",
  "project_speech_limit",
]);
const HTTP_503_CODES = new Set([
  "control_unavailable",
  "media_capacity",
  "recording_capacity",
  "recording_storage_limit",
  "capture_busy",
  "capture_capacity",
  "capture_storage_limit",
  "processing_busy",
  "processing_capacity",
  "replacement_unavailable",
]);

export function httpStatusForErrorCode(code: string): number {
  if (code === 'not_found') return 404;
  if (code === 'e2ee_unsupported') return 422;
  if (HTTP_429_CODES.has(code)) return 429;
  if (HTTP_503_CODES.has(code)) return 503;
  return 403;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function sendError(res: ServerResponse, error: unknown) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const code = error instanceof AuthError ? error.code : 'invalid_request';
  const message = error instanceof AuthError ? error.message : 'Invalid request';
  res.statusCode = error instanceof AuthError ? httpStatusForErrorCode(code) : 400;
  res.end(JSON.stringify({ code, message }));
}
