/** Recipe list: manifest + shallow title cache (in-memory). */

import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { getRecipe, getRecipeManifest } from '../api';
import type { RecipeManifestEntry } from '../types';
import StatusChip, { type ChipState } from './StatusChip';
import { ErrorNotice } from './errors';

/** In-memory per-session title cache (module scope survives route changes). */
const titleCache = new Map<string, string>();
const TITLE_CONCURRENCY = 5;

function chipState(entry: RecipeManifestEntry): ChipState {
  if (entry.deleted) return 'deleted';
  return entry.status === 'ready' ? 'ready' : entry.status === 'failed' ? 'failed' : 'processing';
}

function sortByNewest(a: RecipeManifestEntry, b: RecipeManifestEntry): number {
  return b.updatedAt.localeCompare(a.updatedAt);
}

function shortId(recipeId: string): string {
  return recipeId.length > 10 ? `recipe ${recipeId.slice(0, 8)}…` : `recipe ${recipeId}`;
}

export default function RecipeList({ nonce }: { nonce: number }) {
  const [entries, setEntries] = useState<RecipeManifestEntry[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [titles, setTitles] = useState<Record<string, string>>({});

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const { recipes } = await getRecipeManifest();
        if (cancelled) return;
        const visible = recipes.filter((entry) => !entry.deleted);
        setEntries(visible.sort(sortByNewest));
        setError(null);

        const missingIds = visible
          .filter((entry) => entry.status === 'ready' && !titleCache.has(entry.recipeId))
          .map((entry) => entry.recipeId);
        const found: Record<string, string> = {};
        let next = 0;
        const workerCount = Math.min(TITLE_CONCURRENCY, missingIds.length);
        await Promise.all(
          Array.from({ length: workerCount }, async () => {
            for (;;) {
              const cursor = next;
              next += 1;
              if (cursor >= missingIds.length) break;
              const recipeId = missingIds[cursor];
              try {
                const detail = await getRecipe(recipeId);
                const title = detail.doc?.title?.trim();
                if (title) {
                  titleCache.set(recipeId, title);
                  found[recipeId] = title;
                }
              } catch {
                // A title is best-effort; fall back to the recipe id.
              }
            }
          }),
        );
        if (!cancelled && Object.keys(found).length > 0) {
          setTitles((prev) => ({ ...prev, ...found }));
        }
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
      {entries.map((entry) => (
        <li key={entry.recipeId}>
          <Link to={`/recipes/${entry.recipeId}`} className="recipe-row">
            <span className="recipe-row-title">{titles[entry.recipeId] ?? titleCache.get(entry.recipeId) ?? shortId(entry.recipeId)}</span>
            <StatusChip state={chipState(entry)} />
          </Link>
        </li>
      ))}
    </ul>
  );
}
