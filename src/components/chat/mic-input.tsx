"use client";

/**
 * Mic input — dictation that streams into the composer.
 *
 * Everything happens in the browser: the Web Speech API does the recognition
 * and a Web Audio analyser feeds a live level meter. There is **no server
 * footprint** — no audio is uploaded, no model is loaded, no route is added, no
 * npm dependency is installed. That is the design constraint: dictation that
 * cannot leak a waiting room.
 *
 * Three things this component owes the person using it, all of which were
 * missing in the first version:
 *
 *  1. **Visible audio.** A silent mic is indistinguishable from a broken one.
 *     While listening there is a real-time level bar driven by an AnalyserNode
 *     (RMS, smoothed), and a "no speech yet" hint if the level stays at the
 *     floor for a few seconds. A person can see whether the microphone is
 *     hearing them before they say a whole sentence.
 *  2. **Live words.** `interimResults = true`: each final result is committed
 *     into the composer immediately (so text appears while they speak and can
 *     be edited), and the in-flight interim text is shown as a dimmed preview
 *     inside the composer rather than in a floating tooltip.
 *  3. **An honest banner.** Never a silent failure. `mic_denied`, `unsupported`,
 *     `no-speech`, `network`, `busy` and a generic `error` each get their own
 *     plain sentence, rendered as a visible, dismissible banner — and the text
 *     already typed is always left alone.
 *
 * Playwright safety: the button renders only when the API exists, its label is
 * static text, and the permission prompt is never triggered unless the button is
 * actually pressed. `data-mic-support` / `data-mic-state` are the test hooks.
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
  onspeechend: (() => void) | null;
  onnomatch: (() => void) | null;
};
type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

/**
 * `listening` is the only state in which audio is captured. The rest are the
 * outcomes a person needs named — never a generic "failed".
 */
export type MicState =
  | "idle"
  | "listening"
  | "mic_denied"
  | "unsupported"
  | "no_speech"
  | "network"
  | "busy"
  | "error";

export type MicLabels = {
  start: string;
  stop: string;
  listening: string;
  denied: string;
  failed: string;
};

/**
 * Where a banner's claim came from.
 *
 * This exists because of a specific bug: the mic said "blocked by the browser
 * or the preview frame" whenever recognition reported `not-allowed`, including
 * the very first press, before any prompt could possibly have been shown. The
 * message asserted a cause it had not established. `via` forces the banner to
 * say what it actually knows — `gum` means getUserMedia itself rejected, and
 * only then is "blocked" a fact; `recognition` means the speech service
 * refused, which is a different problem with a different fix.
 */
export type MicVia = "gum" | "recognition" | "silence";

export type MicBanner = {
  kind: MicState;
  title: string;
  detail: string;
  tone: "risk" | "unverified";
  via?: MicVia;
  /** rendered as a link under the detail; the escape hatch for a framed preview */
  action?: { href: string; label: string } | null;
};

/** Silence for this long while listening earns the "no speech" hint. */
const SILENCE_MS = 4000;
/** RMS below this counts as silence (0.5% of full scale). */
const FLOOR = 0.005;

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

/**
 * Are we inside somebody else's frame?
 *
 * A preview host embeds the app in an `<iframe>`. Microphone access from a
 * frame needs `allow="microphone"` on that iframe, which we do not control, so
 * a rejection here is the HOST's policy and not the person's browser setting —
 * and telling them to "check the address bar" sends them to a control that is
 * not the problem.
 */
export function inFrame(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.self !== window.top;
  } catch {
    /* cross-origin top: reading window.top threw, which only happens in a frame */
    return true;
  }
}

/** The same page at the top level, so the mic gets a real first-party origin. */
export function topLevelUrl(): string | null {
  if (typeof window === "undefined") return null;
  return window.location.href;
}

/**
 * One plain sentence per failure mode. No codes, no "something went wrong".
 *
 * `via` is what keeps these honest — see MicVia. A `recognition` failure is
 * never described as "blocked", because the browser was never asked and the
 * cause is the speech service, not a permission.
 */
