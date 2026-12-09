# `data/sources/` — inputs for `npm run import:sources`

Nothing here is served directly. A file lands in this folder, the importer reads
it, checks the folder's `LICENCE.md`, and writes a verbatim `source_quoted`
index to `knowledge/imported/<source-id>.json`. There is **no network call** in
that path, at build time or at run time.

## Adding a source

1. `mkdir -p data/sources/<source-id>/`
2. Put a `LICENCE.md` in it with exactly these three lines:

   ```
   licence: <the licence, named>
   verbatim-reuse: allowed
   attribution: <the line that must appear with the text>
   ```

3. Put the source file(s) in the same folder. Today the only parser is
   MedlinePlus health-topic XML (`*.xml`).
4. Check the licence before importing:

   ```bash
   npm run import:sources -- --dry
   ```

5. Import:

   ```bash
   npm run import:sources
   ```

The importer prints what it wrote, what it refused and why, and how many entries
need a human review. A folder with no `LICENCE.md`, an unusable
`verbatim-reuse`, no `.xml`, or no recognisable `<health-topic>` records is
refused — it never writes an empty import.

## State today

| folder | state |
|---|---|
| `medlineplus-health-topics/` | **LICENCE.md committed, XML missing.** The XML cannot be downloaded from the build sandbox (medlineplus.gov is not reachable there), so it has to be added by hand — see that folder's LICENCE.md. |
| `medlineplus-definitions/` | not started (optional; five small definition files) |

`knowledge/imported/` currently holds only `.gitkeep`. That is why the bot
answers "what is tuberculosis" with an honest miss: the code path is complete
and tested, the data is not there.
