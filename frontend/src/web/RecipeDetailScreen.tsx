/**
 * Detail screen: GET /recipes/{recipeId}; failed/pending show status; ready
 * renders doc as markdown (react-markdown) + the original photo(s) from
 * imageUrls.
 */

import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import ReactMarkdown from 'react-markdown';
import { deleteRecipe, getRecipe, markRecipeMade } from '../api';
import { purgeCachedRecipe, readCachedRecipe, writeCachedRecipe } from '../cache';
import type { RecipeDetail } from '../types';
import { docToMarkdown } from '../markdown';
import StatusChip, { type ChipState } from './StatusChip';
import { ErrorNotice } from './errors';

export default function RecipeDetailScreen() {
  const { recipeId = '' } = useParams();
  const navigate = useNavigate();
  // stale-while-revalidate: paint the cached doc instantly, then freshen
  const cachedDetail = readCachedRecipe(recipeId);
  const [detail, setDetail] = useState<RecipeDetail | null>(cachedDetail);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(cachedDetail === null);
  const [deleting, setDeleting] = useState(false);
  const [marking, setMarking] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    try {
      const fresh = await getRecipe(recipeId);
      setDetail(fresh);
      if (fresh.status === 'ready') writeCachedRecipe(recipeId, fresh);
      else purgeCachedRecipe(recipeId); // failed/pending/deleted docs aren't worth caching
    } catch (err) {
      // a cache hit still renders; only surface the error when we had nothing
      setError((current: unknown) => (readCachedRecipe(recipeId) === null ? err : current));
    } finally {
      setLoading(false);
    }
  }, [recipeId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function onDelete() {
    if (detail === null || deleting) return;
    const ok = window.confirm('Delete this recipe? The photos are kept in storage, but it disappears from your list.');
    if (!ok) return;
    setDeleting(true);
    try {
      await deleteRecipe(detail.recipeId);
      purgeCachedRecipe(detail.recipeId); // the list refetch will drop it too
      navigate('/');
    } catch (err) {
      setDeleting(false);
      setError(err);
    }
  }

  /** "I made this!" — optimistic local update; same-day repeats don't double-count. */
  async function onMade() {
    if (detail === null || marking) return;
    setMarking(true);
    try {
      const res = await markRecipeMade(detail.recipeId);
      setDetail((prev) => {
        if (prev === null) return prev;
        const dates = prev.madeDates ?? [];
        const last = dates[dates.length - 1]?.slice(0, 10);
        const updated = last === res.lastMade.slice(0, 10) ? dates : [...dates, res.lastMade];
        const next: RecipeDetail = { ...prev, madeDates: updated, lastMade: res.lastMade };
        writeCachedRecipe(recipeId, next); // "made" bumped server state; keep the cache level
        return next;
      });
    } catch (err) {
      setError(err);
    } finally {
      setMarking(false);
    }
  }

  if (error) {
    return (
      <div className="home">
        <p>
          <Link to="/">← Back</Link>
        </p>
        <ErrorNotice error={error} />
      </div>
    );
  }
  if (loading || detail === null) {
    return <p className="muted">Loading recipe…</p>;
  }

  const chipState = detail.status === 'ready' ? 'ready' : detail.status === 'deleted' ? 'deleted' : detail.status === 'failed' ? 'failed' : 'processing';
  const images = detail.imageUrls ?? {};
  const imageEntries = Object.entries(images).filter(([, url]) => typeof url === 'string' && url !== '');
  const dates = detail.madeDates ?? [];
  const lastMade = detail.lastMade ?? null;
  const madeLabel = lastMade
    ? `made ${lastMade.slice(0, 10)}${dates.length > 1 ? ` · ${dates.length} times` : ''}`
    : '';

  return (
    <div className="home">
      <p>
        <Link to="/">← Back</Link>
      </p>
      <section className="card">
        <div className="photo-row">
          <h1>{detail.name || detail.doc?.title || 'Recipe'}</h1>
          {/* ready needs no badge — the made-date conveys the useful part */}
          {chipState !== 'ready' && <StatusChip state={chipState as ChipState} />}
        </div>
        {chipState === 'ready' && (
          <div className="made-row">
            <button type="button" className="button primary" onClick={() => void onMade()} disabled={marking}>
              {marking ? 'Marking…' : 'I made this!'}
            </button>
            <span className="muted">{madeLabel}</span>
          </div>
        )}
        {detail.statusMessage && <div className="photo-status">{detail.statusMessage}</div>}
        {detail.status === 'ready' && detail.doc ? (
          <div className="markdown">
            <ReactMarkdown>{docToMarkdown(detail.doc, { includeTitle: false })}</ReactMarkdown>
          </div>
        ) : (
          <p className="muted">
            {detail.status === 'pending'
              ? 'Still processing the photo… come back in a moment.'
              : detail.status === 'deleted'
                ? 'This recipe was deleted.'
                : 'Processing failed — see the status above.'}
          </p>
        )}
        {chipState !== 'deleted' && (
          <button type="button" className="button subtle" onClick={() => void onDelete()} disabled={deleting}>
            {deleting ? 'Deleting…' : 'Delete recipe'}
          </button>
        )}
      </section>

      {imageEntries.length > 0 && (
        <section className="card">
          <h2>Photos</h2>
          <div className="recipe-images">
            {imageEntries.map(([key, url]) => (
              <img key={key} src={url} alt={`Original photo for ${detail.recipeId}`} loading="lazy" />
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