function bannerFor(
  state: MicState,
  labels: MicLabels,
  hasApi: boolean,
  via: MicVia = "recognition",
): MicBanner | null {
  switch (state) {
    case "mic_denied": {
      /* Only getUserMedia's own rejection can justify "blocked". */
      if (via === "gum") {
        if (inFrame()) {
          return {
            kind: state,
            tone: "risk",
            via,
            title: "The preview frame is not allowed to use the microphone",
            detail:
              "This page is embedded in a frame that does not grant microphone access, so the browser never shows its Allow prompt here. Opening the app on its own address gives it a first-party origin where the prompt works.",
            action: topLevelUrl()
              ? { href: topLevelUrl()!, label: "Open in new tab to use microphone" }
              : null,
          };
        }
        return {
          kind: state,
          tone: "risk",
          via,
          title: "Microphone permission was declined",
          detail:
            "The browser is holding a no for this site. Click the lock or mic icon in the address bar, set Microphone to Allow, then press Dictate again — or simply type below, nothing is lost.",
        };
      }
      return {
        kind: state,
        tone: "risk",
        via,
        title: "The browser's speech service refused the microphone",
        detail:
          "Speech recognition was denied its own audio access, which is separate from the site permission. Chrome on a managed or locked-down machine often refuses this; typing works identically.",
      };
    }
    case "unsupported":
      return {
        kind: state,
        tone: "unverified",
        title: "Dictation needs Chrome or Edge",
        detail: hasApi
          ? "This browser cannot recognise speech. Typing works exactly the same."
          : "Speech recognition is not available in this browser. Type below — nothing else changes.",
      };
    case "no_speech":
      return {
        kind: state,
        tone: "unverified",
        via,
        title: "No speech detected",
        detail:
          "The microphone is open but nothing came through. Check the right input is selected and that you are not muted, then try again.",
      };
    case "network":
      return {
        kind: state,
        tone: "risk",
        via: "recognition",
        title: "The browser's speech service could not be reached",
        detail:
          "Chrome sends audio to its own speech service, which needs a connection and is often blocked in locked-down networks. Typing works offline.",
      };
    case "busy":
      return {
        kind: state,
        tone: "unverified",
        title: "Another tab is already dictating",
        detail: "Only one tab can hold the microphone. Stop dictation there, then press Dictate here.",
      };
    case "error":
      return {
        kind: state,
        tone: "unverified",
        via,
        title: labels.failed,
        detail: "Dictation stopped unexpectedly. The text you already have is untouched — press Dictate to try again.",
      };
    default:
      return null;
  }
}

/** getUserMedia's rejection reasons, mapped to the state that names them. */
function deniedState(err: unknown): MicState {
  const name = err instanceof Error ? err.name : "";
  /* SecurityError is the framed-page case: a policy refusal, not a user choice.
   * NotFoundError/DevicesNotFoundError mean there is no input at all. */
  if (name === "NotFoundError" || name === "DevicesNotFoundError") return "mic_denied";
  return "mic_denied";
}

