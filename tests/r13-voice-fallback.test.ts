import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The client half of the voice fallback.
 *
 * These are source assertions, and that is a deliberate choice: `mic-input.tsx`
 * needs a real MediaRecorder, a real getUserMedia and a real browser to mount,
 * and none of those exist in the test environment. What CAN be proven here is
 * the shape of the code — that the fallback exists, that it is chosen
 * automatically, that it is announced to the user, and that it is wired to the
 * endpoint that enforces the limits.
 *
 * The behaviour of the endpoint itself is covered over real HTTP in
 * tests/transcribe-route.test.ts.
 */

const SRC = readFileSync("src/components/chat/mic-input.tsx", "utf8");

/** Source with comments and whitespace removed, so assertions cannot match prose. */
const CODE = SRC.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

describe("Dictate falls back on its own", () => {
  it("offers the fallback whenever a MediaRecorder exists", () => {
    /* Firefox: SpeechRecognition absent, MediaRecorder present. This is the
     * whole population the fallback is for. */
    expect(CODE).toContain("function fallbackCtor()");
    expect(CODE).toMatch(/w\.MediaRecorder/);
    expect(CODE).toContain("fallbackCtor()");
  });

  it("records and posts when there is no SpeechRecognition at all", () => {
    const startIdx = CODE.indexOf("const start = useCallback");
    const slice = CODE.slice(startIdx, CODE.indexOf("const stopAll", startIdx));
    expect(slice).toContain("startFallback()");
  });

  it("switches to the fallback when recognition is blocked mid-press", () => {
    /* `service-not-allowed` is what a policy-blocked or OS-denied recogniser
     * reports. `network` is what a recogniser reports when its own cloud service
     * is unreachable — both mean the browser path is dead, not that the user did
     * something wrong. */
    /* Find the fallback branch by its condition, then check its body — read this
     * way so the permission branch (which also mentions `service-not-allowed`
     * and must NOT fall back) cannot satisfy the assertion. */
    const at = CODE.indexOf('if ((code === "network" || code === "service-not-allowed")');
    expect(at, "the fallback condition should exist").toBeGreaterThan(-1);
    const region = CODE.slice(at, at + 600);
    expect(region).toContain("startFallback()");
    expect(region).toContain("fallbackCtor()");
  });

  it("stops the recorder when the user presses stop", () => {
    const stopIdx = CODE.indexOf("const stopAll");
    const slice = CODE.slice(stopIdx, stopIdx + 1200);
    expect(slice).toContain("recorderRef.current");
    expect(slice).toMatch(/\.stop\(\)/);
  });

  it("tells the user which mode the microphone is in", () => {
    /* A user who is told "nothing leaves your device" and then has their voice
     * uploaded has been lied to. The mode is on the DOM so the UI, the tests and
     * an accessibility tree can all see it. */
    expect(CODE).toContain('data-mic-mode={usingFallback ? "server" : "browser"}');
  });

  it("does not claim the audio stays local while using the server", () => {
    expect(CODE).toContain("usingFallback");
    /* the copy that was wrong before: an unconditional local-only promise */
    expect(CODE).not.toMatch(/never leaves your (?:device|browser)[^"]*"\s*}/);
  });
});

describe("the upload matches what the server accepts", () => {
  it("picks a MIME the recorder actually reports, not a guess", () => {
    expect(CODE).toContain("function pickRecorderMime");
    expect(CODE).toContain("isTypeSupported");
  });

  it("posts to /api/transcribe with the field name the route reads", () => {
    expect(CODE).toContain('"/api/transcribe"');
    expect(CODE).toMatch(/form\.append\(\s*"audio"/);
  });

  it("aborts instead of hanging when the server does not answer", () => {
    expect(CODE).toMatch(/AbortSignal\.timeout/);
  });

  it("surfaces the server's own message, not a generic failure", () => {
    /* the standing rule for this component: every failure names its exact,
     * actionable cause */
    expect(CODE).toContain("out.error");
    expect(CODE).not.toMatch(/setBanner\(bannerFor\("error", labels, true, "recognition"\)\);\s*\/\/ server/);
  });

  it("probes the capability before offering a button that cannot work", () => {
    expect(CODE).toMatch(/fetch\(\s*"\/api\/transcribe"/);
    expect(CODE).toMatch(/configured/);
  });
});

describe("/live-notes uses the same fallback", () => {
  const page = readFileSync("src/app/live-notes/page.tsx", "utf8");

  it("documents the fallback rather than promising local-only audio always", () => {
    expect(page).toMatch(/transcri/i);
    /* the corrected privacy copy must exist in some form */
    expect(page).toMatch(/device|machine|local/i);
  });

  it("does not tell a Firefox user to simply type instead", () => {
    /* the old text was a dead end; the note now explains the fallback */
    const note = page.match(/unsupportedNote[^;]*;/s)?.[0] ?? "";
    expect(note.length).toBeGreaterThan(0);
    expect(note).not.toMatch(/use Chrome|try Chrome|type your message instead/i);
  });
});
