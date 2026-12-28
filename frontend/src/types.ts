/**
 * Types mirroring the server data model + API response shapes.
 *
 * Bound by ../docs/CONTRACT.md (which wins over any comment here):
 * - `RecipeDoc` mirrors the plan's doc schema (schemaVersion 1), stored in
 *   DynamoDB `doc`, validated server-side on every write.
 * - Manifest / detail shapes are the JSON the HTTP API returns.
 *
 * Platform-neutral: no DOM/window/react types. This file is the future
 * Expo app's contract too.
 */

export const DOC_SCHEMA_VERSION = 1 as const;

export interface RecipeIngredient {
  /** Quantity as printed on the recipe (string keeps "1/2", "2-3" etc. intact). */
  quantity?: string;
  unit?: string;
  item: string;
  note?: string;
}

export interface RecipeDoc {
  schemaVersion: typeof DOC_SCHEMA_VERSION;
  title: string;
  servings?: string;
  sourceUrl?: string;
  ingredients: RecipeIngredient[];
  /** Ordered preparation steps (free text each). */
  steps: string[];
  notes: string[];
  /** Opaque reviewer/model annotations; not rendered in the MVP UI. */
  annotations: unknown[];
}

export type RecipeStatus = 'pending' | 'ready' | 'failed' | 'deleted';

/** One entry of GET /recipes/manifest */
export interface RecipeManifestEntry {
  /** Server-assigned unique display name (doc.title untouched); null until ready. */
  name: string | null;
  /** ISO instant of the most recent "I made this!" mark; null if never. */
  lastMade: string | null;
  recipeId: string;
  version: number;
  status: RecipeStatus;
  deleted: boolean;
  updatedAt: string;
}

export interface ManifestResponse {
  recipes: RecipeManifestEntry[];
}

/** GET /recipes/{recipeId} */
export interface RecipeDetail {
  /** Server-assigned unique display name; null until ready. */
  name: string | null;
  recipeId: string;
  status: RecipeStatus;
  statusMessage?: string;
  version: number;
  doc: RecipeDoc | null;
  /** Every "I made this!" mark, oldest first. */
  madeDates?: string[];
  /** ISO instant of the most recent mark; null if never. */
  lastMade?: string | null;
  imageKeys: string[];
  /** Presigned GET urls (15 min) for this recipe's own images. */
  imageUrls?: Record<string, string>;
}

/** POST /images/upload-url request */
export interface UploadUrlRequest {
  contentType: string;
  size: number;
}

/** POST /images/upload-url response */
export interface UploadUrlResponse {
  imageId: string;
  /** Canonical S3 key for the image; send it verbatim in imageKeys (the
   * client must never compute the user prefix itself). */
  key: string;
  upload: {
    url: string;
    /** S3 presigned POST form fields; the file must be the last form field. */
    fields: Record<string, string>;
  };
}

/** POST /images/download-urls response: { <key>: <url> } */
export type DownloadUrlsResponse = Record<string, string>;

// ---------------------------------------------------------------------------
// Chat + search (chat steps 1-4)
// ---------------------------------------------------------------------------

/** POST /search/semantic — one hit. `score` is the vector distance (COSINE:
 lower is closer). */
export interface SemanticSearchHit {
  recipeId: string;
  score: number;
  name: string | null;
}

export interface SemanticSearchResponse {
  results: SemanticSearchHit[];
}

/** One transcript bubble of the text chat screen (POST /chat). */
export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

/** POST /chat response. `stoppedEarly` = the loop's tool budget ran out. */
export interface ChatResponseBody {
  reply: string;
  stoppedEarly: boolean;
  /**
   * recipeId of the recipe the turn last acted on (absent when none was
   * touched). Echo it back as `currentRecipeId` on the next send so the
   * assistant can resolve "that recipe" without another lookup.
   */
  currentRecipeId?: string;
}

/** PUT /recipes/{recipeId} (notes + annotations patching, phase 1). */
export interface RecipePatchOp {
  op: 'add' | 'edit' | 'remove';
  kind: 'notes' | 'annotations';
  /** 0-based index for edit/remove. */
  index?: number;
  /** Annotation target: recipe | ingredient:<n> | step:<n> (annotations only). */
  target?: string | null;
  text?: string;
}

export interface RecipePatchResponse {
  recipeId: string;
  /** true when the mutationId had already been applied (idempotent retry). */
  retried: boolean;
  version: number;
  doc: RecipeDoc;
}