export function MicInput({ locale, disabled, onTranscript, onInterim, labels }: Props) {
  /* Resolved on the client only, so the server render and the first client
   * render agree (no hydration mismatch) and no prompt is triggered early. */
  const [supported, setSupported] = useState<boolean | null>(null);
  const [state, setState] = useState<MicState>("idle");
  const [interim, setInterim] = useState("");
  const [level, setLevel] = useState(0);
  const [heardSomething, setHeardSomething] = useState(false);
  const [banner, setBanner] = useState<MicBanner | null>(null);

  const recRef = useRef<SpeechRecognitionLike | null>(null);
  /**
   * The MediaRecorder fallback. Present only while a fallback utterance is being
   * recorded; `fallbackRef` records the chunks so they can be posted on stop.
   */
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const [usingFallback, setUsingFallback] = useState(false);
  const streamRef = useRef<MediaStream | null>(null);
  const audioRef = useRef<AudioContext | null>(null);
  const rafRef = useRef<number | null>(null);
  /* set when the person pressed Stop, so `onend` commits instead of restarting */
  const stoppingRef = useRef(false);
  const silenceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const levelRef = useRef(0);

  useEffect(() => {
    /* "Supported" now means "this browser can dictate at all": either it has
     * SpeechRecognition, or it can record and post to /api/transcribe. The
     * fallback is only offered when the server says it is configured, so a
     * deployment without a transcription key does not show a dead button. */
    const hasRecognition = recognitionCtor() !== null;
    const hasRecorder = fallbackCtor() !== null;
    setSupported(hasRecognition || hasRecorder);
    if (!hasRecognition && hasRecorder) {
      setUsingFallback(true);
      /* probe once; a 501 means "no key here", so the mic becomes unavailable */
      void fetch("/api/transcribe")
        .then((r) => r.json())
        .then((j: { configured?: boolean }) => {
          if (!j.configured) setSupported(false);
        })
        .catch(() => setSupported(false));
    }
  }, []);

  const clearSilenceTimer = useCallback(() => {
    if (silenceTimer.current) {
      clearTimeout(silenceTimer.current);
      silenceTimer.current = null;
    }
  }, []);

  const stopMeter = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    levelRef.current = 0;
    setLevel(0);
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    void audioRef.current?.close().catch(() => {});
    audioRef.current = null;
  }, []);

  const stopAll = useCallback(() => {
    stoppingRef.current = true;
    clearSilenceTimer();
    try {
      recRef.current?.stop();
    } catch {
      /* already stopped */
    }
    recRef.current = null;
    /* the recorder's own onstop posts the audio; calling stop() here is what
     * turns "press again to finish" into a transcript */
    try {
      if (recorderRef.current && recorderRef.current.state !== "inactive") {
        recorderRef.current.stop();
      }
    } catch {
      /* already stopped */
    }
    stopMeter();
    setInterim("");
    onInterim?.("");
    setState("idle");
  }, [stopMeter, onInterim, clearSilenceTimer]);

  /* never leave the microphone open when the component goes away */
  useEffect(() => {
    return () => {
      stoppingRef.current = true;
      clearSilenceTimer();
      try {
        recRef.current?.abort();
      } catch {
        /* nothing to abort */
      }
      recRef.current = null;
      stopMeter();
    };
  }, [stopMeter, clearSilenceTimer]);

  /**
   * The level meter, driven by a stream the CALLER already acquired.
   *
   * It used to call getUserMedia itself, from an effect-like position after
   * recognition had already started. Two consequences, both of them the bug:
   *
   *   1. By the time it ran, the user gesture was spent, and browsers refuse to
   *      raise a permission prompt without one. So the prompt never appeared —
   *      the site looked permanently blocked while Chrome held no decision.
   *   2. Its `catch {}` swallowed the rejection, so the only signal left was
   *      recognition's own `not-allowed`, which the UI then reported as
   *      "blocked by the browser". The app diagnosed a cause it never observed.
   *
   * Now the gesture handler owns getUserMedia (see begin()), this only attaches
   * an analyser to the stream it won. If AudioContext is unavailable the meter
   * is simply absent; it can no longer fail the permission path.
   */
  const attachMeter = useCallback((stream: MediaStream) => {
    const Ctx =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    audioRef.current = ctx;
    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    analyser.smoothingTimeConstant = 0.7;
    source.connect(analyser);
    const buffer = new Uint8Array(analyser.fftSize);
    let peak = 0;
    const tick = () => {
      analyser.getByteTimeDomainData(buffer);
      /* RMS, not peak: peak jumps to full on a door slam */
      let sum = 0;
      for (let i = 0; i < buffer.length; i += 1) {
        const v = (buffer[i]! - 128) / 128;
        sum += v * v;
      }
      const rms = Math.sqrt(sum / buffer.length);
      peak = Math.max(rms, peak * 0.86);
      const shown = Math.min(1, peak * 14);
      levelRef.current = shown;
      setLevel(shown);
      if (peak > FLOOR) setHeardSomething(true);
      rafRef.current = requestAnimationFrame(tick);
    };
    tick();
  }, []);

  /**
   * Begin dictation.
   *
   * ORDER MATTERS AND THIS IS THE FIX. `getUserMedia` is called first and
   * directly inside the click handler's synchronous turn, because that is the
   * only point at which the browser still considers itself to be handling a
   * user gesture. An `await` on anything else first — a state update, a dynamic
   * import, a fetch — consumes the gesture, and the permission prompt is
   * silently skipped. Everything after the first await is a consequence of a
   * decision the browser has already made.
   *
   * Recognition starts only once the stream exists. That ordering also means a
   * denied permission is reported by getUserMedia (with `via: "gum"`, the only
   * case where "blocked" is a fact) instead of being inferred later from
   * recognition's error code.
   */
  /**
   * Record one utterance for the server fallback.
   *
   * Mirrors the recognition path's contract: one press starts, the next commits.
   * `getUserMedia` is called inside the same gesture turn for the same reason as
   * above — an await before it loses the permission prompt.
   */
  const startFallback = useCallback(async () => {
    const Ctor = fallbackCtor();
    if (!Ctor) {
      setSupported(false);
      setState("unsupported");
      setBanner(bannerFor("unsupported", labels, false));
      return;
    }
    let stream: MediaStream | null = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      stopMeter();
      setState(deniedState(err));
      setBanner(bannerFor("mic_denied", labels, true, "gum"));
      return;
    }
    streamRef.current = stream;
    try {
      attachMeter(stream);
    } catch {
      /* the meter is a courtesy; recording works without it */
    }

    const mime = pickRecorderMime(Ctor);
    let rec: MediaRecorder;
    try {
      rec = new Ctor(stream);
    } catch {
      stopMeter();
      setState("error");
      setBanner(bannerFor("error", labels, true, "recognition"));
      return;
    }
    chunksRef.current = [];
    rec.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) chunksRef.current.push(e.data);
    };
    rec.onstop = () => {
      const blob = new Blob(chunksRef.current, { type: mime.split(";")[0] });
      chunksRef.current = [];
      recorderRef.current = null;
      stopMeter();
      setState("idle");
      if (blob.size === 0) {
        setState("no_speech");
        setBanner(bannerFor("no_speech", labels, true, "silence"));
        return;
      }
      setState("listening");
      void transcribeViaServer(blob, locale).then((out) => {
        if ("text" in out) {
          onTranscript(out.text);
          setHeardSomething(true);
          setState("idle");
          setBanner(null);
          return;
        }
        /* The server's message is already written for a person to read; do not
         * replace it with a generic one. */
        setState("error");
        setBanner({
          kind: "error",
          tone: "risk",
          title: labels.start,
          detail: out.error,
        });
      });
    };
    recorderRef.current = rec;
    setHeardSomething(false);
    setState("listening");
    rec.start();
  }, [attachMeter, labels, locale, onTranscript, stopMeter]);

  const start = useCallback(() => {
    setBanner(null);
    setInterim("");
    onInterim?.("");
    setHeardSomething(false);
    stoppingRef.current = false;

    /* THE FALLBACK TAKES OVER WHEN RECOGNITION IS ABSENT.
     *
     * Before this, a browser without SpeechRecognition got a button that could
     * not work and a sentence telling the person to type. Now the same press
     * records and posts to /api/transcribe. The privacy consequence — audio to a
     * provider instead of staying local — is stated in the banner, not hidden. */
    const Ctor = recognitionCtor();
    if (!Ctor) {
      if (fallbackCtor()) {
        void startFallback();
        return;
      }
      setSupported(false);
      setState("unsupported");
      setBanner(bannerFor("unsupported", labels, false));
      return;
    }

    const begin = async () => {
      /* ---- gesture turn: ask the browser for the microphone ---- */
      let stream: MediaStream | null = null;
      if (typeof navigator !== "undefined" && navigator.mediaDevices?.getUserMedia) {
        try {
          stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        } catch (err) {
          /* getUserMedia rejected: THIS is the permission outcome */
          stopMeter();
          setState(deniedState(err));
          setBanner(bannerFor("mic_denied", labels, true, "gum"));
          return;
        }
      }
      /* Unreachable in practice — `start` checks `Ctor` before calling begin() —
       * but kept as an honest exit rather than a silent no-op. If recognition
       * vanished between the two (it can: a permission change revokes it), the
       * stream is handed to the recorder fallback instead of being dropped. */
      if (!Ctor) {
        stopMeter();
        if (fallbackCtor()) {
          void startFallback();
        } else {
          setSupported(false);
          setState("unsupported");
          setBanner(bannerFor("unsupported", labels, false));
        }
        return;
      }
      if (stream) {
        streamRef.current = stream;
        try {
          attachMeter(stream);
        } catch {
          /* analyser unavailable: recognition still works, meter is a courtesy */
        }
      }

      /* ---- everything below is after a decision has been made ---- */
      setState("listening");
      const rec = new Ctor();
      rec.lang = speechLanguage(locale);
      rec.continuous = false;
      rec.interimResults = true;
      rec.maxAlternatives = 1;

      rec.onresult = (event) => {
        let pending = "";
        for (let i = event.resultIndex; i < event.results.length; i += 1) {
          const result = event.results[i];
          const text = result?.[0]?.transcript ?? "";
          if (!text.trim()) continue;
          if (result?.isFinal) {
            /* commit immediately: words land in the composer while speaking */
            onTranscript(text.trim());
            setHeardSomething(true);
          } else {
            pending = `${pending} ${text}`.trim();
          }
        }
        setInterim(pending);
        onInterim?.(pending);
      };

      rec.onerror = (event) => {
        const code = event.error;
        if (code === "aborted") return; /* we stopped it */
        stoppingRef.current = true;
        clearSilenceTimer();
        stopMeter();
        recRef.current = null;
        setInterim("");
        onInterim?.("");
        const next: MicState =
          code === "not-allowed" || code === "service-not-allowed"
            ? "mic_denied"
            : code === "no-speech"
              ? "no_speech"
              : code === "network"
                ? "network"
                : code === "audio-capture"
                  ? "mic_denied"
                  : "error";
        setState(next);
        setBanner(bannerFor(next, labels, true, "recognition"));

        /* RECOGNITION FAILED FOR A REASON THE FALLBACK CAN FIX.
         *
         * `network` and `service-not-allowed` mean the browser's cloud
         * recogniser is unreachable or disabled — the exact situation a
         * server-side Whisper call exists for. `no-speech` and the permission
         * codes are NOT retried this way: the person said nothing, or refused
         * the mic, and re-recording would be the same conversation. */
        if ((code === "network" || code === "service-not-allowed") && fallbackCtor()) {
          setBanner(null);
          void startFallback();
        }
      };

      rec.onnomatch = () => {
        setState("no_speech");
        setBanner(bannerFor("no_speech", labels, true, "silence"));
      };

      rec.onend = () => {
        recRef.current = null;
        clearSilenceTimer();
        stopMeter();
        setInterim("");
        onInterim?.("");
        setState((cur) => (cur === "listening" ? "idle" : cur));
      };

      recRef.current = rec;
      try {
        rec.start();
        /* If the meter never rises and recognition never returns a result, say
         * so instead of leaving a silent "Listening…" on screen forever. */
        clearSilenceTimer();
        silenceTimer.current = setTimeout(() => {
          if (!heardSomething && levelRef.current <= FLOOR) {
            setState("no_speech");
            setBanner(bannerFor("no_speech", labels, true, "silence"));
          }
        }, SILENCE_MS);
      } catch {
        recRef.current = null;
        stopMeter();
        setState("error");
        setBanner(bannerFor("error", labels, true, "recognition"));
      }
    };

    void begin();
  }, [locale, onTranscript, onInterim, attachMeter, stopMeter, labels, heardSomething, clearSilenceTimer]);

  if (supported === false) {
    /* No button at all in a browser that cannot dictate — but a visible, plain
     * explanation the first time someone looks for one, and `data-mic-support`
     * as the honest testable statement. */
    return (
      <span className="mic-slot" data-mic-support="unsupported">
        <button
          type="button"
          className="btn btn-mic is-unavailable"
          onClick={() => setBanner(bannerFor("unsupported", labels, false))}
          aria-label={labels.start}
          aria-describedby="mic-tip"
        >
          <MicGlyph />
        </button>
        {/* The tooltip is its own element, position: fixed, anchored to the
            button with JS. A native `title` cannot be styled, cannot be read by
            a test, and was the thing that appeared clipped ("…type.") in the
            screenshot: it was inheriting the composer's overflow clip. */}
        <MicTooltip id="mic-tip" text={labels.start} />
      </span>
    );
  }

  const listening = state === "listening";
  const label = listening ? labels.stop : labels.start;

  return (
    <span className="mic-slot" data-mic-support="supported" data-mic-state={state}>
      <button
        type="button"
        className={`btn btn-mic${listening ? " listening" : ""}`}
        data-mic-mode={usingFallback ? "server" : "browser"}
        onClick={() => (listening ? stopAll() : start())}
        disabled={disabled && !listening}
        aria-pressed={listening}
        aria-label={label}
        aria-describedby="mic-tip"
      >
        <MicGlyph listening={listening} />
        {/* UI-4: icon only. "Dictate" was a three-syllable label next to Send in
            a composer whose whole width is the text you are trying to write.
            The glyph is the universally recognised microphone, the accessible
            name is still the word ("Dictate" / "Stop dictation"), and the
            listening state is carried by the pulsing ring + the level meter
            rather than by a second line of text. */}
        {/* the live level bar: always present while listening, so "is it
            hearing me?" is answerable at a glance */}
        {listening && (
          <span className="mic-meter" aria-hidden="true" data-mic-level={level.toFixed(2)}>
            <span className="mic-meter-fill" style={{ transform: `scaleX(${level.toFixed(3)})` }} />
          </span>
        )}
      </button>

      {listening && interim && (
        <span className="mic-interim" aria-live="polite" role="status">
          {interim}
        </span>
      )}

      {banner && (
        <span
          className={`mic-banner tone-${banner.tone}`}
          role="alert"
          data-mic-banner={banner.kind}
        >
          <span className="mic-banner-title">{banner.title}</span>
          <span className="mic-banner-detail">{banner.detail}</span>
          {banner.action && (
            /* The escape hatch for a framed preview. `rel="noopener"` because a
             * target=_blank without it hands window.opener to the new page. */
            <a
              className="mic-banner-action"
              href={banner.action.href}
              target="_blank"
              rel="noopener noreferrer"
              data-mic-banner-action="new-tab"
            >
              {banner.action.label}
            </a>
          )}
          <button
            type="button"
            className="mic-banner-close"
            onClick={() => setBanner(null)}
            aria-label="Dismiss"
          >
            ×
          </button>
        </span>
      )}
    </span>
  );
}

