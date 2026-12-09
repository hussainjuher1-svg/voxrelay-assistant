/**
 * Why no microphone prompt ever appeared.
 *
 * The reported symptom: pressing Dictate showed "Microphone blocked by the
 * browser or the preview frame" immediately, and the browser never asked.
 *
 * There were two independent causes and both are pinned here, because either
 * one alone reproduces the symptom:
 *
 *  1. getUserMedia ran AFTER SpeechRecognition had already started, from a
 *     position with no user gesture left. Browsers refuse to raise a permission
 *     prompt without one, and the function swallowed the rejection in a bare
 *     `catch {}`. So no dialog, no error, and the site looked permanently
 *     blocked while the browser held no decision at all.
 *
 *  2. Every `not-allowed` from recognition was rendered as "blocked by the
 *     browser or the preview frame" — a cause the app had never observed.
 *
 * These are source-level assertions rather than browser ones: Playwright's
 * binaries cannot be downloaded in this environment, and the property being
 * asserted is ordering inside one function, which is exactly what source order
 * expresses.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const RAW = readFileSync("src/components/chat/mic-input.tsx", "utf8");
/** source with comments removed — the comments explain the FIX, and several of
 *  them name the very call this file asserts is absent */
const MIC = RAW.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

/** the body of `const start = useCallback(...)`, up to the closing dep array */
const startBody = (() => {
  const from = MIC.indexOf("const start = useCallback(");
  const to = MIC.indexOf("const stopAll", from) > 0 ? MIC.indexOf("const stopAll", from) : MIC.length;
  return MIC.slice(from, to > from ? to : undefined);
})();

describe("R12 — the microphone actually prompts", () => {
  it("getUserMedia is called from the gesture, before recognition starts", () => {
    /* both calls must be present in the same handler... */
    expect(startBody).toContain("getUserMedia");
    expect(startBody).toContain("rec.start()");
    /* ...and getUserMedia must come FIRST. This is the fix: an await on
     * anything else before it consumes the gesture and the prompt is skipped. */
    expect(startBody.indexOf("getUserMedia")).toBeLessThan(
      startBody.indexOf("rec.start()"),
    );
    /* the stream is acquired inside `begin()`, whose first statement is the
     * getUserMedia attempt — no state update or fetch is awaited ahead of it */
    const begin = startBody.slice(startBody.indexOf("const begin = async"));
    const beforeGum = begin.slice(0, begin.indexOf("getUserMedia"));
    expect(beforeGum).not.toMatch(/await\s/);
  });

  it("a getUserMedia rejection is reported as a permission outcome", () => {
    /* the catch around getUserMedia must set the denied state with via:"gum" —
     * the ONLY path where "blocked" is a fact rather than a guess */
    const begin = startBody.slice(startBody.indexOf("const begin = async"));
    const gumTry = begin.slice(0, begin.indexOf("if (!Ctor)"));
    expect(gumTry).toContain("catch");
    expect(gumTry).toContain('"gum"');
    expect(gumTry).toContain("mic_denied");
  });

  it("the meter no longer swallows a getUserMedia error", () => {
    /* The old startMeter called getUserMedia and caught everything silently.
     * Scope the assertion to attachMeter ITSELF: the slice used to run all the
     * way to `const start`, which now also contains startFallback — and the
     * recorder fallback legitimately calls getUserMedia, because recording an
     * utterance is exactly what needs the mic. The claim is about the METER. */
    /* attachMeter is declared AFTER stopMeter, so the bound has to be the NEXT
     * declaration, not stopMeter — that slice was empty, and an empty string
     * "not containing getUserMedia" is a test that asserts nothing. */
    const meter = MIC.slice(
      MIC.indexOf("const attachMeter"),
      MIC.indexOf("const startFallback"),
    );
    expect(meter.length).toBeGreaterThan(100);
    expect(meter).not.toContain("getUserMedia");
    expect(meter).toContain("createMediaStreamSource");
  });

  it("every MediaStream track is stopped when dictation ends", () => {
    expect(MIC).toContain("getTracks().forEach");
    expect(MIC).toContain("t.stop()");
    /* stopping the tracks is what turns the browser's mic indicator off; a
     * stream left open is a recording light that never goes out */
    const stopMeter = MIC.slice(MIC.indexOf("const stopMeter"), MIC.indexOf("const stopAll"));
    expect(stopMeter).toContain("getTracks()");
  });

  it("a framed preview gets a new-tab escape hatch, not a dead end", () => {
    expect(MIC).toContain("window.self !== window.top");
    expect(MIC).toContain('target="_blank"');
    expect(MIC).toContain('rel="noopener noreferrer"');
    expect(MIC).toContain("Open in new tab to use microphone");
  });

  it("never claims 'blocked' on a recognition error", () => {
    /* the recognition branch passes via:"recognition", and bannerFor keys the
     * "blocked" title off via === "gum" — so this text can only appear after a
     * getUserMedia rejection */
    expect(MIC).toContain('"recognition"');
    const denied = MIC.slice(
      MIC.indexOf('case "mic_denied"'),
      MIC.indexOf('case "unsupported"'),
    );
    expect(denied).toContain("via === \"gum\"");
    expect(denied).toContain("if (inFrame())");
  });

  it("maps each recognition error code to its own actionable state", () => {
    for (const code of [
      "not-allowed",
      "no-speech",
      "network",
      "audio-capture",
    ]) {
      expect(MIC, code).toContain(`"${code}"`);
    }
  });
});
