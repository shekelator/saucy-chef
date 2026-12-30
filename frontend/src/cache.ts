/**
 * Client-owned READ cache (stale-while-revalidate).
 *
 * The server is always the source of truth; this store only holds the most
 * recent server responses so screens can paint instantly and revalidate in
 * the background. Every cached entry is keyed by the recipe `version` that
 * produced it, so a hit can be discarded the moment the manifest reports a
 * newer version — no invalidation protocols beyond "trust the freshest
 * fetch".
 *
 * Platform note: this file is the WEB implementation (localStorage). The
 * React Native client swaps exactly this file for an AsyncStorage adapter —
 * the function signatures are the platform-neutral contract; everything
 * above the cache (api.ts, screens) is untouched by the swap.
 *
 * Presigned image `imageUrls` are NEVER cached (15-min expiry; the detail
 * response they belong to changes per fetch). Manifest lists are capped so
 * no user, however big their cookbook, can overflow the ~5 MB web budget.
 */

import type { RecipeDetail, RecipeManifestEntry } from './types';

const MANIFEST_KEY = 'saucychef:cache:v1:manifest';
const recipeKey = (recipeId: string) => `saucychef:cache:v1:recipe:${recipeId}`;
const MANIFEST_CAP = 500;
const RECIPE_CAP = 100;

interface RecipeCacheEntry {
  version: number;
  cachedAt: string;
  /** detail without presigned imageUrls */
  detail: Omit<RecipeDetail, 'imageUrls'>;
}

function readJson<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? null : (JSON.parse(raw) as T);
  } catch {
    return null; // private mode / cleared storage / quota — no cache today
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // quota/private-mode: the cache is best-effort by design; fresh fetches win
  }
}

// ---------------------------------------------------------------- manifest

export function readCachedManifest(): RecipeManifestEntry[] | null {
  return readJson<RecipeManifestEntry[]>(MANIFEST_KEY);
}

export function writeCachedManifest(entries: RecipeManifestEntry[]): void {
  const sorted = [...entries].sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
  writeJson(MANIFEST_KEY, sorted.slice(0, MANIFEST_CAP));
}

// ------------------------------------------------------------------ detail

export function readCachedRecipe(recipeId: string): RecipeDetail | null {
  const entry = readJson<RecipeCacheEntry>(recipeKey(recipeId));
  if (entry === null || typeof entry.version !== 'number') return null;
  return entry.detail as RecipeDetail;
}

export function writeCachedRecipe(recipeId: string, detail: RecipeDetail): void {
  const { imageUrls: _imageUrls, ...rest } = detail; // _imageUrls: presigned, must not persist
  void _imageUrls;
  writeJson(recipeKey(recipeId), {
    version: detail.version,
    cachedAt: new Date().toISOString(),
    detail: rest,
  } satisfies RecipeCacheEntry);
  trimRecipeCache();
}

/** Newest-first trim bound; also drops anything the manifest no longer lists. */
function trimRecipeCache(): void {
  const keep = new Set(
    (readCachedManifest() ?? []).map((entry) => entry.recipeId).slice(0, RECIPE_CAP),
  );
  const tracked: Array<{ key: string; cachedAt: string }> = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key === null || !key.startsWith('saucychef:cache:v1:recipe:')) continue;
      const entry = readJson<RecipeCacheEntry>(key);
      if (entry === null) continue;
      const id = key.slice('saucychef:cache:v1:recipe:'.length);
      if (!keep.has(id)) {
        localStorage.removeItem(key);
        i -= 1; // removal shifts indices
        continue;
      }
      tracked.push({ key, cachedAt: entry.cachedAt ?? '' });
    }
    const over = tracked.length - RECIPE_CAP;
    if (over > 0) {
      for (const { key } of tracked.sort((a, b) => (a.cachedAt < b.cachedAt ? -1 : 1)).slice(0, over)) {
        localStorage.removeItem(key);
      }
    }
  } catch {
    // storage access failed: the next write simply overflows the cap once
  }
}

export function purgeCachedRecipe(recipeId: string): void {
  try {
    localStorage.removeItem(recipeKey(recipeId));
  } catch {
    // best effort
  }
}
