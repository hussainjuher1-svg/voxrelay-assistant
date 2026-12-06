# Repo cleanup — untracking now, history rewrite plan (NOT executed)

Phase R0. Two separate things:

1. **Untracking (done, safe, no history change).** `.npm/`, `.cache/`, `.local/`,
   `.config/`, generated `evals/reports/*.json` and `data/*.json` are no longer
   tracked; `.gitignore` now blocks them. The files stay on disk and the app
   still runs.
2. **History rewrite (planned, NOT executed).** The junk is still in history from
   the first commit — `.git` is **581 MB**. Purging it requires rewriting every
   commit and will invalidate every clone. That is a decision for the owner, so
   this document only gives the exact commands. **Nothing was pushed and nothing
   was rewritten.**

---

## 1. What was untracked in R0

```
git rm -r --cached .npm .cache .local .config
git rm --cached $(git ls-files 'evals/reports/*.json' | grep -v baseline-001.json)
```

| Path | Tracked before | Why it goes |
|---|---:|---|
| `.npm/` (cache + debug logs) | 1,749 files | machine state; npm debug logs can carry registry tokens |
| `.cache/` (fontconfig, playwright, misc) | 616 files | machine state |
| `.local/`, `.config/` | 6 files | machine state |
| `evals/reports/eval-*.json`, `latest.json` | 15 files | regenerated on every `npm run eval` |
| `evals/reports/baseline-001.json` | 1 file | **kept on purpose** — it is the frozen pre-Phase-3D baseline cited in `baseline-001.md` |

`.gitignore` additions (end of file): `.npm/`, `.npmrc`, `.cache/`, `.local/`,
`.config/`, `node_modules/`, `.next/`, `out/`, `evals/reports/*.json`,
`evals/reports/shots/`, `!evals/reports/.gitkeep`, `data/*.json`, `.backups/`.

After this commit `git ls-files` no longer contains a single `.npm`/`.cache` path:

```
$ git ls-files | awk -F/ '{print $1}' | sort | uniq -c | sort -rn | head -5
    105 src
     30 evals
     27 docs
     23 tests
     15 scripts
```

## 2. Backup taken first

```
$ git tag -f r0-pre-cleanup HEAD        # rollback marker
$ git rev-parse HEAD > .backups/pre-r0-head.txt
$ tar --exclude=./.git --exclude=./.npm --exclude=./.cache \
      --exclude=./node_modules --exclude=./.next --exclude=./.backups \
      --exclude=./.env --exclude=./.local --exclude=./.config \
      -czf .backups/source-at-r0-pre-cleanup.tar.gz .
$ ls -lh .backups/
-rw-r--r-- pre-r0-head.txt
-rw-r--r-- 9.4M source-at-r0-pre-cleanup.tar.gz
```

The archive is **source only** (9.4 MB, no `.git`, no caches, no `.env` — secrets
are regenerable, they do not belong in a backup file). `.backups/` is gitignored.

A full-history mirror is **not** stored in this workspace: it would be a second
~581 MB copy of exactly the junk we are trying to delete. Make one on a machine
with disk before running the rewrite:

```bash
git clone --mirror . ../voxrelay-history-backup.git   # ~581 MB, keep it offline
```

## 3. History rewrite plan (run manually, later)

Prereqs: `pipx install git-filter-repo` (or `pip install git-filter-repo`);
a clean working tree; **coordinate with everyone who clones this repo** —
afterwards their clones are invalid and must be re-cloned.

```bash
# 0. Safety net on a machine with disk
cd /path/to/voxrelay
git clone --mirror . ../voxrelay-history-backup.git
git tag pre-rewrite HEAD

# 1. Purge the junk paths from every commit
git filter-repo \
  --invert-paths \
  --path .npm \
  --path .cache \
  --path .local \
  --path .config \
  --path node_modules \
  --path .next

# 2. Purge generated eval runs but keep the frozen baseline
git filter-repo \
  --path-glob 'evals/reports/eval-*.json' \
  --path evals/reports/latest.json \
  --invert-paths

# 3. Drop the (now unreachable) remotes filter-repo removed, then verify
git remote add origin <your-remote-url>
git count-objects -vH | grep size-pack
du -sh .git

# 4. Only after the size and `git log --stat` look right:
git reflog expire --expire=now --all
git gc --prune=now --aggressive
```

Expected effect: `.git` drops from ~581 MB to a few MB (the source is ~9 MB
compressed).

**Do not** run `git push --force` as part of the plan. When the owner decides to
publish the rewrite, the push is:

```bash
git push --force-with-lease origin --all
git push --force-with-lease origin --tags
```

…which is a destructive, team-wide operation. Until then the repository keeps the
old history and the untracked-but-present junk, which is harmless locally.

## 4. Verification after the rewrite

```bash
git log --all --oneline -- .npm | wc -l          # expect 0
git log --all --oneline -- .cache | wc -l        # expect 0
git rev-list --objects --all | wc -l             # expect a few hundred, not ~10k
du -sh .git                                      # expect single-digit MB
git fsck --full                                  # expect no errors
npm ci && npm test && npm run eval               # expect green
```

## 5. What this does not fix

- `.gitignore` cannot un-commit anything; until the rewrite runs, the caches are
  still in history and still clone with the repo.
- The untracked `.npm`/`.cache` directories stay on disk (≈1.9 GB). They are safe
  to delete (`rm -rf .npm/_cacache .npm/_logs`) — npm refills them — but note that
  `.cache/ms-playwright` holds the browser binaries used by the screenshot checks.
