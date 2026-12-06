/**
 * Phase 4: load/save the trained NLU model (JSON file in the repo).
 * The system must keep working when the model file is missing — callers
 * get `null` and fall back to rules only.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import path from "node:path";
import { predict, type NluModel, type Prediction } from "./classifier";

export const MODEL_PATH = path.join(
  process.cwd(),
  "src",
  "server",
  "assistant",
  "nlu",
  "model.json",
);

let cached: NluModel | null | undefined; // undefined = not loaded yet

/** Load the model (cached). Missing/corrupt file -> null (rules only). */
export function loadModel(): NluModel | null {
  if (cached !== undefined) return cached;
  try {
    if (!existsSync(MODEL_PATH)) {
      cached = null;
      return null;
    }
    const parsed = JSON.parse(readFileSync(MODEL_PATH, "utf8")) as NluModel;
    cached =
      parsed && parsed.version === 1 && Array.isArray(parsed.classes)
        ? parsed
        : null;
  } catch {
    cached = null;
  }
  return cached;
}

export function saveModel(model: NluModel): void {
  mkdirSync(path.dirname(MODEL_PATH), { recursive: true });
  writeFileSync(MODEL_PATH, JSON.stringify(model), "utf8");
  cached = model;
}

/** Test hook: forget the cached model (re-read from disk next call). */
export function resetNluCache(): void {
  cached = undefined;
}

/**
 * Second-opinion prediction. Returns null when no model is available
 * (feature parity with a rules-only install).
 */
export function predictIntent(text: string): Prediction | null {
  const model = loadModel();
  if (!model) return null;
  return predict(model, text);
}
