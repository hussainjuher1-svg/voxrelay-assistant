/**
 * Narrow, domain-approved query homophones.
 *
 * This is deliberately separate from the corpus scorer. `site` is a real word
 * in the knowledge base ("on-site"), so general edit-distance repair must not
 * rewrite it. In the interpreting phrase "site translation", however, the
 * intended mode is the approved "sight translation" entry. Applying this
 * alias at the answer boundary fixes that user-facing miss without changing
 * the retriever's measured behaviour or its frozen regression case.
 */

/**
 * Route a small set of signed-off homophone phrases to their knowledge term.
 *
 * The guard leaves "on-site translation" alone: that is a different phrase,
 * not evidence that the user meant sight translation. Matching is otherwise
 * case-insensitive and works inside ordinary question frames such as
 * "what is site translation?".
 */
export function applyKnowledgeHomophones(query: string): string {
  const text = String(query ?? "");
  if (/\bon[-\s]+site\s+translation\b/i.test(text)) return text;
  return text.replace(/\bsite\s+translation\b/gi, "sight translation");
}
