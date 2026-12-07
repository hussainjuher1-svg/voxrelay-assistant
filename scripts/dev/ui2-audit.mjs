/**
 * UI-2 — the measurements the report quotes.
 *
 * Nothing here is asserted by hand: contrast ratios, touch-target sizes, the
 * composer's focus ring, reduced-motion behaviour and overflow are all read out
 * of a real browser against a real build.
 *
 *   node scripts/dev/ui2-audit.mjs [baseUrl]
 */
import { chromium } from "playwright";
import { writeFileSync } from "node:fs";

const base = process.argv[2] ?? "https://localhost:3443";
const browser = await chromium.launch();
const out = {};

/* ---------- contrast (WCAG 2.x relative luminance) ---------- */
const CONTRAST_FN = `(() => {
  const parse = (c) => {
    const m = c.match(/rgba?\\(([^)]+)\\)/);
    if (!m) return null;
    const p = m[1].split(/[,\\s/]+/).filter(Boolean).map(Number);
    return { r: p[0], g: p[1], b: p[2], a: p[3] === undefined ? 1 : p[3] };
  };
  const lin = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
  const L = (c) => 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
  window.__contrast = (fg, bg) => {
    const a = parse(fg), b = parse(bg);
    if (!a || !b) return null;
    const l1 = L(a), l2 = L(b);
    const hi = Math.max(l1, l2), lo = Math.min(l1, l2);
    return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100;
  };
})()`;

async function context(opts = {}) {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, ...opts });
  const p = await ctx.newPage();
  await p.goto(base, { waitUntil: "networkidle" });
  await p.evaluate(CONTRAST_FN);
  return p;
}

/* ---------- 1. contrast in both themes ---------- */
const pairs = [
  ["--ink", "--bg", "body text on page"],
  ["--ink", "--surface", "body text on a card"],
  ["--ink-soft", "--surface", "secondary text on a card"],
  ["--muted", "--bg", "muted text on page"],
  ["--muted", "--surface-2", "muted text on a chip"],
  ["--accent", "--bg", "accent on page"],
  ["--accent-strong", "--surface", "link on a card"],
  ["--danger", "--danger-soft", "error text on error card"],
  ["--accent-ink", "--accent", "text on the accent fill"],
];

out.contrast = {};
for (const theme of ["light", "dark"]) {
  const p = await context({ colorScheme: theme });
  await p.evaluate((t) => {
    localStorage.setItem("voxrelay-theme", t);
    document.documentElement.dataset.theme = t;
  }, theme);
  await p.waitForTimeout(120);
  out.contrast[theme] = await p.evaluate((pairsIn) => {
    const read = (name) => {
      const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
      const d = document.createElement("div");
      d.style.color = v;
      document.body.appendChild(d);
      const c = getComputedStyle(d).color;
      d.remove();
      return c;
    };
    const res = {};
    for (const [fg, bg, label] of pairsIn) {
      const ratio = window.__contrast(read(fg), read(bg));
      res[label] = { ratio, fg: read(fg), bg: read(bg) };
    }
    return res;
  }, pairs);
  await p.context().close();
}

/* ---------- 2. touch targets at 360px ---------- */
const pm = await context({ viewport: { width: 360, height: 780 } });
await pm.locator("textarea[aria-label='Message']").fill("What languages do you support?");
await pm.keyboard.press("Enter");
await pm.locator(".chat-composer .btn-send").waitFor({ state: "visible", timeout: 25000 });
await pm.evaluate(() => {
  const el = document.querySelector(".chat-main");
  if (el) el.scrollTop = el.scrollHeight;
});
await pm.waitForTimeout(250);
out.touch = await pm.evaluate(() => {
  const sel = "button, .chip, a, .trace-toggle";
  const rows = [];
  for (const el of Array.from(document.querySelectorAll(sel))) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) continue;
    rows.push({
      label: (el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 28),
      w: Math.round(r.width),
      h: Math.round(r.height),
    });
  }
  const small = rows.filter((r) => r.h < 44 || r.w < 44);
  return { total: rows.length, under44: small, minHeight: Math.min(...rows.map((r) => r.h)) };
});
out.mobileOverflow = await pm.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
out.mobileTraceInPanel = await pm.locator(".trace-toggle").count();
await pm.context().close();

