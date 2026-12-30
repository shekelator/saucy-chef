/**
 * Voice screen (voice step 5, full track): live duplex session through the
 * voice proxy to Bedrock Nova 2 Sonic — Expo counterpart of the web
 * VoiceScreen, over the same WS protocol (see src/voice/session.ts).
 *
 * Same client-side rules as the web client:
 *  - the recipe "focus" NEVER comes from user text — only from the proxy's
 *    `{type:'state'}` frames (tool results), like the chat hand-off;
 *  - teardown on unmount (mic + socket + playback);
 *  - reconnects are manual — when the socket drops, the user taps again.
 *
 * The proxy is currently UNDEPLOYED: without `voiceWsUrl` in config the
 * screen shows a "voice not enabled" state and Talk stays off — no blind
 * connection attempts, no error noise.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Audio, InterruptionModeIOS, InterruptionModeAndroid } from 'expo-av';
import { getAccessToken } from '../src/frontend-shared';
import { config, isConfigured, isVoiceEnabled } from '../src/config';
import { createMicCapture, type MicCapture } from '../src/voice/capture';
import { ReplyPlayback } from '../src/voice/playback';
import { VoiceSession, type ProxyFrame, type VoiceSessionState } from '../src/voice/session';
import { ErrorBanner } from '../src/ui';

const OPENER: string =
  'Tap Talk and just speak — the assistant answers in its own voice and can be interrupted. Tap Done to hang up.';

export default function VoiceScreen() {
  const [notes, setNotes] = useState<string[]>([OPENER]);
  const [conn, setConn] = useState<VoiceSessionState>('closed');
  const [notice, setNotice] = useState<string | null>(null);
  const [toolNote, setToolNote] = useState<string | null>(null);
  const [interim, setInterim] = useState('');
  const [micError, setMicError] = useState<string | null>(null);
  const scrollRef = useRef<ScrollView>(null);

  const sessionRef = useRef<VoiceSession | null>(null);
  const micRef = useRef<MicCapture | null>(null);
  const playbackRef = useRef<ReplyPlayback | null>(null);
  // Voice's analog of the chat hand-off: id of the recipe the assistant last
  // acted on (from a tool result). Seeded into the NEXT session's start
  // frame. Never touches user-entered text.
  const focusRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    scrollRef.current?.scrollToEnd({ animated: true });
  }, [notes, interim, notice]);

  /** Stop mic + socket + playback. Idempotent; used on unmount and hang-up. */
  const teardown = useCallback(() => {
    micRef.current?.stop();
    micRef.current = null;
    sessionRef.current?.end(); // onState fires before the handlers detach
    sessionRef.current = null;
    playbackRef.current?.stop();
    playbackRef.current = null;
    setInterim('');
    void Audio.setAudioModeAsync({ allowsRecordingIOS: false });
  }, []);

  // Unmount cleanup: mic session teardown on every path away from this screen.
  useEffect(
    () => () => {
      teardown();
    },
    [teardown],
  );

  function onFrame(frame: ProxyFrame) {
    switch (frame.kind) {
      case 'transcript':
        setInterim(frame.text);
        break;
      case 'reply':
        if (frame.audio !== null) {
          playbackRef.current?.enqueue(frame.audio);
          setInterim('');
        }
        break;
      case 'tool':
        setToolNote(frame.ok ? `saved (${frame.tool})` : null);
        break;
      case 'state':
        if (frame.focusedRecipeId !== '') focusRef.current = frame.focusedRecipeId;
        break;
      case 'interrupted':
        // Barge-in: the user spoke over the reply — drop pending playback,
        // but keep the queue usable for the next reply.
        playbackRef.current?.interrupt();
        break;
      case 'notice':
        setNotice(frame.message);
        break;
      case 'end':
        break;
      default:
        break;
    }
  }

  /** Session state transitions: mic starts once, on `live` (== `ready`). */
  const onState = useCallback(
    (state: VoiceSessionState) => {
      setConn(state);
      if (state === 'live') {
        const session = sessionRef.current;
        if (session !== null) {
          micRef.current = createMicCapture((audio) => session.sendSpeech(audio));
          micRef.current.start();
        }
      } else {
        micRef.current?.stop();
        micRef.current = null;
        if (state === 'closed') {
          // Socket gone (proxy down / network): everything stops; reconnect
          // is manual — the Talk button flips back and the user taps again.
          playbackRef.current?.stop();
          playbackRef.current = null;
        }
      }
    },
    [],
  );

  async function connect() {
    if (conn !== 'closed') {
      teardown();
      return;
    }
    setNotice(null);
    setToolNote(null);
    setMicError(null);
    setNotes([OPENER]);

    // Permissions up front with a readable refusal (the capture module does
    // not handle permissions at all).
    const permission = await Audio.requestPermissionsAsync();
    if (!permission.granted) {
      setMicError('Microphone permission was refused — allow it in Settings, then tap Talk again.');
      return;
    }

    // iOS: record (mic) AND route reply playback to the speaker.
    try {
      await Audio.setAudioModeAsync({
        allowsRecordingIOS: true,
        playsInSilentModeIOS: true,
        interruptionModeIOS: InterruptionModeIOS.DoNotMix,
        interruptionModeAndroid: InterruptionModeAndroid.DoNotMix,
      });
    } catch {
      // Not fatal on every device; playback quality may degrade instead.
    }

    void (async () => {
      let token: string;
      try {
        token = await getAccessToken();
      } catch {
        setNotice('Sign in again to use voice.');
        return;
      }
      playbackRef.current = new ReplyPlayback();
      const session = new VoiceSession(
        config.voiceWsUrl ?? '',
        { onState, onFrame },
        focusRef.current,
      );
      sessionRef.current = session;
      session.connect(token);
    })();
  }

  const connectEnabled = isConfigured && isVoiceEnabled;

  return (
    <ScrollView contentContainerStyle={styles.wrap}>
      <View style={styles.head}>
        <Text style={styles.title}>Voice (live)</Text>
        {!isVoiceEnabled && <View style={styles.badge}><Text style={styles.badgeText}>not enabled yet</Text></View>}
        <Pressable
          style={[styles.button, (conn === 'live' || !connectEnabled) && styles.buttonSecondary]}
          disabled={!connectEnabled}
          onPress={() => void connect()}
        >
          {conn === 'connecting' ? (
            <ActivityIndicator size="small" color="#fff" />
          ) : (
            <Text style={styles.buttonLabel}>{conn === 'live' ? 'Done (hang up)' : 'Talk'}</Text>
          )}
        </Pressable>
      </View>

      {notice !== null && <ErrorBanner message={notice} />}
      {micError !== null && <ErrorBanner message={micError} />}
      {!isConfigured && (
        <Text style={styles.muted}>App not configured — set the runtime config first (app/README.md).</Text>
      )}
      {isConfigured && !isVoiceEnabled && (
        <Text style={styles.muted}>
          The voice proxy is not part of this deployment (it is a separate, deliberately paused stack). When its
          wss:// URL is configured, voice lights up here.
        </Text>
      )}
      {toolNote !== null && <Text style={styles.tool}>{toolNote}</Text>}
      {conn === 'live' && (
        <Text style={styles.live}>Live — speak any time; interrupt the assistant by just talking.</Text>
      )}
      {interim !== '' && <Text style={styles.interim}>…{interim}</Text>}

      <View style={styles.log}>
        {notes.map((text, index) => (
          <View key={index} style={styles.bubbleAssistant}>
            <Text>{text}</Text>
          </View>
        ))}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  wrap: { padding: 16, gap: 10 },
  head: { flexDirection: 'row', alignItems: 'center', gap: 10, flexWrap: 'wrap' },
  title: { fontSize: 22, fontWeight: '700', marginRight: 'auto' },
  badge: { backgroundColor: '#fdefd6', borderRadius: 999, paddingVertical: 2, paddingHorizontal: 10 },
  badgeText: { color: '#a26b00' },
  button: { backgroundColor: '#c05621', borderRadius: 10, paddingVertical: 10, paddingHorizontal: 16 },
  buttonSecondary: { backgroundColor: '#555' },
  buttonLabel: { color: '#fff', fontWeight: '600' },
  tool: { color: '#2b6cb0' },
  live: { color: '#1b5e20', backgroundColor: '#e5f3dd', borderRadius: 10, padding: 10 },
  interim: { color: '#555' },
  log: { gap: 8 },
  bubbleAssistant: { alignSelf: 'flex-start', backgroundColor: '#f1f1f4', borderRadius: 14, padding: 10, maxWidth: '85%' },
  muted: { color: '#666' },
});