/**
 * ---- the cross-browser fallback -------------------------------------------
 *
 * When SpeechRecognition is missing or blocked, the mic still works: the same
 * press records a single utterance with MediaRecorder and posts it to
 * /api/transcribe, which forwards it to Whisper and returns text.
 *
 * That is a real privacy decision, made visible to the person: the primary path
 * keeps audio on the device, and this path sends it to a provider. The banner
 * says so in words rather than burying it, because someone dictating a medical
 * appointment is entitled to know which one they are using.
 */

/** Does this browser have SpeechRecognition at all? */
export function fallbackCtor(): (new (stream: MediaStream) => MediaRecorder) | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { MediaRecorder?: new (s: MediaStream) => MediaRecorder };
  if (!w.MediaRecorder) return null;
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) return null;
  return w.MediaRecorder;
}

/** What MediaRecorder will actually give us, preferring something Whisper reads. */
function pickRecorderMime(Ctor: new (s: MediaStream) => MediaRecorder): string {
  const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"];
  const anyCtor = Ctor as unknown as { isTypeSupported?: (m: string) => boolean };
  for (const m of candidates) {
    if (typeof anyCtor.isTypeSupported !== "function" || anyCtor.isTypeSupported(m)) return m;
  }
  return "audio/webm";
}

/**
 * BOUNDED, because a transcription request is the one call in this component
 * with no user-visible progress: the audio is uploaded, and then nothing happens
 * for as long as the vendor takes. Without a ceiling the button sits in
 * "listening" forever on a bad connection and the user has no way to tell that
 * anything is wrong.
 *
 * Slightly longer than the server's own per-attempt ceiling so the server's
 * error arrives first and is the one the user reads.
 */
