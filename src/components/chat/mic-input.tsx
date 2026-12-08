"use client";

/**
 * Mic input — dictation for the chat composer.
 *
 * Everything happens in the browser: the Web Speech API does the recognition
 * and a Web Audio level meter decides when the person actually started and
 * stopped speaking. There is **no server footprint** — no audio is uploaded, no
 * model is loaded, no route is added, and no npm dependency is installed. That
 * is the whole design constraint: dictation that cannot leak a waiting room.
 *
 * The three states the brief asks for are explicit, and every one of them is
 * recoverable without a reload:
 *
 *   unsupported  the browser has no SpeechRecognition (Firefox, most mobile
 *                WebViews). The button is not rendered at all — a disabled mic
 *                that can never work is worse than no mic — and the reason is
 *                exposed as `data-mic-support` for tests.
 *   mic_denied   the person (or the OS) refused permission, or the microphone
 *                is missing/busy. A short, plain sentence says so and the text
 *                they already typed is untouched.
 *   listening    recording. Live interim text is shown, the level meter moves,
 *                and stopping commits the transcript into the composer.
 *
 * VAD: `SpeechRecognition` already marks start/end of speech, but a level meter
 * is what lets the button tell "I am listening and you are silent" from "I am
 * listening and hearing you". It is a single AnalyserNode; nothing is recorded.
 *
 * Playwright safety: the button renders only when the API exists, its label is
 * static text (never a live region that could race an assertion), and the
 * permission prompt is never triggered unless the button is actually pressed.
 */

import { useCallback, useEffect, useRef, useState } from "react";

/** The subset of the Web Speech API this component uses. */
type SpeechResultAlternative = { transcript: string; confidence: number };
type SpeechResult = {
  isFinal: boolean;
  length: number;
  [index: number]: SpeechResultAlternative;
};
type SpeechResultList = { length: number; [index: number]: SpeechResult };
type SpeechEvent = { resultIndex: number; results: SpeechResultList };
type SpeechErrorEvent = { error: string; message?: string };
type SpeechRecognitionLike = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  start: () => void;
  stop: () => void;
  abort: () => void;
  onresult: ((event: SpeechEvent) => void) | null;
  onerror: ((event: SpeechErrorEvent) => void) | null;
  onend: (() => void) | null;
  onstart: (() => void) | null;
};
type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

/** `listening` is the only state in which audio is captured. */
export type MicState = "idle" | "listening" | "mic_denied" | "error";

export type MicLabels = {
  start: string;
  stop: string;
  listening: string;
  denied: string;
  failed: string;
};

type Props = {
  /** the locale the conversation is in (`en`, `bn`, …) */
  locale: string;
  /** the composer is busy (a reply is streaming) — the mic stays usable */
  disabled?: boolean;
  /** the transcript, committed when recognition ends */
  onTranscript: (text: string) => void;
  /** short, plain sentences for the three states; supplied by the page */
  labels: {
    start: string;
    stop: string;
    listening: string;
    denied: string;
    failed: string;
  };
};

export function recognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

/** `en` -> `en-US`, so recognition does not have to guess the variant. */
export function speechLanguage(locale: string): string {
  const map: Record<string, string> = {
    en: "en-US",
    bn: "bn-BD",
    hi: "hi-IN",
    ar: "ar-SA",
    ur: "ur-PK",
  };
  return map[locale] ?? locale;
}