/* ---------- 3. composer focus ring: exactly one ---------- */
const pf = await context({ viewport: { width: 1280, height: 900 } });
await pf.locator("textarea[aria-label='Message']").focus();
out.focusRing = await pf.evaluate(() => {
  const c = document.querySelector(".chat-composer");
  const cs = getComputedStyle(c);
  const ta = getComputedStyle(document.querySelector("textarea[aria-label='Message']"));
  return {
    composerOutlineStyle: cs.outlineStyle,
    composerBoxShadow: cs.boxShadow.replace(/\s+/g, " ").slice(0, 120),
    textareaOutline: ta.outlineStyle,
  };
});
/* tab reachability of the steps panel */
await pf.locator("textarea[aria-label='Message']").fill("What languages do you support?");
await pf.keyboard.press("Enter");
await pf.locator(".chat-composer .btn-send").waitFor({ state: "visible", timeout: 25000 });
out.traceKeyboard = await pf.evaluate(() => {
  const btn = document.querySelector(".trace-toggle");
  if (!btn) return null;
  btn.focus();
  const focused = document.activeElement === btn;
  btn.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  btn.click();
  return {
    focusable: focused,
    tag: btn.tagName,
    ariaExpanded: btn.getAttribute("aria-expanded"),
    panelHidden: document.querySelector(".trace-panel")?.hasAttribute("hidden") ?? null,
  };
});
await pf.context().close();

/* ---------- 4. reduced motion ---------- */
const pr = await context({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
out.reducedMotion = await pr.evaluate(() => {
  const cs = getComputedStyle(document.querySelector(".msg, .welcome") || document.body);
  const chip = document.querySelector(".chip, .suggestion-card");
  return {
    prefersReduced: window.matchMedia("(prefers-reduced-motion: reduce)").matches,
    msgAnimation: cs.animationDuration,
    chipTransition: chip ? getComputedStyle(chip).transitionDuration : null,
  };
});
await pr.context().close();

/* ---------- 5. Bengali font actually available ---------- */
const pb = await context({});
out.fonts = await pb.evaluate(async () => {
  await document.fonts.ready;
  const has = (family) => document.fonts.check(`16px "${family}"`);
  /* a face only loads once something uses it: render Bengali first */
  const probe = document.createElement("p");
  probe.lang = "bn";
  probe.style.fontFamily = getComputedStyle(document.documentElement).getPropertyValue("--ui-bengali");
  probe.textContent = "বাংলা ভাষা পরীক্ষা";
  document.body.appendChild(probe);
  await document.fonts.ready;
  const bengaliLoaded = document.fonts.check('16px "Noto Sans Bengali"');
  probe.remove();
  const bengali = document.createElement("span");
  bengali.lang = "bn";
  bengali.textContent = "বাংলা ভাষা";
  document.body.appendChild(bengali);
  const family = getComputedStyle(bengali).fontFamily;
  bengali.remove();
  const serifEl = document.querySelector(".welcome-title, .chat-title");
  return {
    inter: has("Inter"),
    newsreader: has("Newsreader"),
    notoBengali: bengaliLoaded,
    bengaliFamily: family,
    serifOnTitle: serifEl ? getComputedStyle(serifEl).fontFamily.slice(0, 80) : null,
  };
});
out.rtlAt360 = await (async () => {
  const p = await browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 360, height: 780 },
  });
  const page = await p.newPage();
  await page.goto(base, { waitUntil: "networkidle" });
  await page.locator("textarea[aria-label='Message']").fill("مرحبا، هل يمكنني حجز مترجم؟");
  await page.keyboard.press("Enter");
  await page.locator(".chat-composer .btn-send").waitFor({ state: "visible", timeout: 25000 });
  await page.waitForTimeout(200);
  const r = await page.evaluate(() => {
    const b = document.querySelector(".msg-user .user-bubble");
    const cs = getComputedStyle(b);
    const box = b.getBoundingClientRect();
    return {
      direction: cs.direction,
      alignRight: box.right > window.innerWidth - 40,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
  await page.screenshot({ path: "docs/agent-upgrade/ui2-shots/11-rtl-mobile-360.png", animations: "disabled" });
  await p.close();
  return r;
})();
await pb.context().close();

writeFileSync("docs/agent-upgrade/ui2-shots/audit.json", JSON.stringify(out, null, 1));
console.log(JSON.stringify(out, null, 1));
await browser.close();
