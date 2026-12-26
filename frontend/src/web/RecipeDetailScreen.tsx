/**
 * Detail screen: GET /recipes/{recipeId}; failed/pending show status; ready
 * renders doc as markdown (react-markdown) + the original photo(s) from
 * imageUrls.
 */

import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import ReactMarkdown from 'react-markdown';
import { deleteRecipe, getRecipe } from '../api';
import type { RecipeDetail } from '../types';
import { docToMarkdown } from '../markdown';
import StatusChip, { type ChipState } from './StatusChip';
import { ErrorNotice } from './errors';

export default function RecipeDetailScreen() {
  const { recipeId = '' } = useParams();
  const navigate = useNavigate();
  const [detail, setDetail] = useState<RecipeDetail | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [deleting, setDeleting] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setDetail(await getRecipe(recipeId));
    } catch (err) {
      setError(err);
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
      navigate('/');
    } catch (err) {
      setDeleting(false);
      setError(err);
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

  return (
    <div className="home">
      <p>
        <Link to="/">← Back</Link>
      </p>
      <section className="card">
        <div className="photo-row">
          <h1>{detail.name || detail.doc?.title || 'Recipe'}</h1>
          <StatusChip state={chipState as ChipState} />
        </div>
        {detail.statusMessage && <div className="photo-status">{detail.statusMessage}</div>}
        {detail.status === 'ready' && detail.doc ? (
          <div className="markdown">
            <ReactMarkdown>{docToMarkdown(detail.doc)}</ReactMarkdown>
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
