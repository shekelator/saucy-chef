/**
 * JSON doc → markdown conversion (platform-neutral, per contract:
 * "JSON→markdown conversion happens in the frontend"). Tolerant: missing
 * fields render as nothing instead of crashing.
 */

import type { RecipeDoc, RecipeIngredient } from './types';

function line(value: string | undefined): string {
  return (value ?? '').trim();
}

function ingredientText(ingredient: RecipeIngredient): string {
  const main = [line(ingredient.quantity), line(ingredient.unit), line(ingredient.item)]
    .filter(Boolean)
    .join(' ')
    .trim();
  const note = line(ingredient.note);
  const withoutNote = main || '- (unnamed ingredient)';
  return note ? `${withoutNote} (${note})` : withoutNote;
}

/** Render a RecipeDoc as markdown. Never throws on partial data.
 * `includeTitle: false` skips the leading `# title` — used on screens that
 * already render the title as a page heading (which caused the title to
 * appear twice). */
export function docToMarkdown(
  doc: RecipeDoc | null | undefined,
  opts: { includeTitle?: boolean } = {},
): string {
  if (!doc) return '_No recipe content yet._';
  const includeTitle = opts.includeTitle ?? true;

  const out: string[] = [];
  const title = line(doc.title);
  if (includeTitle) out.push(`# ${title || 'Untitled recipe'}`);

  const meta = [
    doc.servings ? `Servings: ${line(doc.servings)}` : '',
    doc.sourceUrl ? `[Source](${line(doc.sourceUrl)})` : '',
  ].filter(Boolean);
  if (meta.length > 0) out.push('', meta.join(' · '));

  const notes = (doc.notes ?? [])
    .map((n) => line(typeof n === 'string' ? n : JSON.stringify(n)))
    .filter(Boolean);

  if ((doc.ingredients ?? []).length > 0) {
    out.push('', '## Ingredients', '');
    for (const ingredient of doc.ingredients) {
      const text = ingredient
        ? ingredientText(ingredient)
        : typeof ingredient === 'string'
          ? ingredient
          : JSON.stringify(ingredient);
      out.push(text ? `- ${text}` : '- (unnamed ingredient)');
    }
  }

  if ((doc.steps ?? []).length > 0) {
    out.push('', '## Steps', '');
    doc.steps.forEach((step, index) => {
      const text = line(typeof step === 'string' ? step : JSON.stringify(step));
      out.push(`${index + 1}. ${text || '_(empty step)_'}`);
    });
  }

  if (notes.length > 0) {
    out.push('', '## Notes', '');
    for (const note of notes) out.push(`- ${line(note)}`);
  }

  return out.join('\n');
}