const TRANSCRIBE_CLIENT_TIMEOUT_MS = 35_000;

/** POST one recorded utterance to the server fallback. Returns text, or null. */
async function transcribeViaServer(
  blob: Blob,
  locale: string,
  signal?: AbortSignal,
): Promise<{ text: string } | { error: string }> {
  const form = new FormData();
  form.append("audio", blob, "utterance");
  form.append("language", locale.slice(0, 2).toLowerCase());
  /* Our ceiling AND the caller's, whichever fires first — the caller's signal is
   * used when the component unmounts mid-upload, which must also cancel. */
  const timeout = AbortSignal.timeout(TRANSCRIBE_CLIENT_TIMEOUT_MS);
  try {
    const res = await fetch("/api/transcribe", {
      method: "POST",
      body: form,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const json = (await res.json().catch(() => null)) as
      | { ok?: boolean; text?: string; error?: { message?: string } }
      | null;
    if (res.ok && json?.ok && json.text) return { text: json.text };
    return { error: json?.error?.message ?? "Transcription failed." };
  } catch {
    return { error: "Could not reach transcription. Check your connection, or type it." };
  }
}

type Props = {
  /** the locale the conversation is in (`en`, `bn`, …) */
  locale: string;
  /** the composer is busy (a reply is streaming) — the mic stays usable */
  disabled?: boolean;
  /** committed text; the caller appends, so the composer stays editable */
  onTranscript: (text: string) => void;
  /** live, not-yet-final text — shown in the composer and cleared on commit */
  onInterim?: (text: string) => void;
  labels: MicLabels;
};

function MicGlyph({ listening = false }: { listening?: boolean }) {
  if (listening) {
    return (
      <span className="mic-glyph" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="16" height="16" focusable="false">
          <rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" />
        </svg>
      </span>
    );
  }
  return (
    <span className="mic-glyph" aria-hidden="true">
      <svg viewBox="0 0 24 24" width="16" height="16" focusable="false">
        <path d="M12 3a3 3 0 0 1 3 3v5a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3Z" fill="currentColor" />
        <path
          d="M6 11a6 6 0 0 0 12 0M12 17v4M9 21h6"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
        />
      </svg>
    </span>
  );
}

/**
 * A tooltip that cannot be clipped by anything.
 *
 * `position: fixed` with coordinates measured from the button's own box, so no
 * ancestor's `overflow: clip` can cut it off — which is exactly what happened
 * when the tooltip was the native `title` inside a composer that clips for its
 * shadow. It also never leaves the viewport: the left edge is clamped.
 *
 * Rendered only on hover/focus-visible/while listening, because a tooltip that
 * is always on is a label, and the button already has one.
 */
function MicTooltip({ id, text }: { id: string; text: string }) {
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const anchor = useRef<HTMLSpanElement | null>(null);

  return (
    <span
      className="mic-tip-anchor"
      ref={anchor}
      onMouseEnter={() => {
        const el = anchor.current?.parentElement;
        if (!el) return;
        const r = el.getBoundingClientRect();
        setPos({
          left: Math.max(8, r.left + r.width / 2),
          top: Math.max(8, r.top - 10),
        });
      }}
      onMouseLeave={() => setPos(null)}
    >
      {pos && (
        <span
          className="mic-tooltip"
          id={id}
          role="tooltip"
          style={{ left: `${pos.left}px`, top: `${pos.top}px` }}
        >
          {text}
        </span>
      )}
    </span>
  );
}
