/**
 * Home screen: staged single-recipe uploader (screen 1, photo import) +
 * recipe-page URL import + recipe list. One import = one recipe: photos are
 * staged (removable, across multiple picker opens), nothing is sent until
 * the user presses "Import", then the whole batch uploads in parallel,
 * registers as ONE recipe and is polled. Either outcome leaves a message
 * and clears the staging area — no records linger for the next import.
 */

import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  ApiError,
  RecipeTimeoutError,
  createRecipeFromPhotos,
  createRecipeFromUrl,
  waitForRecipe,
} from '../api';
import { uuidv4 } from '../uuid';
import RecipeList from './RecipeList';
import { ErrorNotice, describeError } from './errors';

type Phase = 'idle' | 'importing' | 'processing';

interface StagedPhoto {
  name: string;
  /** per-photo progress while importing */
  state?: 'uploading';
  file: File;
}

interface Outcome {
  ok: boolean;
  text: string;
  recipeId?: string;
}

/** iOS sometimes reports an empty or `application/octet-stream` type; the
 * contract allows image/jpeg|png|heic|webp, so we fall back to image/jpeg
 * (Safari transcodes HEIC picks to JPEG anyway — contract notes this). */
function requestContentType(file: File): string {
  const type = file.type.toLowerCase();
  if (type.startsWith('image/')) return type;
  return 'image/jpeg';
}

const POLL_TIMEOUT_MS = 3 * 60 * 1000;
const MAX_PHOTOS = 5;

