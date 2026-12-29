/**
 * Voice lite screen (voice step 5, "lite" track): push-to-talk voice over the
 * EXISTING text-chat backend. Browser Speech Recognition (Safari 14.1+/Chrome
 * webkitSpeechRecognition) transcribes to text, each finalized utterance is
 * sent to POST /chat (same stateless turn contract + currentRecipeId
 * hand-off as the chat screen), and the assistant reply is spoken via the
 * browser SpeechSynthesis API. No new backend, no streaming infra.
 *
 * UI (v3): chat-style — history scrolls, the Talk dock is pinned at the
 * bottom; bubbles/CSS are shared with the chat screen.
 *
 * Reliability notes (live Safari/Chrome sessions, v1..v3):
 * - Tap-per-turn is the DEFAULT: every tap is a fresh user gesture, which is
 *   what unlocks both the mic and the speech engine on Safari/iOS. The
 *   engine is "primed" inside the tap gesture (a silent utterance).
 * - Some engines never fire speechSynthesis `onend` (Chrome quirk): a
 *   duration watchdog un-sticks the state, the Chrome `paused` state is
 *   resumed before cancel(), and every assistant bubble keeps a 🔊 button
 *   as a guaranteed-gesture fallback.
 * - Recognition sessions are recreated FRESH per turn (stale start()
 *   attempts throw InvalidStateError and used to be swallowed behind a
 *   lying "listening" banner); every failure path sets a real notice.
 * - Hands-free ("keep listening", opt-in) loops turn→listen with the same
 *   fresh-session handling.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, sendChatTurn } from '../api';
import type { ChatMessage } from '../types';

// webkitSpeechRecognition is DOM-exposed but not in TS's lib.dom.
interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((event: SpeechRecognitionResultEventLike) => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  onend: (() => void) | null;
}
interface SpeechRecognitionResultLike {
  readonly length: number;
  isFinal: boolean;
  [index: number]: { transcript: string };
}
interface SpeechRecognitionResultEventLike {
  resultIndex: number;
  results: { readonly length: number; [index: number]: SpeechRecognitionResultLike };
}
type RecognitionCtor = new () => SpeechRecognitionLike;

const OPENER: ChatMessage = {
  role: 'assistant',
  content: 'Voice mode: tap Talk, speak one request, and I answer out loud. Then tap Talk again for the next request — or tick “keep listening” for hands-free.',
};

/** Grace before/after the duration estimate for engine startup. */
const SPEAK_LEAD_MS = 600;
/** Sentence boundary: final result + this much quiet → send. */
const SEND_QUIET_MS = 900;

/** Conservative TTS estimate; the watchdog only un-sticks a dead engine. */
function speechDurationMs(text: string): number {
  return Math.min(45_000, Math.max(3_000, text.length * 55)) + SPEAK_LEAD_MS;
}

