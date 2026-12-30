/**
 * Recipe detail (GET /recipes/{recipeId}) — Expo counterpart of the web
 * RecipeDetailScreen: status chip for non-ready states, doc rendered as
 * markdown TEXT via the shared docToMarkdown (no markdown renderer in this
 * skeleton; see app/README.md TODOs), "I made this!" and soft-delete, and
 * the original photos from the presigned `imageUrls`.
 */

import { useCallback, useEffect, useState } from 'react';
import { Alert, Image, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { deleteRecipe, docToMarkdown, getRecipe, markRecipeMade, type RecipeDetail } from '../../src/frontend-shared';
import { describeError } from '../../src/errors';
import { ErrorBanner, StatusChip, chipForStatus } from '../../src/ui';

export default function RecipeDetailScreen() {
  const { recipeId } = useLocalSearchParams<{ recipeId: string }>();
  const router = useRouter();
  const [detail, setDetail] = useState<RecipeDetail | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [deleting, setDeleting] = useState(false);
  const [marking, setMarking] = useState(false);

  const id = typeof recipeId === 'string' ? recipeId : '';

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setDetail(await getRecipe(id));
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  async function onDelete() {
    if (detail === null || deleting) return;
    Alert.alert('Delete this recipe?', 'It disappears from your list; the photos are kept in storage.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: () => {
          void (async () => {
            setDeleting(true);
            try {
              await deleteRecipe(detail.recipeId);
              router.back();
            } catch (err) {
              setDeleting(false);
              setError(err);
            }
          })();
        },
      },
    ]);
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
        return { ...prev, madeDates: updated, lastMade: res.lastMade };
      });
    } catch (err) {
      setError(err);
    } finally {
      setMarking(false);
    }
  }

  if (error !== null) {
    return (
      <ScrollView contentContainerStyle={styles.wrap}>
        <ErrorBanner message={describeError(error)} />
      </ScrollView>
    );
  }
  if (loading || detail === null) {
    return <Text style={[styles.wrap, styles.muted]}>Loading recipe…</Text>;
  }

  const chip = chipForStatus(detail.status);
  const imageEntries = Object.entries(detail.imageUrls ?? {}).filter(([, url]) => url !== '');
  const dates = detail.madeDates ?? [];
  const lastMade = detail.lastMade ?? null;
  const madeLabel =
    lastMade !== null
      ? `made ${lastMade.slice(0, 10)}${dates.length > 1 ? ` · ${dates.length} times` : ''}`
      : '';

  return (
    <ScrollView contentContainerStyle={styles.wrap}>
      <View style={styles.head}>
        <Text style={styles.title}>{detail.name || detail.doc?.title || 'Recipe'}</Text>
        {/* ready needs no badge — the made-date conveys the useful part */}
        {chip !== 'ready' && <StatusChip state={chip} />}
      </View>

      {chip === 'ready' && (
        <Pressable style={styles.primaryButton} disabled={marking} onPress={() => void onMade()}>
          <Text style={styles.primaryLabel}>{marking ? 'Marking…' : 'I made this!'}</Text>
        </Pressable>
      )}
      {chip === 'ready' && madeLabel !== '' && <Text style={styles.muted}>{madeLabel}</Text>}

      {detail.statusMessage !== undefined && detail.statusMessage !== '' && (
        <View style={styles.banner}>
          <Text>{detail.statusMessage}</Text>
        </View>
      )}

      {detail.status === 'ready' && detail.doc !== null ? (
        <View style={styles.cardText}>
          <Text selectable>{docToMarkdown(detail.doc, { includeTitle: false })}</Text>
        </View>
      ) : (
        <Text style={styles.muted}>
          {detail.status === 'pending'
            ? 'Still processing the photo… come back in a moment.'
            : detail.status === 'deleted'
              ? 'This recipe was deleted.'
              : 'Processing failed — see the status above.'}
        </Text>
      )}

      {chip !== 'deleted' && (
        <Pressable disabled={deleting} onPress={() => void onDelete()}>
          <Text>{deleting ? 'Deleting…' : 'Delete recipe'}</Text>
        </Pressable>
      )}

      {imageEntries.length > 0 && (
        <View style={styles.cardText}>
          <Text style={styles.section}>Photos</Text>
          {imageEntries.map(([key, url]) => (
            <Image key={key} source={{ uri: url }} style={styles.photo} accessibilityLabel="Original recipe photo" />
          ))}
        </View>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  wrap: { padding: 16, gap: 12 },
  head: { flexDirection: 'row', gap: 10, alignItems: 'center', flexWrap: 'wrap' },
  title: { fontSize: 24, fontWeight: '700', flexShrink: 1 },
  cardText: { backgroundColor: '#fff', borderRadius: 12, padding: 12, gap: 8 },
  section: { fontSize: 16, fontWeight: '600' },
  photo: { width: '100%', aspectRatio: 1.5, borderRadius: 8, backgroundColor: '#eee' },
  primaryButton: { backgroundColor: '#c05621', borderRadius: 10, paddingVertical: 12, alignItems: 'center' },
  primaryLabel: { color: '#fff', fontWeight: '600', fontSize: 16 },
  banner: { backgroundColor: '#fdefd6', borderRadius: 10, padding: 12 },
  muted: { color: '#666' },
});