export default function HomeScreen() {
  const [photos, setPhotos] = useState<StagedPhoto[]>([]);
  const [phase, setPhase] = useState<Phase>('idle');
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [listNonce, setListNonce] = useState(0);
  const [urlInput, setUrlInput] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  /** Shared post-create polling + outcome reporting (both import flows). */
  async function reportOutcome(recipeId: string, source: 'photos' | 'url') {
    setPhase('processing');
    const detail = await waitForRecipe(recipeId, { timeoutMs: POLL_TIMEOUT_MS });
    if (detail.status === 'ready') {
      const name = detail.name || detail.doc?.title || 'your recipe';
      setOutcome({
        ok: true,
        text:
          source === 'photos'
            ? `Imported as “${name}”. The staging list is clear for the next one.`
            : `Imported as “${name}”.`,
        recipeId,
      });
    } else {
      setOutcome({
        ok: false,
        text: detail.statusMessage
          ? `The recipe failed to process: ${detail.statusMessage}`
          : `The recipe ended unprocessed (status ${detail.status}).`,
      });
    }
  }

  /** Client-side sanity check for the URL form: null = okay, otherwise the message. */
  function urlInputProblem(raw: string): string | null {
    const url = raw.trim();
    if (url === '') return null;
    return /^https?:\/\//i.test(url) ? null : 'Recipe URLs should start with http:// or https://.';
  }

  function onUrlChange(event: React.ChangeEvent<HTMLInputElement>) {
    setUrlInput(event.target.value);
    if (urlInputProblem(event.target.value) === null) setError(null);
  }

  async function onImportFromUrl() {
    if (phase !== 'idle') return;
    const url = urlInput.trim();
    const problem = urlInputProblem(url);
    if (url === '' || problem !== null) {
      setError(new Error(problem ?? 'Paste the recipe page URL first.'));
      return;
    }
    const recipeId = uuidv4();
    setPhase('importing');
    setOutcome(null);
    setError(null);
    try {
      await createRecipeFromUrl({ recipeId, url });
      await reportOutcome(recipeId, 'url');
    } catch (err) {
      setOutcome({
        ok: false,
        text:
          err instanceof RecipeTimeoutError
            ? 'Importing is taking longer than a few minutes — it may still finish and appear in your list below.'
            : err instanceof ApiError && err.status === 409
              ? 'That import collided with an existing recipe id — please try again.'
              : describeError(err),
      });
      if (err instanceof ApiError && [401, 403].includes(err.status)) setError(err);
    } finally {
      setUrlInput('');
      setPhase('idle');
      setListNonce((nonce) => nonce + 1);
    }
  }

  function onPick(event: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files ?? []);
    event.target.value = ''; // allow re-picking the same photo
    setError(null);
    if (files.length === 0) return;
    setPhotos((prev) => {
      const room = MAX_PHOTOS - prev.length;
      if (room <= 0) {
        setError(new Error(`A recipe takes up to ${MAX_PHOTOS} photos — remove one first.`));
        return prev;
      }
      if (files.length > room) {
        setError(new Error(`Only ${room} more photo${room === 1 ? '' : 's'} fit in this recipe.`));
        return [...prev, ...files.slice(0, room).map((file) => ({ name: file.name || 'photo', file }))];
      }
      return [...prev, ...files.map((file) => ({ name: file.name || 'photo', file }))];
    });
  }

  async function onImport() {
    if (phase !== 'idle' || photos.length === 0) return;
    const recipeId = uuidv4();
    const files = photos.map((p) => p.file);
    setPhase('importing');
    setOutcome(null);
    setError(null);
    try {
      await createRecipeFromPhotos({
        recipeId,
        photos: files.map((file) => ({ contentType: requestContentType(file), size: file.size, file })),
        onPhotoState: (index, state) => {
          setPhotos((prev) =>
            prev.map((p, i) => (i === index ? { ...p, state: state === 'uploading' ? 'uploading' : undefined } : p)),
          );
        },
      });
      await reportOutcome(recipeId, 'photos');
    } catch (err) {
      setOutcome({
        ok: false,
        text:
          err instanceof RecipeTimeoutError
            ? 'Processing is taking longer than a few minutes — it may still finish and appear in your list below.'
            : err instanceof ApiError && err.status === 409
              ? 'That import collided with an existing recipe id — please try again.'
              : describeError(err),
      });
      if (err instanceof ApiError && [401, 403].includes(err.status)) setError(err);
    } finally {
      // either outcome clears the staging area; nothing lingers
      setPhotos([]);
      setPhase('idle');
      setListNonce((nonce) => nonce + 1);
    }
  }

  const busy = phase !== 'idle';

  return (
    <div className="home">
      <section className="card">
        <h1>Add a recipe</h1>
        <p className="muted">
          Stage up to {MAX_PHOTOS} photos of one recipe (e.g. its pages) — nothing is uploaded
          until you press Import. One import = one recipe; the reader works out the page order.
        </p>
        <input
          ref={inputRef}
          type="file"
          accept="image/*"
          multiple
          className="file-input"
          aria-label="Choose recipe photos"
          onChange={onPick}
          disabled={busy}
        />
        <div className="upload-actions">
          <button type="button" className="button" onClick={() => inputRef.current?.click()}
            disabled={busy} aria-label="Add photos">
            Add photos
          </button>
          <button type="button" className="button primary" onClick={() => void onImport()}
            disabled={busy || photos.length === 0} aria-label="Import staged photos as one recipe">
            {phase === 'importing' ? 'Uploading…' : phase === 'processing' ? 'Reading recipe…' : `Import (${photos.length})`}
          </button>
        </div>
      </section>

      <section className="card">
        <h2>Import from a recipe page</h2>
        <p className="muted">
          Paste one recipe page URL — the page is fetched and read for you. One import = one recipe.
        </p>
        <div className="upload-actions url-import">
          <input
            type="url"
            inputMode="url"
            value={urlInput}
            onChange={onUrlChange}
            placeholder="https://example.com/soup-recipe"
            className="url-input"
            aria-label="Recipe page URL"
            disabled={busy}
          />
          <button
            type="button"
            className="button primary"
            onClick={() => void onImportFromUrl()}
            disabled={busy || urlInput.trim() === ''}
            aria-label="Import a recipe from the pasted URL"
          >
            {phase === 'importing' ? 'Submitting…' : phase === 'processing' ? 'Reading recipe…' : 'Import from URL'}
          </button>
        </div>
      </section>

      {error ? <ErrorNotice error={error} /> : null}
      {outcome && (
        <div className={`card ${outcome.ok ? 'banner-ok' : 'banner-error'}`} role={outcome.ok ? 'status' : 'alert'}>
          {outcome.text}{' '}
          {outcome.recipeId && outcome.ok && (
            <Link to={`/recipes/${outcome.recipeId}`}>View it →</Link>
          )}
        </div>
      )}

      {photos.length > 0 && (
        <section className="card">
          <h2>Staged ({photos.length}/{MAX_PHOTOS})</h2>
          <ul className="photo-list">
            {photos.map((photo, index) => (
              <li key={`${photo.name}-${index}`}>
                <div className="photo-row">
                  <span className="photo-name">{photo.name}</span>
                  {busy ? (
                    <span className="chip">{photo.state === 'uploading' ? 'uploading' : 'uploaded'}</span>
                  ) : (
                    <button
                      type="button"
                      className="button subtle"
                      onClick={() => setPhotos((prev) => prev.filter((_, i) => i !== index))}
                      aria-label={`Remove ${photo.name}`}
                    >
                      remove
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="card">
        <h2>Your recipes</h2>
        <RecipeList nonce={listNonce} />
      </section>
    </div>
  );
}
