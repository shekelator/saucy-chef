/**
 * Voice lite screen (voice step 5, "lite" track): push-to-talk voice over the
 * EXISTING text-chat backend. Browser Speech Recognition (Safari 14.1+/Chrome
 * webkitSpeechRecognition) transcribes to text, each finalized utterance is
 * sent to POST /chat (same stateless turn contract + currentRecipeId
 * hand-off as the chat screen), and the assistant reply is spoken via the
 * browser SpeechSynthesis API. No new backend, no streaming infra.
 *
 * Reliability notes (learned from a live Safari session — v2):
 * - Tap-per-turn is the DEFAULT: every tap is a fresh user gesture, which is
 *   what unlocks both the mic and the speech engine on Safari/iOS.
 * - TTS is "primed" inside the tap gesture (a silent utterance), because
 *   speak() from an async callback is silently dropped by some engines;
 *   every assistant bubble also has a 🔊 button as a guaranteed-gesture
 *   fallback, and auto-speak that doesn't start within ~600 ms is flagged.
 * - Recognition sessions are recreated fresh for every turn and every echo
 *   restart; restart failures surface ("mic stopped — tap to talk again")
 *   instead of being swallowed behind a lying "listening" banner.
 * - Hands-free mode ("keep listening" toggle, opt-in) loops turn→listen but
 *   has exactly the engine quirks described above.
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
  content: 'Voice mode: tap Talk, speak one request, and I answer out loud. Tap Talk again for each request.',
};

const SPEAK_START_TIMEOUT_MS = 600;

export default function VoiceScreen() {
  const [history, setHistory] = useState<ChatMessage[]>([OPENER]);
  const [focusedRecipeId, setFocusedRecipeId] = useState<string | undefined>(undefined);
  const [listening, setListening] = useState(false); // mic genuinely open
  const [busy, setBusy] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [readAloud, setReadAloud] = useState(true);
  const [keepListening, setKeepListening] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [interim, setInterim] = useState('');

  // ---- refs: recognition machinery + fresh-state mirrors ------------------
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
  const micWantedRef = useRef(false); // user wants the mic (per turn / hands-free)
  const speakFlagRef = useRef(false); // did the TTS engine confirm it started?
  const speakTimerRef = useRef<number | null>(null);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [history, interim, busy, listening]);

  // Speak within a user gesture when possible (called from click handlers).
  function primeSpeechEngine(): void {
    // A silent utterance primes Safari/iOS so later programmatic speak()
    // calls (post-async) are honored on desktop Safari engines.
    try {
      const priming = new SpeechSynthesisUtterance(' ');
      priming.volume = 0;
      window.speechSynthesis.cancel();
      window.speechSynthesis.speak(priming);
    } catch {
      /* engine unavailable — the 🔊 fallback still works */
    }
  }

  /** Speak a reply; flags when the engine never starts (🔊 fallback offered). */
  function speakReply(text: string): void {
    if (!readAloudRef.current || text === '') return;
    speakFlagRef.current = false;
    setSpeaking(true);
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = 'en-US';
    utter.rate = 1.0;
    utter.onstart = () => {
      speakFlagRef.current = true;
      setSpeaking(true);
    };
    utter.onend = () => {
      setSpeaking(false);
      micAfterReply();
    };
    utter.onerror = () => setSpeaking(false);
    window.speechSynthesis.speak(utter);
    if (speakTimerRef.current !== null) window.clearTimeout(speakTimerRef.current);
    speakTimerRef.current = window.setTimeout(() => {
      if (!speakFlagRef.current) {
        setSpeaking(false);
        setNotice('Reply sound needs a tap: use 🔊 next to the last message (or tap Talk next time).');
        micAfterReply();
      }
    }, SPEAK_START_TIMEOUT_MS);
  }

  /** Resume the mic after a reply, honoring the mode + genuine state. */
  function micAfterReply(): void {
    if (keepListeningRef.current && !busyRef.current) {
      startRecognition(true);
    }
  }

  const sendUtterance = useCallback(async (text: string) => {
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
      const reply = response.reply === ''
        ? 'I could not finish that in one turn — try again more specifically.'
        : response.reply;
      if (response.currentRecipeId !== undefined) {
        setFocusedRecipeId(response.currentRecipeId);
      }
      setHistory((h) => [...h, { role: 'assistant' as const, content: reply }]);
      busyRef.current = false;
      setBusy(false);
      speakReply(reply);
    } catch (err) {
      busyRef.current = false;
      setBusy(false);
      if (err instanceof ApiError && err.status === 429) {
        setNotice('Give me a couple of seconds, then tap Talk again.');
      } else {
        setNotice('That turn failed — tap Talk to try again.');
      }
    }
  }, []);

  /** Fresh recognition session (never re-starts a used instance). */
  const startRecognition = useCallback(
    (handsFree: boolean) => {
      try {
        const Ctor = (window as unknown as { webkitSpeechRecognition?: RecognitionCtor }).webkitSpeechRecognition;
        const Ctor2 = (window as unknown as { SpeechRecognition?: RecognitionCtor }).SpeechRecognition;
        const Impl = Ctor ?? Ctor2;
        if (!Impl) {
          setNotice('Voice input needs Safari 14.1+ or Chrome.');
          return false;
        }
        micWantedRef.current = true;
        const rec = new Impl();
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
            rec.stop(); // sentence complete → proceed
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
          const text = finalText;
          finalText = '';
          if (text !== '') {
            void sendUtterance(text);
          } else if (micWantedRef.current && handsFree) {
            // hands-free loop heard nothing — restart after a beat
            window.setTimeout(() => {
              if (keepListeningRef.current && !busyRef.current) startRecognition(true);
            }, 900);
          }
        };
        recognitionRef.current = rec;
        rec.start();
        setListening(true);
        return true;
      } catch {
        recognitionRef.current = null;
        micWantedRef.current = false;
        setListening(false);
        setNotice('The mic engine refused to start — tap Talk again.');
        return false;
      }
    },
    [sendUtterance],
  );

  /** Tap handler: one turn — gesture unlocks mic + speech engine. */
  function talkOnce() {
    setNotice(null);
    primeSpeechEngine();
    setInterim('');
    startRecognition(false);
  }

  function stopEverything() {
    micWantedRef.current = false;
    recognitionRef.current?.abort();
    recognitionRef.current = null;
    setListening(false);
    setInterim('');
    if (speakTimerRef.current !== null) {
      window.clearTimeout(speakTimerRef.current);
      speakTimerRef.current = null;
    }
    window.speechSynthesis.cancel();
    setSpeaking(false);
  }

  useEffect(() => () => {
    window.speechSynthesis.cancel();
    recognitionRef.current?.abort();
  }, []);

  return (
    <div className="voice-screen">
      <div className="voice-head">
        <h2>Voice</h2>
        <label className="voice-mute" title="Hands-free is convenient but browser engines are flakier at auto-restarting the mic.">
          <input
            type="checkbox"
            checked={keepListening}
            onChange={(event) => {
              setKeepListening(event.target.checked);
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
          read replies aloud
        </label>
      </div>
      <button
        type="button"
        className="button primary voice-talk"
        onClick={() => {
          if (listening || busy || speaking) {
            stopEverything();
          } else if (keepListening && !listening) {
            primeSpeechEngine();
            if (!startRecognition(true)) {
              setNotice('Tap Talk to begin.');
            }
          } else {
            talkOnce();
          }
        }}
      >
        {busy ? 'Answering…' : speaking ? 'Speaking… (tap to stop)' : listening ? 'Listening… (tap when done)' : 'Talk'}
      </button>
      {notice && (
        <div className="banner banner-error" role="alert">
          {notice}
        </div>
      )}
      {interim !== '' && <div className="banner" role="status">…{interim}</div>}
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
    </div>
  );
}
