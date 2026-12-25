/**
 * Home screen: pick photos (screen 1) and see the recipe list (screen 2).
 * ONE selection = ONE recipe: up to 5 photos upload in parallel (each a
 * separate S3 object), then one POST /recipes registers them together and
 * the backend OCR decides the page order (and rejects mixed recipes).
 */

import { useRef, useState } from 'react';
import {
  ApiError,
  RecipeTimeoutError,
  createRecipeFromPhotos,
  waitForRecipe,
} from '../api';
import { uuidv4 } from '../uuid';
import RecipeList from './RecipeList';
import StatusChip, { type ChipState } from './StatusChip';
import { ErrorNotice, describeError, needsSignOut } from './errors';

interface PhotoItem {
  name: string;
  state: ChipState;
  statusMessage?: string;
  file: File;
}

interface Batch {
  recipeId: string;
  recipeState: ChipState;
  statusMessage?: string;
  photos: PhotoItem[];
}

/**
 * iOS sometimes reports an empty or `application/octet-stream` type; the
 * contract allows image/jpeg|png|heic|webp, so we fall back to image/jpeg
 * (Safari transcodes HEIC picks to JPEG anyway — contract notes this).
 */
function requestContentType(file: File): string {
  const type = file.type.toLowerCase();
  if (type.startsWith('image/')) return type;
  return 'image/jpeg';
}

const POLL_TIMEOUT_MS = 3 * 60 * 1000;
const MAX_PHOTOS = 5;

export default function HomeScreen() {
  const [batches, setBatches] = useState<Batch[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [listNonce, setListNonce] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const patchBatch = (recipeId: string, patch: Partial<Omit<Batch, 'photos'>>) => {
    setBatches((prev) =>
      prev.map((batch) => (batch.recipeId === recipeId ? { ...batch, ...patch } : batch)),
    );
  };

  const patchPhoto = (batchIndex: number, photoIndex: number, patch: Partial<PhotoItem>) => {
    setBatches((prev) =>
      prev.map((batch, bIdx) => {
        if (bIdx !== batchIndex) return batch;
        const photos = batch.photos.map((photo, pIdx) =>
          pIdx === photoIndex ? { ...photo, ...patch } : photo,
        );
        return { ...batch, photos };
      }),
    );
  };

  async function processBatch(batch: Batch, pickedFiles: File[], batchIndex: number): Promise<void> {
    try {
      await createRecipeFromPhotos({
        recipeId: batch.recipeId,
        photos: pickedFiles.map((file) => ({
          contentType: requestContentType(file),
          size: file.size,
          file,
        })),
        onPhotoState: (index, state) => {
          patchPhoto(batchIndex, index, { state: state === 'uploading' ? 'uploading' : 'processing' });
        },
      });
      patchBatch(batch.recipeId, { recipeState: 'processing' });
      const detail = await waitForRecipe(batch.recipeId, { timeoutMs: POLL_TIMEOUT_MS });
      if (detail.status === 'ready') {
        patchBatch(batch.recipeId, { recipeState: 'ready' });
        setBatches((prev) =>
          prev.map((b) =>
            b.recipeId === batch.recipeId
              ? { ...b, photos: b.photos.map((p) => ({ ...p, state: 'ready' as ChipState })) }
              : b,
          ),
        );
      } else {
        const message = detail.statusMessage ?? detail.status;
        patchBatch(batch.recipeId, { recipeState: 'failed', statusMessage: message });
        setBatches((prev) =>
          prev.map((b) =>
            b.recipeId === batch.recipeId
              ? {
                  ...b,
                  photos: b.photos.map((p) => ({ ...p, state: 'failed' as ChipState, statusMessage: message })),
                }
              : b,
          ),
        );
        setError(new Error(message));
      }
    } catch (err) {
      const message =
        err instanceof RecipeTimeoutError
          ? `${err.message} It may still finish — check the list below in a minute, or pick the photos again.`
          : err instanceof ApiError && err.status === 409
            ? 'A recipe with that id already exists — pick the photos again.'
            : describeError(err);
      patchBatch(batch.recipeId, { recipeState: 'failed', statusMessage: message });
      setBatches((prev) =>
        prev.map((b) =>
          b.recipeId === batch.recipeId
            ? {
                ...b,
                photos: b.photos.map((p) => ({ ...p, state: 'failed' as ChipState, statusMessage: message })),
              }
            : b,
        ),
      );
      if (needsSignOut(err)) setError(err);
    } finally {
      setListNonce((nonce) => nonce + 1);
    }
  }

  function onPick(event: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files ?? []);
    event.target.value = ''; // allow re-picking the same photo
    setError(null);
    if (files.length === 0) return;
    if (files.length > MAX_PHOTOS) {
      setError(new Error(`A recipe can hold up to ${MAX_PHOTOS} photos — please pick fewer.`));
      return;
    }
    const batchIndex = batches.length;
    const batch: Batch = {
      recipeId: uuidv4(),
      recipeState: 'uploading',
      photos: files.map((file) => ({ name: file.name || 'photo', state: 'waiting', file })),
    };
    setBatches((prev) => [...prev, batch]);
    void processBatch(batch, files, batchIndex);
  }

  return (
    <div className="home">
      <section className="card">
        <h1>Add a recipe</h1>
        <p className="muted">
          Pick up to {MAX_PHOTOS} photos of one recipe (e.g. its pages) — they are combined into a
          single recipe. Takes about 30–90 seconds to read.
        </p>
        <input
          ref={inputRef}
          type="file"
          accept="image/*"
          multiple
          className="file-input"
          aria-label="Choose recipe photos"
          onChange={onPick}
        />
        <button type="button" className="button primary" onClick={() => inputRef.current?.click()}>
          Pick photos
        </button>
      </section>

      {error ? <ErrorNotice error={error} /> : null}

      {batches.length > 0 && (
        <section className="card">
          <h2>This batch</h2>
          <ul className="photo-list">
            {batches.map((batch) => (
              <li key={batch.recipeId} className="batch-row">
                <div className="photo-row">
                  <span className="photo-name">
                    recipe · {batch.photos.length} photo{batch.photos.length === 1 ? '' : 's'}
                  </span>
                  <StatusChip state={batch.recipeState} />
                </div>
                {batch.statusMessage && <div className="photo-status">{batch.statusMessage}</div>}
                <ul className="photo-list">
                  {batch.photos.map((photo, index) => (
                    <li key={`${batch.recipeId}-${index}`}>
                      <div className="photo-row">
                        <span className="photo-name">{photo.name}</span>
                        <StatusChip state={photo.state} />
                      </div>
                      {photo.statusMessage && <div className="photo-status">{photo.statusMessage}</div>}
                    </li>
                  ))}
                </ul>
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
