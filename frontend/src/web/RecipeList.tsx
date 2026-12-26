/** Recipe list: manifest only — the server assigns unique `name`s at OCR time. */

import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { getRecipeManifest } from '../api';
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
  const [entries, setEntries] = useState<RecipeManifestEntry[] | null>(null);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const { recipes } = await getRecipeManifest();
        if (cancelled) return;
        setEntries(recipes.filter((entry) => !entry.deleted).sort(sortByNewest));
        setError(null);
      } catch (err) {
        if (!cancelled) setError(err);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [nonce]);

  if (error) return <ErrorNotice error={error} />;
  if (entries === null) return <p className="muted">Loading recipes…</p>;
  if (entries.length === 0) {
    return <p className="muted">No recipes yet — pick a photo above to add your first one.</p>;
  }

  return (
    <ul className="recipe-list">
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
