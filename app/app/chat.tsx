/**
 * Chat screen (chat step 4): a plain text chat with the recipe assistant —
 * direct port of frontend/src/web/ChatScreen.tsx. The transcript lives in
 * component state (the backend is stateless per turn); one send = one
 * POST /chat with the full history. Same client-side rules as web: NO recipe
 * ids typed or sent by the user — the only id crossing turns is the one the
 * server echoes back in `currentRecipeId`.
 */

import { useEffect, useRef, useState } from 'react';
import { KeyboardAvoidingView, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { ApiError, sendChatTurn, type ChatMessage } from '../src/frontend-shared';
import { describeError } from '../src/errors';
import { ErrorBanner } from '../src/ui';

const OPENER: ChatMessage = {
  role: 'assistant',
  content:
    "Hi! I can help you find a recipe, answer questions about it, or save a note on it — say what you're after.",
};

export default function ChatScreen() {
  const [history, setHistory] = useState<ChatMessage[]>([OPENER]);
  // The transcript sent to the API excludes the local opener (the server
  // requires the first message to be from the user).
  const [input, setInput] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [stoppedEarly, setStoppedEarly] = useState(false);
  // Focused-recipe hand-off: /chat is stateless per turn (history is
  // text-only), so the response echoes back which recipe the turn acted on
  // and we send it again next time — the assistant resolves "that recipe"
  // without a lookup. Never set from raw user text.
  const [focusedRecipeId, setFocusedRecipeId] = useState<string | undefined>(undefined);
  const scrollRef = useRef<ScrollView>(null);

  useEffect(() => {
    scrollRef.current?.scrollToEnd({ animated: true });
  }, [history, pending]);

  async function send() {
    const content = input.trim();
    if (content === '' || pending) return;
    const sent = [...history, { role: 'user' as const, content }];
    setHistory(sent);
    setInput('');
    setError(null);
    setStoppedEarly(false);
    setPending(true);
    try {
      const response = await sendChatTurn(sent.filter((_, i) => i > 0), focusedRecipeId);
      setFocusedRecipeId(response.currentRecipeId ?? focusedRecipeId);
      setHistory([
        ...sent,
        ...(response.reply === ''
          ? [{ role: 'assistant' as const, content: 'I could not finish that in one turn — try narrowing the request.' }]
          : [{ role: 'assistant' as const, content: response.reply }]),
      ]);
      setStoppedEarly(response.stoppedEarly);
    } catch (err) {
      // Keep the user's message visible; show what happened underneath.
      setError(err);
      if (err instanceof ApiError && err.status === 429) {
        setHistory([
          ...sent,
          { role: 'assistant', content: 'You are going a bit fast — give it a few seconds and try again.' },
        ]);
      }
    } finally {
      setPending(false);
    }
  }

  function reset() {
    setHistory([OPENER]);
    setError(null);
    setStoppedEarly(false);
    // A reset also forgets the focus hand-off — it belongs to the transcript.
    setFocusedRecipeId(undefined);
  }

  return (
    <KeyboardAvoidingView behavior="padding" style={styles.wrap}>
      <View style={styles.head}>
        <Text style={styles.title}>Chef chat</Text>
        <Pressable disabled={pending} onPress={reset} hitSlop={8}>
          <Text style={styles.subtle}>New conversation</Text>
        </Pressable>
      </View>

      {stoppedEarly && (
        <View style={styles.banner}>
          <Text>The assistant hit its tool budget mid-turn — continue in a new message.</Text>
        </View>
      )}

      <ScrollView ref={scrollRef} style={styles.log}>
        {history.map((message, index) => (
          <View
            key={`${index}-${message.role}`}
            style={message.role === 'user' ? styles.bubbleUser : styles.bubbleAssistant}
          >
            <Text style={message.role === 'user' ? styles.bubbleUserText : undefined}>{message.content}</Text>
          </View>
        ))}
        {pending && (
          <View style={styles.bubbleAssistant}>
            <Text>Working…</Text>
          </View>
        )}
      </ScrollView>

      {error !== null && <ErrorBanner message={describeError(error)} />}
      {error instanceof ApiError && error.status === 503 && (
        <Text style={styles.muted}>Search is warming up on the server — try again in a minute.</Text>
      )}

      <View style={styles.inputRow}>
        <TextInput
          style={styles.input}
          value={input}
          onChangeText={setInput}
          placeholder="Ask about your recipes…"
          editable={!pending}
          multiline
        />
        <Pressable
          style={[styles.send, (pending || input.trim() === '') && styles.sendOff]}
          disabled={pending || input.trim() === ''}
          onPress={() => void send()}
        >
          <Text style={styles.sendLabel}>Send</Text>
        </Pressable>
      </View>

      <Text style={styles.muted}>
        The assistant can only see your recipes and confirms before saving anything.
      </Text>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  wrap: { flex: 1, padding: 16, gap: 8 },
  head: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  title: { fontSize: 22, fontWeight: '700' },
  subtle: { color: '#555' },
  banner: { backgroundColor: '#fbe3e4', borderRadius: 10, padding: 10 },
  log: { flex: 1, gap: 8 },
  bubbleUser: {
    alignSelf: 'flex-end',
    backgroundColor: '#e7f0fe',
    borderRadius: 14,
    padding: 10,
    maxWidth: '85%',
  },
  bubbleUserText: { color: '#123' },
  bubbleAssistant: {
    alignSelf: 'flex-start',
    backgroundColor: '#f1f1f4',
    borderRadius: 14,
    padding: 10,
    maxWidth: '85%',
  },
  inputRow: { flexDirection: 'row', gap: 8, alignItems: 'flex-end' },
  input: {
    flex: 1,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: '#c9c9cf',
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
    minHeight: 40,
  },
  send: { backgroundColor: '#c05621', borderRadius: 10, paddingHorizontal: 16, paddingVertical: 10 },
  sendOff: { opacity: 0.5 },
  sendLabel: { color: '#fff', fontWeight: '600' },
  muted: { color: '#666' },
});
