/**
 * Reply audio playback: the proxy pushes base64 PCM 24 kHz mono 16-bit
 * chunks; RN audio APIs of SDK 52 (expo-av/expo-audio) play files, not raw
 * PCM buffers — so each queued chunk is written as a small WAV file
 * (header + PCM) and played back through an expo-av Sound queue, one sound
 * after the previous finishes. This mirrors the web VoiceScreen's scheduled
 * AudioBufferSourceNode queue; chunk seams are audible in principle (unlike
 * the scheduled buffers) — acceptable for this skeleton, noted as a TODO in
 * app/README.md.
 *
 * Barge-in: `interrupt()` cancels everything pending immediately (same
 * semantic as the web client dropping its playback queue on notice
 * 'interrupted') while staying usable for the NEXT reply; `stop()` is the
 * final teardown and refuses further chunks.
 */

import * as FileSystem from 'expo-file-system';
import { Audio, type AVPlaybackStatus } from 'expo-av';

const { Sound } = Audio;

const BYTES_PER_SAMPLE = 2; // PCM mono 16-bit

/** expo-av's Sound class (re-exported only through the Audio namespace). */
type SoundInstance = InstanceType<typeof Audio.Sound>;
const SAMPLE_RATE = 24000;

export class ReplyPlayback {
  private readonly sounds: SoundInstance[] = [];
  private playing = false;
  private stopped = false;
  private counter = 0;
  /** Pending chunks waiting for their turn (while one is playing). */
  private queue: string[] = [];
  /**
   * Cancellation epoch: bump on interrupt()/stop() — any in-flight chunk
   * checks its token after every await and abandons itself if it changed,
   * so a halted queue never wedges on a status event that never comes.
   */
  private token = 0;

  /** Queue one base64 PCM24 chunk for playback. Writes + plays async. */
  enqueue(audioBase64: string): void {
    if (this.stopped) return;
    if (this.playing) {
      this.queue.push(audioBase64);
      return;
    }
    void this.playChunk(audioBase64);
  }

  private async playChunk(audioBase64: string): Promise<void> {
    if (this.stopped) return;
    const mine = this.token;
    this.playing = true;
    const uri = `${FileSystem.cacheDirectory}voice-reply-${this.counter}.wav`;
    this.counter += 1;
    try {
      await FileSystem.writeAsStringAsync(uri, toWavBase64(audioBase64), {
        encoding: FileSystem.EncodingType.Base64,
      });
      if (mine !== this.token) return;
      const { sound } = await Sound.createAsync({ uri });
      if (mine !== this.token) {
        void this.halt(sound);
        return;
      }
      this.sounds.push(sound);
      await sound.playAsync();
      if (mine !== this.token) {
        void this.halt(sound);
        return;
      }
      const durationMs = (audioBase64.length * 3 / 4 / BYTES_PER_SAMPLE / SAMPLE_RATE) * 1000;
      await Promise.race([
        new Promise<void>((resolve) => {
          sound.setOnPlaybackStatusUpdate((status: AVPlaybackStatus) => {
            if (!status.isLoaded) return;
            if (status.didJustFinish) resolve();
          });
        }),
        // Never wedge the queue on a lost status event (cancellation or a
        // platform hiccup): skip ahead after the chunk's own length + grace.
        new Promise<void>((resolve) => setTimeout(resolve, durationMs + 5000)),
      ]);
      if (mine !== this.token) {
        void this.halt(sound);
        return;
      }
      await sound.unloadAsync();
    } catch (err) {
      throw err instanceof Error ? err : new Error(String(err));
    } finally {
      void this.deleteScratch(uri);
      if (mine === this.token) {
        this.playing = false;
        if (!this.stopped) {
          const next = this.queue.shift();
          if (next !== undefined) void this.playChunk(next);
        }
      }
    }
  }

  private async halt(sound: SoundInstance): Promise<void> {
    try {
      await sound.stopAsync().then(() => sound.unloadAsync());
    } catch {
      // already gone
    }
  }

  /** Immediately halt everything queued/playing (barge-in); stays usable. */
  interrupt(): void {
    this.token += 1;
    this.queue = [];
    this.playing = false;
    for (const sound of this.sounds) {
      void this.halt(sound);
    }
    this.sounds.length = 0;
  }

  /** Final teardown: halt playback and refuse all future chunks. */
  stop(): void {
    this.stopped = true;
    this.interrupt();
  }

  private async deleteScratch(uri: string): Promise<void> {
    try {
      await FileSystem.deleteAsync(uri, { idempotent: true });
    } catch {
      // scratch cleanup is best-effort
    }
  }
}

/** Wrap a base64 PCM24 chunk in a canonical 44-byte PCM WAV header. */
function toWavBase64(pcmBase64: string): string {
  const pcm = decodeBase64(pcmBase64);
  const bytes = new Uint8Array(44 + pcm.length);
  const dataLen = pcm.length;
  const view = new DataView(bytes.buffer);
  const put = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) bytes[offset + i] = text.charCodeAt(i);
  };
  put(0, 'RIFF');
  view.setUint32(4, 36 + dataLen, true);
  put(8, 'WAVE');
  put(12, 'fmt ');
  view.setUint32(16, 16, true); // fmt chunk length
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, SAMPLE_RATE, true);
  view.setUint32(28, SAMPLE_RATE * BYTES_PER_SAMPLE, true); // byte rate
  view.setUint16(32, BYTES_PER_SAMPLE, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  put(36, 'data');
  view.setUint32(40, dataLen, true);
  bytes.set(pcm, 44);
  return encodeBase64(bytes);
}

function decodeBase64(text: string): Uint8Array {
  // React Native has no atob; Buffer does not exist. Chunked char decoding.
  const bytes = new Uint8Array(text.length); // upper bound; trimmed below
  let len = 0;
  const table = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let bits = 0;
  let acc = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? '';
    if (ch === '=' || ch === '\n' || ch === '\r') break;
    const value = table.indexOf(ch);
    if (value < 0) continue;
    acc = (acc << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[len] = (acc >> bits) & 0xff;
      len += 1;
    }
  }
  return bytes.subarray(0, len);
}

/** Base64 table lookup without indexed-access undefined noise. */
function b64Char(value: number): string {
  // 0-25 'A'-'Z', 26-51 'a'-'z', 52-61 '0'-'9', 62 '+', 63 '/'
  return String.fromCharCode(value < 26 ? 65 + value : value < 52 ? 71 + value : value < 62 ? value - 4 : value === 62 ? 43 : 47);
}

function encodeBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] ?? 0;
    const b1 = bytes[i + 1];
    const b2 = bytes[i + 2];
    out += b64Char(b0 >> 2);
    out += b64Char(((b0 & 0x03) << 4) | ((b1 ?? 0) >> 4));
    out += b1 === undefined ? '=' : b64Char(((b1 & 0x0f) << 2) | ((b2 ?? 0) >> 6));
    out += b2 === undefined ? '=' : b64Char((b2 ?? 0) & 0x3f);
  }
  return out;
}
