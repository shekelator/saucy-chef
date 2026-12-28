/**
 * Voice lite screen (voice step 5, "lite" track): push-to-talk voice over the
 * EXISTING text-chat backend. Browser Speech Recognition (Safari 14.1+/Chrome
 * webkitSpeechRecognition) transcribes to text, each finalized utterance is
 * sent to POST /chat (same stateless turn contract + currentRecipeId
 * hand-off as the chat screen), and the assistant reply is spoken via the
 * browser SpeechSynthesis API. No new backend, no streaming infra.
 *
 * Deliberate limits of the lite track (the full-voice track addresses these):
 * no live barge-in (the mic pauses while the reply plays to avoid feedback,
 * and tap Done to preempt), one utterance per turn, browser-side ASR quality.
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
  content:
    'Voice mode: tap Talk and just speak. I answer out loud and keep listening. Tap Done to stop.',
};

const SEND_AFTER_QUIET_MS = 1100;

export default function VoiceScreen() {
  const [history, setHistory] = useState<ChatMessage[]>([OPENER]);
  const [focusedRecipeId, setFocusedRecipeId] = useState<string | undefined>(undefined);
  const [listening, setListening] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [readAloud, setReadAloud] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingUtterance, setPendingUtterance] = useState('');

  // ---- refs mirror the reactive state for recognition callbacks ----------
  const historyRef = useRef<ChatMessage[]>(history);
  const focusedRef = useRef<string | undefined>(focusedRecipeId);
  const readAloudRef = useRef(readAloud);
  const listeningRef = useRef(false);
  const busyRef = useRef(false);

  useEffect(() => { historyRef.current = history; }, [history]);
  useEffect(() => { focusedRef.current = focusedRecipeId; }, [focusedRecipeId]);
  useEffect(() => { readAloudRef.current = readAloud; }, [readAloud]);

  // recognition + debounce machinery (cycling too fast for state)
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const finalTextRef = useRef('');
  const sendTimerRef = useRef<number | null>(null);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [history, pendingUtterance, busy, listening]);

  /** Restart recognition if the voice loop is alive and we are not busy. */
  const maybeListenRef = useRef<() => void>(() => { /* replaced below */ });

  const speak = useCallback((text: string) => {
    if (!readAloudRef.current || text === '') {
      // Reading replies is off (or empty): resume listening right away.
      maybeListenRef.current();
      return;
    }
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = 'en-US';
    utter.rate = 1.0;
    utter.onstart = () => setSpeaking(true);
    utter.onend = () => {
      setSpeaking(false);
      maybeListenRef.current(); // mic was paused while speaking
    };
    utter.onerror = () => {
      setSpeaking(false);
      maybeListenRef.current();
    };
    window.speechSynthesis.speak(utter);
  }, []);

  const sendUtterance = useCallback(async (text: string) => {
    const trimmed = text.trim();
    if (trimmed === '' || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setNotice(null);
    setPendingUtterance('');
    recognitionRef.current?.stop(); // pause the mic while we answer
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
      speak(reply);
    } catch (err) {
      busyRef.current = false;
      setBusy(false);
      setNotice(
        err instanceof ApiError && err.status === 429
          ? 'Give me a couple of seconds, then talk again.'
          : 'That turn failed — check the notice, then talk again.',
      );
      maybeListenRef.current();
      return;
    }
    busyRef.current = false;
    setBusy(false);
  }, [speak]);

  const startRecognition = useCallback(() => {
    const Ctor = (window as unknown as { webkitSpeechRecognition?: RecognitionCtor }).webkitSpeechRecognition;
    if (!Ctor) throw new Error('unsupported');
    const rec = new Ctor();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = 'en-US';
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
        finalTextRef.current += (finalTextRef.current === '' ? '' : ' ') + chunk;
      }
      const shown = (sawFinal ? finalTextRef.current : finalTextRef.current === '' ? chunk : `${finalTextRef.current} ${chunk}`);
      setPendingUtterance(shown);
      // The quiet timer is the sentence boundary: send after no new words.
      if (sendTimerRef.current !== null) window.clearTimeout(sendTimerRef.current);
      sendTimerRef.current = window.setTimeout(() => {
        sendTimerRef.current = null;
        const text = finalTextRef.current;
        finalTextRef.current = '';
        void sendUtterance(text);
      }, SEND_AFTER_QUIET_MS);
    };
    rec.onerror = (event) => {
      if (event.error === 'no-speech' || event.error === 'aborted') return;
      if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
        setNotice('Microphone access was refused — allow the mic and tap Talk again.');
        listeningRef.current = false;
        setListening(false);
      }
    };
    rec.onend = () => {
      // Safari/Chrome end recognition sessions periodically; the loop is
      // expected to keep running until the user taps Done.
      recognitionRef.current = null;
      if (listeningRef.current) {
        window.setTimeout(() => maybeListenRef.current(), 900);
      }
    };
    recognitionRef.current = rec;
    rec.start();
    setListening(true);
    listeningRef.current = true;
  }, [sendUtterance]);

  // Keep the ref the callbacks consult pointing at the latest closures.
  useEffect(() => {
    maybeListenRef.current = () => {
      if (listeningRef.current && !busyRef.current && !window.speechSynthesis.speaking) {
        try {
          if (recognitionRef.current === null) startRecognition();
        } catch {
          /* failed to restart this round; onend will retry */
        }
      }
    };
  }, [startRecognition]);

  function startVoiceLoop() {
    setNotice(null);
    finalTextRef.current = '';
    setPendingUtterance('');
    listeningRef.current = true;
    // Unlock speech synthesis inside the direct user gesture (iOS needs it).
    window.speechSynthesis.cancel();
    window.speechSynthesis.resume();
    try {
      startRecognition();
    } catch {
      listeningRef.current = false;
      setListening(false);
      setNotice('Voice input is not available in this browser. Voice mode needs Safari 14.1+ or Chrome.');
    }
  }

  function stopVoiceLoop() {
    listeningRef.current = false;
    setListening(false);
    recognitionRef.current?.abort();
    recognitionRef.current = null;
    window.speechSynthesis.cancel();
    setSpeaking(false);
    if (sendTimerRef.current !== null) {
      window.clearTimeout(sendTimerRef.current);
      sendTimerRef.current = null;
    }
    finalTextRef.current = '';
    setPendingUtterance('');
  }

  useEffect(() => () => window.speechSynthesis.cancel(), []);

  return (
    <div className="voice-screen">
      <div className="voice-head">
        <h2>Voice</h2>
        <label className="voice-mute">
          <input
            type="checkbox"
            checked={readAloud}
            onChange={(event) => setReadAloud(event.target.checked)}
          />
          read replies aloud
        </label>
        {listening ? (
          <button type="button" className="button" onClick={stopVoiceLoop}>
            Done (stop mic)
          </button>
        ) : (
          <button type="button" className="button primary" onClick={startVoiceLoop}>
            {busy ? 'Answering…' : speaking ? 'Speaking…' : 'Talk'}
          </button>
        )}
      </div>
      {notice && (
        <div className="banner banner-error" role="alert">
          {notice}
        </div>
      )}
      {busy && <div className="banner" role="status">Thinking…</div>}
      {speaking && <div className="banner" role="status">Replaying… (tap Done to cut it off)</div>}
      {listening && !busy && !speaking && <div className="banner banner-ok" role="status">Listening — speak any time.</div>}
      {pendingUtterance !== '' && <div className="banner" role="status">…{pendingUtterance}</div>}
      <div className="voice-log" aria-live="polite">
        {history.map((message, index) => (
          <div
            key={index}
            className={`chat-bubble ${message.role === 'user' ? 'chat-user' : 'chat-assistant'}`}
          >
            {message.content}
          </div>
        ))}
        <div ref={endRef} />
      </div>
    </div>
  );
}
