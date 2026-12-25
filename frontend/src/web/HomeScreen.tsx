/**
 * Home screen: pick photos (screen 1) and see the recipe list (screen 2).
 * Each photo runs the contract flow: uuid recipeId+imageId ->
 * POST /images/upload-url -> presigned POST -> POST /recipes ->
 * poll GET /recipes/{recipeId} every ~2s (cap ~3 min).
 */

import { useRef, useState } from 'react';
import {
  ApiError,
  RecipeTimeoutError,
  uploadAndRegisterRecipe,
  waitForRecipe,
} from '../api';
import { uuidv4 } from '../uuid';
import RecipeList from './RecipeList';
import StatusChip, { type ChipState } from './StatusChip';
import { ErrorNotice, describeError, needsSignOut } from './errors';

interface PhotoItem {
  /** uuid v4, doubles as the recipeId */
  recipeId: string;
  name: string;
  state: ChipState;
  statusMessage?: string;
  file: File;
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

export default function HomeScreen() {
  const [photos, setPhotos] = useState<PhotoItem[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [listNonce, setListNonce] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const patchPhoto = (recipeId: string, patch: Partial<PhotoItem>) => {
    setPhotos((prev) => prev.map((photo) => (photo.recipeId === recipeId ? { ...photo, ...patch } : photo)));
  };

  async function processPhoto(item: PhotoItem): Promise<void> {
    patchPhoto(item.recipeId, { state: 'uploading' });
    try {
      await uploadAndRegisterRecipe({
        recipeId: item.recipeId,
        contentType: requestContentType(item.file),
        size: item.file.size,
        file: item.file,
      });
      patchPhoto(item.recipeId, { state: 'processing' });
      const detail = await waitForRecipe(item.recipeId, { timeoutMs: POLL_TIMEOUT_MS });
      if (detail.status === 'ready') {
        patchPhoto(item.recipeId, { state: 'ready' });
      } else {
        patchPhoto(item.recipeId, {
          state: 'failed',
          statusMessage: detail.statusMessage ?? detail.status,
        });
      }
    } catch (err) {
      if (err instanceof RecipeTimeoutError) {
        patchPhoto(item.recipeId, {
          state: 'failed',
          statusMessage: `${err.message} It may still finish — check the list below in a minute, or pick the photo again.`,
        });
      } else if (err instanceof ApiError && err.status === 409) {
        patchPhoto(item.recipeId, {
          state: 'failed',
          statusMessage: 'That recipe id already exists — pick the photo again.',
        });
      } else {
        patchPhoto(item.recipeId, { state: 'failed', statusMessage: describeError(err) });
        if (needsSignOut(err)) setError(err);
      }
    } finally {
      setListNonce((nonce) => nonce + 1);
    }
  }

  function onPick(event: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files ?? []);
    event.target.value = ''; // allow re-picking the same photo
    setError(null);
    const items = files.map<PhotoItem>((file) => ({
      recipeId: uuidv4(),
      name: file.name || 'photo',
      state: 'waiting',
      file,
    }));
    setPhotos((prev) => [...prev, ...items]);
    for (const item of items) void processPhoto(item);
  }

  return (
    <div className="home">
      <section className="card">
        <h1>Add recipes</h1>
        <p className="muted">Choose one or more recipe photos. Each takes about 30–90 seconds to read.</p>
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

      {photos.length > 0 && (
        <section className="card">
          <h2>This batch</h2>
          <ul className="photo-list">
            {photos.map((photo) => (
              <li key={photo.recipeId}>
                <div className="photo-row">
                  <span className="photo-name">{photo.name}</span>
                  <StatusChip state={photo.state} />
                </div>
                {photo.statusMessage && <div className="photo-status">{photo.statusMessage}</div>}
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
