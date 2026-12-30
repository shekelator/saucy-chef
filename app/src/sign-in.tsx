/**
 * Sign-in screen (auth shell for the Expo app): email + password sign-in
 * with sign-up/confirm on the same form. The heavy lifting is Amplify v6's
 * `aws-amplify/auth` — identical to the web Authenticator under the hood,
 * with the same user pool (config from the shared config layer). No
 * hosted-UI/OAuth, matching the MVP's direct-credentials flow.
 *
 * Once signed in, the first token fetch happens through the shared layer;
 * we call getAccessToken() to warm/refresh it and confirm success.
 */

import { useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
} from 'react-native';
import { confirmSignUp, signIn, signUp } from 'aws-amplify/auth';
import { configureAuth, getAccessToken, NotConfiguredError } from './frontend-shared';

const NOT_CONFIGURED = 'App not configured — set the Cognito pool ids (see app/README.md).';

type Stage = 'sign-in' | 'sign-up' | 'confirm';

export default function SignInScreen({ onSignedIn }: { onSignedIn: () => void }) {
  const [stage, setStage] = useState<Stage>('sign-in');
  const [pending, setPending] = useState(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);

  function describe(err: unknown): string {
    if (err instanceof NotConfiguredError) return NOT_CONFIGURED;
    if (err instanceof Error && err.message.trim() !== '') return err.message;
    return 'Something went wrong — try again.';
  }

  async function submit() {
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      // Configure (or fail clearly) BEFORE touching aws-amplify/auth.
      configureAuth();
      if (stage === 'sign-in') {
        const result = await signIn({ username: email.trim(), password });
        if (result.isSignedIn) {
          await getAccessToken(); // warm the shared auth layer before routing
          onSignedIn();
          return;
        }
        if (result.nextStep.signInStep === 'CONFIRM_SIGN_UP') {
          setStage('confirm');
          return;
        }
        setError(`Sign-in needs an extra step the app does not handle yet (${result.nextStep.signInStep}).`);
        setStage('sign-in');
      } else if (stage === 'sign-up') {
        const result = await signUp({ username: email.trim(), password });
        if (result.nextStep.signUpStep === 'CONFIRM_SIGN_UP') {
          setStage('confirm');
        } else {
          setError('Account creation needs an extra step the app does not handle yet.');
          setStage('sign-in');
        }
      } else {
        await confirmSignUp({ username: email.trim(), confirmationCode: code.trim() });
        setStage('sign-in');
        setError(null);
      }
    } catch (err) {
      setError(describe(err));
      setStage(stage === 'confirm' ? 'confirm' : 'sign-in');
    } finally {
      setPending(false);
    }
  }

  return (
    <KeyboardAvoidingView behavior="padding" style={styles.wrap}>
      <Text style={styles.title}>saucy chef</Text>
      <Text style={styles.muted}>Your recipes, signed in with the app's Cognito user pool.</Text>

      {stage === 'confirm' ? (
        <TextInput
          style={styles.input}
          placeholder="6-digit code from your email"
          keyboardType="number-pad"
          autoCapitalize="none"
          value={code}
          onChangeText={setCode}
        />
      ) : (
        <>
          <TextInput
            style={styles.input}
            placeholder="Email"
            keyboardType="email-address"
            autoCapitalize="none"
            autoCorrect={false}
            textContentType="emailAddress"
            value={email}
            onChangeText={setEmail}
          />
          {stage === 'sign-up' && (
            <Text style={styles.muted}>At least 8 characters (the pool's default policy).</Text>
          )}
          <TextInput
            style={styles.input}
            placeholder="Password"
            secureTextEntry
            autoCapitalize="none"
            textContentType={stage === 'sign-up' ? 'newPassword' : 'password'}
            value={password}
            onChangeText={setPassword}
          />
        </>
      )}

      {error !== null && <Text style={styles.error}>{error}</Text>}

      <Pressable
        style={[styles.button, (pending || disabledSubmit(stage, email, password, code)) && styles.buttonOff]}
        disabled={pending || disabledSubmit(stage, email, password, code)}
        onPress={() => void submit()}
      >
        {pending ? <ActivityIndicator color="#fff" /> : <Text style={styles.buttonLabel}>{buttonLabel(stage)}</Text>}
      </Pressable>

      {stage === 'confirm' && (
        <Pressable onPress={() => setStage('sign-in')}>
          <Text style={styles.link}>Back to sign-in</Text>
        </Pressable>
      )}
      {stage !== 'confirm' && (
        <Pressable
          onPress={() => {
            setStage(stage === 'sign-in' ? 'sign-up' : 'sign-in');
            setError(null);
          }}
        >
          <Text style={styles.link}>
            {stage === 'sign-in' ? 'No account yet? Sign up' : 'Have an account? Sign in'}
          </Text>
        </Pressable>
      )}
    </KeyboardAvoidingView>
  );
}

function disabledSubmit(stage: Stage, email: string, password: string, code: string): boolean {
  if (stage === 'confirm') return code.trim().length < 6;
  return email.trim() === '' || password === '';
}

function buttonLabel(stage: Stage): string {
  if (stage === 'sign-up') return 'Sign up';
  if (stage === 'confirm') return 'Confirm code';
  return 'Sign in';
}

const styles = StyleSheet.create({
  wrap: { flex: 1, justifyContent: 'center', padding: 24, gap: 12 },
  title: { fontSize: 32, fontWeight: '700' },
  muted: { color: '#666' },
  input: {
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: '#c9c9cf',
    borderRadius: 10,
    paddingVertical: 10,
    paddingHorizontal: 12,
    fontSize: 16,
  },
  button: { backgroundColor: '#c05621', borderRadius: 10, paddingVertical: 12, alignItems: 'center' },
  buttonOff: { opacity: 0.5 },
  buttonLabel: { color: '#fff', fontWeight: '600', fontSize: 16 },
  error: { color: '#b00020' },
  link: { color: '#1a5fb4', textAlign: 'center', paddingVertical: 6 },
});
