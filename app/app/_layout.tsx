/**
 * Root layout: the auth gate decides what renders — sign-in replaces the
 * whole router when signed out, so no route is reachable unauthenticated.
 */

import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useAuth, SignOutContext } from '../src/auth-state';
import SignInScreen from '../src/sign-in';

export default function Layout() {
  const { auth, onSignedIn, onSignOut } = useAuth();

  if (auth === 'checking') {
    return (
      <View style={styles.center}>
        <ActivityIndicator />
        <Text style={styles.muted}>Checking your session…</Text>
      </View>
    );
  }
  if (auth === 'signedOut') {
    // Screen components under /src so nothing route-like is public signed-out.
    return <SignInScreen onSignedIn={onSignedIn} />;
  }

  return (
    <>
      <StatusBar style="dark" />
      {/* Sign-out lives on the home screen; the context routes it back here,
          which unmounts every screen (mic + socket teardown via cleanup). */}
      <SignOutContext.Provider value={onSignOut}>
        <Stack screenOptions={{ headerTitle: 'saucy chef' }} />
      </SignOutContext.Provider>
    </>
  );
}

export const unstable_settings = {
  // Re-entry lands on the (auth-gated) home screen.
  initialRouteName: 'index',
};

const styles = StyleSheet.create({
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12 },
  muted: { color: '#666' },
});
