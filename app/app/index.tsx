/**
 * Home: the recipe list (GET /recipes/manifest) — the Expo counterpart of
 * the web RecipeList. Server-authoritative reads: refresh is manual
 * (pull-to-refresh) like the web's reload; no local caching layer in this
 * branch (see docs/app-design.md § Offline). Sign-out lives here because
 * this is the app's hub.
 */

import { useCallback, useEffect, useState } from 'react';
import { Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Link, useRouter } from 'expo-router';
import { getRecipeManifest, type RecipeManifestEntry } from '../src/frontend-shared';
import { describeError, needsSignOut } from '../src/errors';
import { useSignOut } from '../src/auth-state';
import { isConfigured } from '../src/config';
import { ErrorBanner, StatusChip, chipState, displayName } from '../src/ui';

export default function HomeScreen() {
  const router = useRouter();
  const onSignOut = useSignOut();
  const [entries, setEntries] = useState<RecipeManifestEntry[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    try {
      const { recipes } = await getRecipeManifest();
      // Deleted recipes vanish from the list (contract: soft-delete).
      setEntries(
        recipes
          .filter((entry) => !entry.deleted)
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
      );
    } catch (err) {
      setError(err);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  function onRefresh() {
    setRefreshing(true);
    void load().finally(() => setRefreshing(false));
  }

  return (
    <ScrollView
      contentContainerStyle={styles.wrap}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
    >
      {!isConfigured && (
        <View style={styles.banner}>
          <Text>
            App not configured — real API / user-pool ids are missing (see app/README.md, "Configuration").
          </Text>
        </View>
      )}
      {error !== null && <ErrorBanner message={describeError(error)} />}
      {error !== null && needsSignOut(error) && (
        <Text style={styles.muted}>Your session may have expired (401/403) — sign out below and sign in again.</Text>
      )}

      {entries === null && error === null && <Text style={styles.muted}>Loading recipes…</Text>}
      {entries !== null && entries.length === 0 && (
        <Text style={styles.muted}>
          No recipes yet — for now, import your first one from the web app (photo upload comes to the app later; see app/README.md TODOs).
        </Text>
      )}

      {entries !== null && (
        <View style={styles.card}>
          {entries.map((entry) => {
            const state = chipState(entry);
            return (
              <Pressable
                key={entry.recipeId}
                style={styles.row}
                onPress={() => router.push({ pathname: '/recipe/[recipeId]', params: { recipeId: entry.recipeId } })}
              >
                <Text style={styles.rowTitle}>{displayName(entry)}</Text>
                {/* ready is the quiet default — the made-date carries the info */}
                {state === 'ready' ? (
                  <Text style={styles.muted}>{entry.lastMade !== null ? `made ${entry.lastMade.slice(0, 10)}` : ''}</Text>
                ) : (
                  <StatusChip state={state} />
                )}
              </Pressable>
            );
          })}
        </View>
      )}

      <View style={styles.card}>
        <Link href="/chat" style={styles.link}>
          Chef chat
        </Link>
        <Link href="/voice" style={styles.link}>
          Live voice
        </Link>
      </View>

      <Pressable style={styles.subtleButton} onPress={onSignOut}>
        <Text>Sign out</Text>
      </Pressable>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  wrap: { padding: 16, gap: 12 },
  card: {
    backgroundColor: '#fff',
    borderRadius: 12,
    padding: 12,
    gap: 10,
    shadowColor: '#000',
    shadowOpacity: 0.06,
    shadowRadius: 4,
    shadowOffset: { width: 0, height: 1 },
  },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8 },
  rowTitle: { fontSize: 16, fontWeight: '600', flexShrink: 1 },
  banner: { backgroundColor: '#fdefd6', borderRadius: 10, padding: 12 },
  muted: { color: '#666' },
  link: { color: '#1a5fb4', fontSize: 16, paddingVertical: 4 },
  subtleButton: { padding: 12, alignItems: 'center', borderRadius: 10, backgroundColor: '#e8e8ea' },
});