export default function VoiceScreen() {
  const [history, setHistory] = useState<ChatMessage[]>([OPENER]);
  const [focusedRecipeId, setFocusedRecipeId] = useState<string | undefined>(undefined);
  const [listening, setListening] = useState(false);
  const [busy, setBusy] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [readAloud, setReadAloud] = useState(true);
  const [keepListening, setKeepListening] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [interim, setInterim] = useState('');

  // ---- refs: fresh-state mirrors (recognition callbacks live long) --------
  const historyRef = useRef<ChatMessage[]>(history);
  const focusedRef = useRef<string | undefined>(focusedRecipeId);
  const readAloudRef = useRef(readAloud);
  const keepListeningRef = useRef(keepListening);
  const busyRef = useRef(false);
  useEffect(() => { historyRef.current = history; }, [history]);
  useEffect(() => { focusedRef.current = focusedRecipeId; }, [focusedRecipeId]);
  useEffect(() => { readAloudRef.current = readAloud; }, [readAloud]);
  useEffect(() => { keepListeningRef.current = keepListening; }, [keepListening]);

  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const micWantedRef = useRef(false);
  const speakStartedRef = useRef(false);
  const speakWatchRef = useRef<number | null>(null);
  const sendTimerRef = useRef<number | null>(null);
  const restartTimerRef = useRef<number | null>(null);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [history, interim, busy, listening]);

  // ---- cross-callback wiring ----------------------------------------------
  const micAfterReplyRef = useRef<() => void>(() => { /* replaced below */ });
  const speakReplyRef = useRef<((text: string) => void) | null>(null);
  const startRecognitionRef = useRef<((handsFree: boolean) => boolean) | null>(null);

  /** Prime the engine inside a tap gesture (silent utterance). */
  function primeSpeechEngine(): void {
    try {
      // Chrome keeps a global paused state across sessions — clear it first.
      window.speechSynthesis.resume();
      window.speechSynthesis.cancel();
      const priming = new SpeechSynthesisUtterance(' ');
      priming.volume = 0;
      window.speechSynthesis.speak(priming);
    } catch {
      /* engine unavailable — the 🔊 fallback still works */
    }
  }

  function queueRestart(): void {
    if (restartTimerRef.current !== null) window.clearTimeout(restartTimerRef.current);
    restartTimerRef.current = window.setTimeout(() => {
      restartTimerRef.current = null;
      if (keepListeningRef.current && !busyRef.current && !window.speechSynthesis.speaking) {
        startRecognitionRef.current?.(true);
      }
    }, 1_200);
  }

  function speakReply(text: string): void {
    if (speakWatchRef.current !== null) {
      window.clearTimeout(speakWatchRef.current);
      speakWatchRef.current = null;
    }
    window.speechSynthesis.resume();
    window.speechSynthesis.cancel();
    if (!readAloudRef.current || text === '') {
      setSpeaking(false);
      micAfterReplyRef.current();
      return;
    }
    speakStartedRef.current = false;
    setSpeaking(true);
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = 'en-US';
    utter.rate = 1.0;
    utter.onstart = () => {
      speakStartedRef.current = true;
      setSpeaking(true);
    };
    utter.onend = () => {
      if (speakWatchRef.current !== null) window.clearTimeout(speakWatchRef.current);
      speakWatchRef.current = null;
      setSpeaking(false);
      micAfterReplyRef.current();
    };
    utter.onerror = () => {
      if (speakWatchRef.current !== null) window.clearTimeout(speakWatchRef.current);
      speakWatchRef.current = null;
      setSpeaking(false);
      micAfterReplyRef.current();
    };
    window.speechSynthesis.speak(utter);
    // Watchdog: engines that never fire onend (Chrome quirk) must un-stick.
    speakWatchRef.current = window.setTimeout(() => {
      speakWatchRef.current = null;
      setSpeaking(false);
      if (readAloudRef.current && !speakStartedRef.current) {
        setNotice('Reply sound needs a tap: use 🔊 next to the last message.');
      }
      window.speechSynthesis.cancel();
      micAfterReplyRef.current();
    }, speechDurationMs(text) + SPEAK_LEAD_MS);
  }

  const sendUtterance = useCallback(
    async (text: string) => {
      const trimmed = text.trim();
      if (trimmed === '' || busyRef.current) {
        busyRef.current = false;
        setBusy(false);
        return;
      }
      busyRef.current = true;
      setBusy(true);
      setNotice(null);
      setInterim('');
      recognitionRef.current?.abort();
      recognitionRef.current = null;
      setListening(false);
      micWantedRef.current = false;
      try {
        setHistory((h) => [...h, { role: 'user' as const, content: trimmed }]);
        const response = await sendChatTurn(
          historyRef.current.slice(1).concat({ role: 'user', content: trimmed }),
          focusedRef.current,
        );
        const reply =
          response.reply === ''
            ? 'I could not finish that in one turn — try again more specifically.'
            : response.reply;
        if (response.currentRecipeId !== undefined) {
          setFocusedRecipeId(response.currentRecipeId);
        }
        setHistory((h) => [...h, { role: 'assistant' as const, content: reply }]);
        busyRef.current = false;
        setBusy(false);
        speakReplyRef.current?.(reply);
      } catch (err) {
        busyRef.current = false;
        setBusy(false);
        if (err instanceof ApiError && err.status === 429) {
          setNotice('Give me a couple of seconds, then tap Talk again.');
        } else {
          setNotice('That turn failed — tap Talk to try again.');
        }
      }
    },
    [],
  );

  const startRecognition = useCallback(
    (handsFree: boolean): boolean => {
      try {
        const w = window as unknown as { webkitSpeechRecognition?: RecognitionCtor; SpeechRecognition?: RecognitionCtor };
        const Impl = w.SpeechRecognition ?? w.webkitSpeechRecognition;
        if (!Impl) {
          setNotice('Voice input needs Safari 14.1+ or Chrome.');
          return false;
        }
        micWantedRef.current = true;
        const rec = new Impl(); // ALWAYS a fresh instance
        rec.continuous = false; // one utterance per session: predictable end
        rec.interimResults = true;
        rec.lang = 'en-US';
        let finalText = '';
        rec.onresult = (event) => {
          let chunk = '';
          let sawFinal = false;
          for (let i = event.resultIndex; i < event.results.length; i++) {
            const result = event.results[i];
            if (!result) continue;
            for (let j = 0; j < result.length; j++) {
              const part = result[j];
              if (part) chunk += part.transcript;
            }
            if (result.isFinal) sawFinal = true;
          }
          if (chunk === '') return;
          if (sawFinal) {
            finalText += (finalText === '' ? '' : ' ') + chunk;
            setInterim(finalText);
            // Sentence boundary: final text + quiet → send (the engine's own
            // end just confirms; the timer keeps the pace predictable).
            if (sendTimerRef.current !== null) window.clearTimeout(sendTimerRef.current);
            sendTimerRef.current = window.setTimeout(() => {
              sendTimerRef.current = null;
              rec.stop();
            }, SEND_QUIET_MS);
          } else {
            setInterim(finalText === '' ? chunk : `${finalText} ${chunk}`);
          }
        };
        rec.onerror = (event) => {
          if (event.error === 'no-speech' || event.error === 'aborted') return;
          micWantedRef.current = false;
          rec.abort();
          recognitionRef.current = null;
          setListening(false);
          if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
            setNotice('Microphone access was refused — allow the mic, then tap Talk.');
          } else {
            setNotice(`Mic stopped (${event.error}) — tap Talk again.`);
          }
        };
        rec.onend = () => {
          recognitionRef.current = null;
          setListening(false);
          if (sendTimerRef.current !== null) {
            window.clearTimeout(sendTimerRef.current);
            sendTimerRef.current = null;
          }
          const text = finalText;
          finalText = '';
          if (text !== '') {
            void sendUtterance(text);
          } else if (handsFree && micWantedRef.current) {
            queueRestart(); // hands-free heard nothing — try again shortly
          }
        };
        recognitionRef.current = rec;
        rec.start();
        setListening(true);
        return true;
      } catch (err) {
        recognitionRef.current = null;
        micWantedRef.current = false;
        setListening(false);
        console.log(JSON.stringify({ msg: 'voice recognition start failed', error: String(err) }));
        setNotice('The mic engine refused to start — tap Talk again.');
        return false;
      }
    },
    [sendUtterance],
  );

  // Wire the cross-callback refs to the latest closures (every render).
  useEffect(() => {
    micAfterReplyRef.current = () => {
      if (keepListeningRef.current && !busyRef.current) queueRestart();
    };
    speakReplyRef.current = (text) => speakReply(text);
    startRecognitionRef.current = (handsFree) => startRecognition(handsFree);
  });

  /** The single Talk button: state-aware tap. */
  function onTalkTap(): void {
    // Always clear a potentially stuck speech state first.
    if (speakWatchRef.current !== null) {
      window.clearTimeout(speakWatchRef.current);
      speakWatchRef.current = null;
    }
    window.speechSynthesis.resume();
    window.speechSynthesis.cancel();
    setSpeaking(false);

    if (listening) {
      // Mid-utterance tap = user finished talking early.
      micWantedRef.current = false;
      recognitionRef.current?.stop();
      return;
    }
    if (busy) return; // reply in flight; wait
    if (restartTimerRef.current !== null) {
      window.clearTimeout(restartTimerRef.current);
      restartTimerRef.current = null;
    }
    setNotice(null);
    setInterim('');
    primeSpeechEngine();
    if (!startRecognitionRef.current?.(keepListening)) {
      setNotice('Tap Talk again.');
    }
  }

  useEffect(() => () => {
    window.speechSynthesis.cancel();
    recognitionRef.current?.abort();
  }, []);

  return (
    <div className="voice-screen">
      <div className="voice-log" aria-live="polite">
        {history.map((message, index) => {
          const speakable = message.role === 'assistant' && index > 0;
          return (
            <div key={index} className={`chat-bubble ${message.role === 'user' ? 'chat-user' : 'chat-assistant'}`}>
              <span>{message.content}</span>
              {speakable && (
                <button
                  type="button"
                  className="button subtle voice-replay"
                  aria-label="Read this reply aloud"
                  onClick={() => {
                    readAloudRef.current = true;
                    speakReply(message.content);
                  }}
                >
                  🔊
                </button>
              )}
            </div>
          );
        })}
        <div ref={endRef} />
      </div>
      <div className="voice-dock">
        {notice && (
          <div className="banner banner-error" role="alert">
            {notice}
          </div>
        )}
        {interim !== '' && <div className="banner" role="status">…{interim}</div>}
        <div className="voice-dock-row">
          <button type="button" className="button primary voice-talk" onClick={onTalkTap}>
            {busy ? 'Answering…' : speaking ? 'Speaking… (tap to stop)' : listening ? 'Listening… (tap when done)' : 'Talk'}
          </button>
          <label className="voice-mute" title="Hands-free is convenient but flakier across browser engines; tap-per-turn is the reliable default.">
            <input
              type="checkbox"
              checked={keepListening}
              onChange={(event) => {
                setKeepListening(event.target.checked);
                if (!event.target.checked) {
                  if (restartTimerRef.current !== null) {
                    window.clearTimeout(restartTimerRef.current);
                    restartTimerRef.current = null;
                  }
                }
              }}
            />
            keep listening
          </label>
          <label className="voice-mute">
            <input
              type="checkbox"
              checked={readAloud}
              onChange={(event) => setReadAloud(event.target.checked)}
            />
            replies aloud
          </label>
        </div>
      </div>
    </div>
  );
}
