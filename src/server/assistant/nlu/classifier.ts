/**
 * Phase 4, task 2: local statistical intent classifier.
 *
 * One-vs-rest logistic regression trained with deterministic SGD
 * (seeded shuffle), pure TypeScript. The trained artifact is a plain JSON
 * model file committed to the repo — offline, no API, no runtime training.
 *
 * Classes = the rules engine's intent ids (including "unknown"), so the
 * classifier is a second opinion INSIDE the same label space: knowledge
 * questions and gibberish are labeled unknown, which keeps retrieval
 * routing intact.
 */
import {
  dot,
  extractCounts,
  fitTfidf,
  vectorize,
  type SparseVector,
  type TfidfModel,
} from "./features";

export type NluModel = {
  version: 1;
  createdAt: string;
  classes: string[];
  features: string[];
  idf: number[];
  /** weights[className] = dense row over feature indices (rounded JSON) */
  weights: Record<string, number[]>;
  bias: Record<string, number>;
  train: {
    rows: number;
    epochs: number;
    lr: number;
    l2: number;
    seed: number;
  };
  /** promotion threshold on softmax prob (config default if absent) */
  threshold: number;
};

export type Prediction = {
  /** top intent id */
  intent: string;
  /** softmax confidence of the top intent */
  confidence: number;
  /** full class -> probability map (sorted, descending) */
  top: Array<{ intent: string; prob: number }>;
};

/* ------------------------------------------------------------------ */
/* deterministic PRNG (seeded shuffle for SGD)                         */
/* ------------------------------------------------------------------ */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const sigmoid = (z: number): number => 1 / (1 + Math.exp(-z));

/* ------------------------------------------------------------------ */
/* training                                                            */
/* ------------------------------------------------------------------ */

export type TrainExample = { text: string; intent: string };

export type TrainOptions = {
  epochs?: number;
  lr?: number;
  l2?: number;
  seed?: number;
  threshold?: number;
};

export function trainClassifier(
  examples: TrainExample[],
  opts: TrainOptions = {},
): NluModel {
  const epochs = opts.epochs ?? 80;
  const lr0 = opts.lr ?? 0.8;
  const l2 = opts.l2 ?? 1e-4;
  const seed = opts.seed ?? 42;
  const threshold = opts.threshold ?? 0.6;

  const classes = [...new Set(examples.map((e) => e.intent))].sort();
  if (!classes.includes("unknown")) {
    throw new Error('training data must include the "unknown" class');
  }

  const countDocs = examples.map((e) => extractCounts(e.text));
  const tfidf = fitTfidf(countDocs);
  const vectors = countDocs.map((c) => vectorize(c, tfidf));
  const labels = examples.map((e) => classes.indexOf(e.intent));

  const dims = tfidf.features.length;
  const weights = classes.map(() => new Float64Array(dims));
  const bias = new Float64Array(classes.length);

  const order = examples.map((_, i) => i);
  const rng = mulberry32(seed);

  for (let epoch = 0; epoch < epochs; epoch++) {
    // seeded shuffle
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [order[i], order[j]] = [order[j]!, order[i]!];
    }
    const lr = lr0 / (1 + 0.05 * epoch); // gentle decay
    for (const idx of order) {
      const x = vectors[idx]!;
      const y = labels[idx]!;
      // forward: logit per class
      const logits = classes.map((_, k) => dot(x, weights[k]!) + bias[k]!);
      for (let k = 0; k < classes.length; k++) {
        const p = sigmoid(logits[k]!);
        const err = p - (k === y ? 1 : 0);
        if (err === 0) continue;
        const w = weights[k]!;
        for (let i = 0; i < x.indices.length; i++) {
          const fi = x.indices[i]!;
          w[fi]! -= lr * (err * x.values[i]! + l2 * w[fi]!);
        }
        bias[k]! -= lr * err;
      }
    }
  }

  const round = (v: number) => Math.round(v * 1e4) / 1e4;
  const weightRows: Record<string, number[]> = {};
  classes.forEach((c, k) => {
    weightRows[c] = Array.from(weights[k]!, round);
  });

  return {
    version: 1,
    createdAt: new Date().toISOString(),
    classes,
    features: tfidf.features,
    idf: tfidf.idf.map(round),
    weights: weightRows,
    bias: Object.fromEntries(classes.map((c, k) => [c, round(bias[k]!)])),
    train: { rows: examples.length, epochs, lr: lr0, l2, seed },
    threshold,
  };
}

/* ------------------------------------------------------------------ */
/* inference                                                           */
/* ------------------------------------------------------------------ */

export function predict(model: NluModel, text: string): Prediction {
  const tfidf: TfidfModel = { features: model.features, idf: model.idf };
  const vec = vectorize(extractCounts(text), tfidf);
  const logits = model.classes.map(
    (c) => dot(vec, model.weights[c]!) + model.bias[c]!,
  );
  // softmax (temperature-stable)
  const max = Math.max(...logits);
  const exps = logits.map((z) => Math.exp(z - max));
  const sum = exps.reduce((a, b) => a + b, 0);
  const top = model.classes
    .map((intent, i) => ({ intent, prob: exps[i]! / sum }))
    .sort((a, b) => b.prob - a.prob);
  return { intent: top[0]!.intent, confidence: top[0]!.prob, top };
}
