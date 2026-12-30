/**
 * Small shared UI pieces (web has StatusChip.tsx / errors banner styles;
 * here the equivalents are React Native views). Deliberately minimal —
 * this skeleton keeps styling plain and structural, no design system.
 */

import { StyleSheet, Text, View } from 'react-native';
import type { RecipeManifestEntry, RecipeStatus } from './frontend-shared';

/** StatusChip equivalent: the same 4 states as the web chip. */
export function StatusChip({ state }: { state: ChipState }) {
  const style =
    state === 'ready'
      ? [styles.chip, styles.ready]
      : state === 'failed'
        ? [styles.chip, styles.failed]
        : state === 'deleted'
          ? [styles.chip, styles.deleted]
          : [styles.chip, styles.processing];
  return (
    <View style={style}>
      <Text style={styles.chipText}>{state}</Text>
    </View>
  );
}

export type ChipState = 'ready' | 'failed' | 'deleted' | 'processing';

/** Same mapping as web RecipeList.chipState(). */
export function chipState(entry: RecipeManifestEntry): ChipState {
  if (entry.deleted) return 'deleted';
  return entry.status === 'ready' ? 'ready' : entry.status === 'failed' ? 'failed' : 'processing';
}

/** Same fallback label as web RecipeList.displayName(). */
export function displayName(entry: RecipeManifestEntry): string {
  if (entry.name && entry.name.trim() !== '') return entry.name;
  return entry.recipeId.length > 10 ? `recipe ${entry.recipeId.slice(0, 8)}…` : `recipe ${entry.recipeId}`;
}

/** Map a RecipeStatus onto a chip state for detail pages. */
export function chipForStatus(status: RecipeStatus): ChipState {
  return status === 'ready' ? 'ready' : status === 'failed' ? 'failed' : 'processing';
}

export function ErrorBanner({ message }: { message: string }) {
  return (
    <View style={styles.errorBanner}>
      <Text style={styles.errorText}>{message}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  chip: {
    alignSelf: 'flex-start',
    borderRadius: 999,
    paddingVertical: 2,
    paddingHorizontal: 10,
  },
  ready: { backgroundColor: '#e5f3dd' },
  failed: { backgroundColor: '#fbe3e4' },
  deleted: { backgroundColor: '#e8e8ea' },
  processing: { backgroundColor: '#fdefd6' },
  chipText: { fontSize: 12, color: '#333' },
  errorBanner: {
    backgroundColor: '#fbe3e4',
    borderRadius: 10,
    padding: 12,
  },
  errorText: { color: '#b00020' },
});
