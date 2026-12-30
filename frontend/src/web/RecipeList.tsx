/** Recipe list: manifest only — the server assigns unique `name`s at OCR time. */

import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { getRecipeManifest } from '../api';
import { readCachedManifest, writeCachedManifest } from '../cache';
import type { RecipeManifestEntry } from '../types';
import StatusChip, { type ChipState } from './StatusChip';
import { ErrorNotice } from './errors';

function chipState(entry: RecipeManifestEntry): ChipState {
  if (entry.deleted) return 'deleted';
  return entry.status === 'ready' ? 'ready' : entry.status === 'failed' ? 'failed' : 'processing';
}

function sortByNewest(a: RecipeManifestEntry, b: RecipeManifestEntry): number {
  return b.updatedAt.localeCompare(a.updatedAt);
}

function displayName(entry: RecipeManifestEntry): string {
  if (entry.name && entry.name.trim() !== '') return entry.name;
  return entry.recipeId.length > 10 ? `recipe ${entry.recipeId.slice(0, 8)}…` : `recipe ${entry.recipeId}`;
}

export default function RecipeList({ nonce }: { nonce: number }) {
  // stale-while-revalidate: paint the cached manifest instantly, then refresh
  const cached = readCachedManifest();
  const [entries, setEntries] = useState<RecipeManifestEntry[] | null>(
    cached === null ? null : cached.filter((entry) => !entry.deleted).sort(sortByNewest),
  );
  const [revalidating, setRevalidating] = useState(cached !== null);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const { recipes } = await getRecipeManifest();
        if (cancelled) return;
        writeCachedManifest(recipes);
        setEntries(recipes.filter((entry) => !entry.deleted).sort(sortByNewest));
        setError(null);
        setRevalidating(false);
      } catch (err) {
        if (cancelled) return;
        // a cache hit stays on screen (it is what the user sees anyway);
        // only a cold fetch failure is surfaced
        if (entries === null) setError(err);
        else setRevalidating(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nonce]);

  if (error) return <ErrorNotice error={error} />;
  if (entries === null) return <p className="muted">Loading recipes…</p>;
  if (entries.length === 0) {
    return <p className="muted">No recipes yet — pick a photo above to add your first one.</p>;
  }

  return (
    <ul className="recipe-list">
      {revalidating && (
        <li className="muted" aria-live="polite" style={{ listStyle: 'none', fontSize: '0.85rem' }}>
          refreshing…
        </li>
      )}
      {entries.map((entry) => {
        const state = chipState(entry);
        return (
          <li key={entry.recipeId}>
            <Link to={`/recipes/${entry.recipeId}`} className="recipe-row">
              <span className="recipe-row-title">{displayName(entry)}</span>
              {/* ready is the quiet default — show the last-made date instead */}
              {state === 'ready' ? (
                <span className="recipe-meta muted">
                  {entry.lastMade ? `made ${entry.lastMade.slice(0, 10)}` : ''}
                </span>
              ) : (
                <StatusChip state={state} />
              )}
            </Link>
          </li>
        );
      })}
    </ul>
  );
}
