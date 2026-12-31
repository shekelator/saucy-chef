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
  ChatMessage,
  ChatResponseBody,
  ManifestResponse,
  RecipeDetail,
  RecipePatchOp,
  RecipePatchResponse,
  SemanticSearchResponse,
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

/** DELETE /recipes/{recipeId} — soft-deletes; idempotent (200 again). */
export async function deleteRecipe(recipeId: string): Promise<void> {
  await requestCall<void>('DELETE', `/recipes/${encodeURIComponent(recipeId)}`);
}

/** POST /recipes/{recipeId}/made — "I made this!": records a timestamp.
 * Same-day repeats are accepted but not double-counted. */
export async function markRecipeMade(
  recipeId: string,
): Promise<{ recipeId: string; lastMade: string }> {
  return requestCall<{ recipeId: string; lastMade: string }>(
    'POST',
    `/recipes/${encodeURIComponent(recipeId)}/made`,
    {},
  );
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
}): Promise<{ imageId: string; key: string }> {
  const { imageId, key, upload } = await getImageUploadUrl({
    contentType: input.contentType,
    size: input.size,
  });
  const form = new FormData();
  for (const [name, value] of Object.entries(upload.fields)) {
    form.append(name, value);
  }
  // S3 requires the file field to come after all other fields.
  form.append('file', input.file);
  const response = await fetch(upload.url, { method: 'POST', body: form });
  if (!response.ok) {
    throw new ApiError(response.status, await parseErrorBody(response));
  }
  return { imageId, key };
}

// ---------------------------------------------------------------------------
// Orchestration helpers
// ---------------------------------------------------------------------------

/**
 * Upload several photos (1..5) and register them as ONE recipe: photos go up
 * in parallel (each as its own S3 object via presigned POST), then the whole
 * key list — in the caller's original order — is registered with a single
 * POST /recipes. The backend's OCR model works out the page order itself.
 * Resolves once the recipe is created (status `pending`); poll with
 * `waitForRecipe` afterwards.
 */
export async function createRecipeFromPhotos(input: {
  recipeId: string;
  photos: Array<{ contentType: string; size: number; file: Blob }>;
  onPhotoState?: (index: number, state: 'uploading' | 'uploaded') => void;
}): Promise<{ recipeId: string; imageKeys: string[] }> {
  if (input.photos.length < 1 || input.photos.length > 5) {
    throw new ApiError(400, 'a recipe needs 1 to 5 photos');
  }
  const keys: string[] = [];
  await Promise.all(
    input.photos.map(async (photo, index) => {
      input.onPhotoState?.(index, 'uploading');
      const { key } = await uploadImage(photo);
      // Keep registration order identical to the pick order; the backend
      // model decides the true page order.
      keys[index] = key;
      input.onPhotoState?.(index, 'uploaded');
    }),
  );
  await createRecipe({ recipeId: input.recipeId, imageKeys: keys });
  return { recipeId: input.recipeId, imageKeys: keys };
}

/**
 * POST /recipes — URL import variant: registers a pending recipe that the
 * backend will build by fetching the page (Firecrawl) and transcribing it
 * with the OCR model. Poll with `waitForRecipe` afterwards, like photo
 * imports. 400 for a non-http(s) URL, 409 if recipeId already exists.
 */
export async function createRecipeFromUrl(input: { recipeId: string; url: string }): Promise<void> {
  await requestCall<void>('POST', '/recipes', input);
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
// ---------------------------------------------------------------------------
// Chat + search (contract: `POST /search/semantic`, `PUT /recipes/{id}`,
// `POST /chat`)
// ---------------------------------------------------------------------------

/** POST /search/semantic — vector search over the caller's recipes. */
export async function semanticSearchRecipes(
  query: string,
  limit = 10,
): Promise<SemanticSearchResponse> {
  return requestCall<SemanticSearchResponse>('POST', '/search/semantic', { query, limit });
}

/**
 * PUT /recipes/{recipeId} — structured patch (phase 1: notes + annotations).
 * `mutationId` makes retries idempotent; on a version conflict the error is
 * an ApiError with status 409 — re-read the recipe, then retry with the
 * fresh `expectedVersion`.
 */
export async function patchRecipe(input: {
  recipeId: string;
  expectedVersion: number;
  mutationId: string;
  ops: RecipePatchOp[];
}): Promise<RecipePatchResponse> {
  return requestCall<RecipePatchResponse>(
    'PUT',
    `/recipes/${encodeURIComponent(input.recipeId)}`,
    { expectedVersion: input.expectedVersion, mutationId: input.mutationId, ops: input.ops },
  );
}

/**
 * POST /chat — one stateless chat turn; the caller owns the transcript and
 * sends the full history every time. Bounded server-side (≤3 tool rounds),
 * so a long conversation may take ~10-25 s; that is why this helper has the
 * same timeout the rest of the API uses (no override needed).
 */
export async function sendChatTurn(messages: ChatMessage[], currentRecipeId?: string): Promise<ChatResponseBody> {
  const body = { messages, ...(currentRecipeId !== undefined ? { currentRecipeId } : {}) };
  return requestCall<ChatResponseBody>('POST', '/chat', body);
}