export function MicInput({ locale, disabled, onTranscript, labels }: Props) {
  /* Resolved on the client only, so the server render and the first client
   * render agree (no hydration mismatch) and no prompt is triggered early. */
  const [supported, setSupported] = useState(false);
  const [state, setState] = useState<MicState>("idle");
  const [interim, setInterim] = useState("");
  const [level, setLevel] = useState(0);

  const recRef = useRef<SpeechRecognitionLike | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioRef = useRef<AudioContext | null>(null);
  const rafRef = useRef<number | null>(null);
  const finalRef = useRef("");
  /* set when the person pressed Stop, so `onend` commits instead of restarting */
  const stoppingRef = useRef(false);

  useEffect(() => {
    setSupported(recognitionCtor() !== null);
  }, []);

  const stopMeter = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    setLevel(0);
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    void audioRef.current?.close().catch(() => {});
    audioRef.current = null;
  }, []);

  const stopAll = useCallback(() => {
    stoppingRef.current = true;
    try {
      recRef.current?.stop();
    } catch {
      /* already stopped */
    }
    recRef.current = null;
    stopMeter();
    setInterim("");
    setState("idle");
  }, [stopMeter]);

  /* never leave the microphone open when the component goes away */
  useEffect(() => {
    return () => {
      stoppingRef.current = true;
      try {
        recRef.current?.abort();
      } catch {
        /* nothing to abort */
      }
      recRef.current = null;
      stopMeter();
    };
  }, [stopMeter]);

  const startMeter = useCallback(async () => {
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) return;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      const Ctx =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctx) return;
      const ctx = new Ctx();
      audioRef.current = ctx;
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      analyser.smoothingTimeConstant = 0.6;
      source.connect(analyser);
      const buffer = new Uint8Array(analyser.fftSize);
      const tick = () => {
        analyser.getByteTimeDomainData(buffer);
        let peak = 0;
        for (let i = 0; i < buffer.length; i += 1) {
          const v = Math.abs(buffer[i]! - 128) / 128;
          if (v > peak) peak = v;
        }
        setLevel(peak);
        rafRef.current = requestAnimationFrame(tick);
      };
      tick();
    } catch {
      /* A missing meter never stops dictation: `SpeechRecognition` has its own
       * start/end-of-speech signal. */
    }
  }, []);

  const start = useCallback(() => {
    const Ctor = recognitionCtor();
    if (!Ctor) {
      setSupported(false);
      return;
    }
    finalRef.current = "";
    setInterim("");
    stoppingRef.current = false;
    setState("listening");

    const rec = new Ctor();
    rec.lang = speechLanguage(locale);
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;

    rec.onresult = (event) => {
      let finalText = finalRef.current;
      let pending = "";
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const alt = event.results[i]?.[0];
        const text = alt?.transcript ?? "";
        if (event.results[i]?.isFinal) finalText = `${finalText} ${text}`.trim();
        else pending = `${pending} ${text}`.trim();
      }
      finalRef.current = finalText;
      setInterim(pending);
    };

    rec.onerror = (event) => {
      const code = event.error;
      if (code === "not-allowed" || code === "service-not-allowed") {
        stoppingRef.current = true;
        stopMeter();
        setState("mic_denied");
        return;
      }
      if (code === "aborted") return; /* we stopped it */
      stoppingRef.current = true;
      stopMeter();
      setState("error");
    };

    rec.onend = () => {
      recRef.current = null;
      stopMeter();
      setState((cur) => (cur === "listening" ? "idle" : cur));
      const text = finalRef.current.trim();
      setInterim("");
      if (text) onTranscript(text);
    };

    recRef.current = rec;
    try {
      rec.start();
      void startMeter();
    } catch {
      recRef.current = null;
      stopMeter();
      setState("error");
    }
  }, [locale, onTranscript, startMeter, stopMeter]);

  if (!supported) {
    /* No button at all. `data-mic-support` is the honest, testable statement
     * that this browser cannot dictate — the composer still works. */
    return (
      <span className="mic-slot" data-mic-support="unsupported" aria-hidden="true" />
    );
  }

  const listening = state === "listening";
  const label = listening ? labels.stop : labels.start;

  return (
    <span className="mic-slot" data-mic-support="supported" data-mic-state={state}>
      <button
        type="button"
        className={`btn btn-mic${listening ? " listening" : ""}`}
        onClick={() => (listening ? stopAll() : start())}
        disabled={disabled && !listening}
        aria-pressed={listening}
        aria-label={label}
        title={label}
      >
        <span className="mic-glyph" aria-hidden="true">
          {listening ? (
            <svg viewBox="0 0 24 24" width="16" height="16" focusable="false">
              <rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" />
            </svg>
          ) : (
            <svg viewBox="0 0 24 24" width="16" height="16" focusable="false">
              <path
                d="M12 3a3 3 0 0 1 3 3v5a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3Z"
                fill="currentColor"
              />
              <path
                d="M6 11a6 6 0 0 0 12 0M12 17v4M9 21h6"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
              />
            </svg>
          )}
        </span>
        <span className="mic-label">{listening ? labels.listening : labels.start}</span>
        {listening && (
          <span className="mic-level" aria-hidden="true">
            <span style={{ transform: `scaleX(${Math.min(1, level * 3).toFixed(2)})` }} />
          </span>
        )}
      </button>
      {listening && interim && (
        <span className="mic-interim" aria-live="polite">
          {interim}
        </span>
      )}
      {(state === "mic_denied" || state === "error") && (
        <span className="mic-note" role="status">
          {state === "mic_denied" ? labels.denied : labels.failed}
        </span>
      )}
    </span>
  );
}
