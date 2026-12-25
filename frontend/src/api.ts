/**
 * ALL network access, platform-neutral (no DOM/window references) — shared
 * as-is by the web SPA and a future Expo app. Implements the exact endpoints
 * and flows of ../docs/CONTRACT.md; that file wins if it changes.
 */

import { config, isConfigured } from './config';
import {
  NotConfiguredError,
  getAccessToken,
} from './auth';
import type {
  ManifestResponse,
  RecipeDetail,
  UploadUrlRequest,
  UploadUrlResponse,
} from './types';

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(`HTTP ${status}: ${message}`);
    this.name = 'ApiError';
    this.status = status;
  }
}

/** Polling gave up before the recipe left status `pending`. */
export class RecipeTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Recipe still processing after ${Math.round(timeoutMs / 1000)}s.`);
    this.name = 'RecipeTimeoutError';
  }
}

/** Thrown when config/env was never filled in (only placeholders). */
export { NotConfiguredError as ApiNotConfiguredError };

function requireConfigured(): void {
  if (!isConfigured) throw new NotConfiguredError();
}

/**
 * Join the configured API base URL (infra `apiUrl` output, stage included)
 * with an endpoint path from the contract.
 */
function apiUrl(path: string): string {
  return `${config.apiUrl.replace(/\/+$/, '')}${path}`;
}

function authHeaders(tok: string): HeadersInit {
  return { Authorization: `Bearer ${tok}` };
}

async function parseErrorBody(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { message?: string; error?: string };
    return body.message ?? body.error ?? response.statusText;
  } catch {
    return response.statusText || 'unknown error';
  }
}

async function requestCall<T>(method: string, path: string, body?: unknown): Promise<T> {
  requireConfigured();
  const tok = await getAccessToken();
  const response = await fetch(apiUrl(path), {
    method,
    headers: {
      ...authHeaders(tok),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) throw new ApiError(response.status, await parseErrorBody(response));
  return (await response.json()) as T;
}

// ---------------------------------------------------------------------------
// Endpoints (contract: `POST /images/upload-url`, `POST /recipes`,
// `GET /recipes/manifest`, `GET /recipes/{recipeId}`)
// ---------------------------------------------------------------------------

/** POST /images/upload-url — {contentType, size}; contentType must be image/jpeg|png|heic|webp, size <= 10 MiB. */
export async function getImageUploadUrl(request: UploadUrlRequest): Promise<UploadUrlResponse> {
  return requestCall('POST', '/images/upload-url', request);
}

/** POST /recipes — creates the pending recipe and kicks off processing; 409 if recipeId already exists. */
export async function createRecipe(input: { recipeId: string; imageKeys: string[] }): Promise<void> {
  await requestCall<void>('POST', '/recipes', input);
}

/** GET /recipes/manifest — all the caller's recipes (server paginates internally). */
export async function getRecipeManifest(): Promise<ManifestResponse> {
  return requestCall<ManifestResponse>('GET', '/recipes/manifest');
}

/** GET /recipes/{recipeId} — 404 unless the caller owns it. */
export async function getRecipe(recipeId: string): Promise<RecipeDetail> {
  return requestCall<RecipeDetail>('GET', `/recipes/${encodeURIComponent(recipeId)}`);
}

/**
 * Complete one image's upload: presigned S3 POST with `fields` first, the
 * file blob last. iOS Safari may send content-type octet-stream regardless;
 * the contract has the backend fix the content type at processing time, so
 * no client workaround is needed.
 */
export async function uploadImage(input: {
  contentType: string;
  size: number;
  file: Blob;
}): Promise<string> {
  const { imageId, upload } = await getImageUploadUrl({
    contentType: input.contentType,
    size: input.size,
  });
  const form = new FormData();
  for (const [key, value] of Object.entries(upload.fields)) {
    form.append(key, value);
  }
  // S3 requires the file field to come after all other fields.
  form.append('file', input.file);
  const response = await fetch(upload.url, { method: 'POST', body: form });
  if (!response.ok) {
    throw new ApiError(response.status, await parseErrorBody(response));
  }
  return imageId;
}

// ---------------------------------------------------------------------------
// Orchestration helpers
// ---------------------------------------------------------------------------

/**
 * Upload one photo and register it for OCR. Resolves once the recipe is
 * created (status will be `pending`); poll with `waitForRecipe` afterwards.
 */
export async function uploadAndRegisterRecipe(input: {
  recipeId: string;
  contentType: string;
  size: number;
  file: Blob;
}): Promise<string> {
  const imageId = await uploadImage(input);
  await createRecipe({ recipeId: input.recipeId, imageKeys: [imageId] });
  return imageId;
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Poll `GET /recipes/{recipeId}` every `intervalMs` until it leaves status
 * `pending`, at most `timeoutMs` (default ~3 min, per contract's poll flow).
 */
export async function waitForRecipe(
  recipeId: string,
  options: {
    intervalMs?: number;
    timeoutMs?: number;
    onUpdate?: (detail: RecipeDetail) => void;
  } = {},
): Promise<RecipeDetail> {
  const intervalMs = options.intervalMs ?? 2000;
  const timeoutMs = options.timeoutMs ?? 3 * 60 * 1000;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const detail = await getRecipe(recipeId);
    options.onUpdate?.(detail);
    if (detail.status !== 'pending') return detail;
    if (Date.now() + intervalMs > deadline) throw new RecipeTimeoutError(timeoutMs);
    await delay(intervalMs);
  }
}
