# R7 — what to download into `data/sources/`, and the licence check for each

Nothing is fetched at build time or run time. I place a file here, you run
`npm run import:sources`, and the script reads the licence line I recorded for
that folder. **No source is imported unless its licence clearly allows verbatim
reuse with attribution.** Everything below was checked against the publisher's
own pages on 2026-12-07; the citations are at the bottom.

## 1. `data/sources/medlineplus-health-topics/` — NEEDED, allowed

| | |
|---|---|
| File to place | `mplus_topics_2026-12-05.xml` (MedlinePlus Health Topic XML, ~29 MB) or the compressed `mplus_topics_2026-12-05.zip` (~4.6 MB) |
| Also needed | `mplus_topics.dtd` (the DTD that ships with it) |
| Page | https://medlineplus.gov/xml.html |
| Licence result | **Public domain for the part we read.** NLM: "Summaries on health topic pages" are in the public domain; "You may reproduce, redistribute, and link freely to non-copyrighted content". Attribution required in practice: *"Source: MedlinePlus, National Library of Medicine."* |
| What we take | per topic: `title`, `also-called` (the synonym list), `full-summary` (verbatim), `url` |
| What we do NOT take | anything under `site`/related links, and **no images** |

This single file is what turns "what is tubercolusis" into a sourced answer and
gives the term index for typo repair (`tubercolusis → tuberculosis`,
`diabeties → diabetes`). It is the only file R7-B is blocked on.

## 2. `data/sources/medlineplus-definitions/` — optional, allowed

| | |
|---|---|
| Files | `definitions_fitness.xml`, `definitions_general.xml`, `definitions_minerals.xml`, `definitions_nutrition.xml`, `definitions_vitamins.xml` (7–14 KB each) |
| Page | https://medlineplus.gov/xml.html (lower half of the page) |
| Licence result | Government definitions with the NIH source named per entry → same public-domain treatment as above. |
| What we take | term, definition, source name |

Small, and it gives clean one-sentence definitions for common words (better term
cards than the long topic summaries).

## 3. Refused — do not place these

| Source | Why it is refused |
|---|---|
| **A.D.A.M. Medical Encyclopedia** (the `/ency/article/...` pages) | Copyright Ebix/A.D.A.M., licensed to NLM for MedlinePlus only. NLM: "You may not ingest and/or brand the copyrighted content found on MedlinePlus in an EHR, patient portal, or other health IT system." |
| **ASHP drug monographs** (`/druginfo/meds/...`) | Copyright ASHP, same restriction. Also the reason we never answer dosing — the refusal stays. |
| **Natural Medicines monographs** | Copyright Therapeutic Research Center. |
| **Any image / illustration** | "Images … may be copyright protected"; unattributed stock images "you may not reproduce or redistribute". |
| **MedlinePlus RSS feeds** | NLM: "for personal use only … NLM cannot grant you permission to use the MedlinePlus RSS feeds on your web site". |

If any of these turn up in `data/sources/`, the import logs the folder as
`refused: licence` and imports nothing from it.

## 4. Conflicts and caveats to record in each `LICENCE.md`

- data.gov lists the MedlinePlus *web service* dataset with `License: ODbL 1.0`,
  while NLM's own "Using Content" page says topic summaries are public domain.
  We follow **NLM's own page** (the publisher), quote it verbatim in
  `LICENCE.md`, and keep the attribution line in every reply. Flagged for your
  legal read — I am not the authority here.
- "Public domain in the US" is not the same as "no attribution". Every
  `source_quoted` reply carries *"From MedlinePlus. General information, not
  medical advice."* plus the topic URL.
- **Even with a clean licence, source text is not expert-reviewed.** Imported
  entries stay at `source_quoted` (level 2), never `expert_approved` (level 1),
  and `/api/health` and the bank report count them separately.

## 5. What I still need from a human (not a file)

1. A reviewer name + date before any entry becomes `expert_approved`.
2. The four Bengali/Arabic translations — the term cards show
   *"Translation: not reviewed yet"* until a person fills them in. Nothing is
   machine-translated.
3. A decision on the Spanish half of the XML: it ships English **and** Spanish
   in one file. I propose importing English only for now, with `language: en`
   on every entry, and leaving Spanish to the same human-review queue.

## Sources checked

- NLM, *Linking to and Using Content from MedlinePlus* — https://medlineplus.gov/about/using/usingcontent/
- NLM, *XML Files: MedlinePlus* — https://medlineplus.gov/xml.html
- NLM, *Citing MedlinePlus* — https://medlineplus.gov/about/using/citation/
