# Google Docs with gog

A deliverable reads like a great assistant's work: a clear title, the answer or recommendation first, headings someone can scan on a phone, native tables for anything compared side by side, dates with their weekdays, and nothing about how you made it.

## Create a polished document

Pick the path that fits the document:

1. **Rich single-tab doc with styled tables or visual polish (preferred for new briefings, plans, comparisons):** write clean semantic HTML with inline CSS (`font-family: Arial, sans-serif`, `h1`/`h2`/`h3`, `table` with `border-collapse: collapse`, `1px solid #d0d7de` borders, `#f3f4f6` header fill, cell padding, explicit `%` column widths) to `/tmp/<draft>.html`, then upload and convert in one step:

   ```bash
   gog drive upload /tmp/<draft>.html --name '<title>' --convert-to doc --parent "$GWS_EA_HOME_FOLDER_ID"
   ```

   Drive's HTML importer produces native Google Docs headings and styled native tables without fragile index math. Follow up with `gog docs page-layout` or `gog docs table-row pin-header` if needed.

2. **Quick Markdown doc (or starting a multi-tab doc):**

   ```bash
   gog docs create '<title>' --file /tmp/<draft>.md --parent "$GWS_EA_HOME_FOLDER_ID"
   ```

   Add `--pageless` when wide comparison tables would wrap awkwardly on letter pages. After creating from Markdown, style any tables with the native table commands below so header rows are shaded, pinned, and sized cleanly.

## Tabs (multi-tab documents)

- List tabs (gives `tabId` and `title`): `gog docs tabs list <docId>`
- Add a tab: `gog docs tabs add <docId> --title '<title>'` (add `--parent-tab '<tab>'` for a nested child tab)
- Rename a tab: `gog docs tabs rename <docId> --tab '<tab>' --title '<new title>'`
- Delete a tab: `gog docs tabs delete <docId> --tab '<tab>'` (warning: deleting a parent tab deletes its child tabs too)
- Read all tabs: `gog docs cat <docId> --all-tabs`
- Write Markdown into one specific tab:

  ```bash
  gog docs write <docId> --replace --markdown --tab '<tab title or ID>' --file /tmp/<tab>.md
  ```

  `gog docs write --markdown` always requires `--replace` or `--append`.
- Sync several managed tabs from a JSON manifest: `gog docs sync <docId> --manifest /tmp/manifest.json --create-tabs --apply` (omit `--apply` first to preview).

## Native tables

Prefer `gog docs insert-table` with `--values-json` when adding a table directly into an existing doc or tab—it builds and populates the whole table in one command instead of cell-by-cell writes:

```bash
gog docs insert-table <docId> --rows 3 --cols 3 --at-end --tab '<tab>' \
  --values-json '[["Option","Cost","Notes"],["Hotel A","$420/nt","Near venue"],["Hotel B","$310/nt","15 min walk"]]'
```

List tables on a tab to confirm 1-based `--table-index` values: `gog docs tables list <docId> [--tab '<tab>']`.

Polish tables so they scan effortlessly (pass the same `--tab '<tab>'` on multi-tab docs so edits target the right tab instead of the first tab):

- **Pin the header row** so it repeats across page breaks:
  `gog docs table-row pin-header <docId> --table 1 --rows 1 --tab '<tab>'`
- **Prevent ugly mid-row page splits:**
  `gog docs table-row style <docId> --table 1 --prevent-overflow --tab '<tab>'`
- **Style header or body cells** (keep multi-cell shading/padding/borders separate from text-style flags like `--bold`, which `cell-style` only allows on a single cell):
  ```bash
  gog docs cell-style <docId> --table-index 1 --row 1 --col 1 --col-span 3 --tab '<tab>' \
    --background-color '#F3F4F6' --padding-all 6pt --border-all '0.75pt,#D0D7DE,SOLID'
  gog docs cell-style <docId> --table-index 1 --row 1 --col 1 --tab '<tab>' --bold
  ```
  Repeat the single-cell `--bold` command for each header column (`--col 1`, `--col 2`, …).
- **Set column widths** (in points; letter page with 1in margins is 468pt wide):
  `gog docs table-column-width <docId> --table-index 1 --col 1 --width 120 --tab '<tab>'`
  (or `--evenly-distributed` without `--col` to equalize all columns).
- **Update one cell** (supports Markdown inline formatting):
  `gog docs cell-update <docId> --table-index 1 --row 2 --col 3 --tab '<tab>' --content '**Confirmed**' --format markdown`
- **Merge cells** (1-based `r1,c1:r2,c2`):
  `gog docs table-merge <docId> --table 1 --range '1,1:1,3' --tab '<tab>'`

## Page layout and batching

- Switch layout or tighten margins per tab (pass `--tab '<tab>'` on multi-tab docs; omitting it targets the default tab):
  `gog docs page-layout <docId> --layout pageless --tab '<tab>'`
  or `gog docs page-layout <docId> --layout pages --margin-left 0.75in --margin-right 0.75in --margin-top 0.75in --margin-bottom 0.75in --tab '<tab>'`
- When applying several styling or structural updates at once, group them into one atomic `gog batch` (batching lives under top-level `batch`, not under `docs`). Read `batch_id` from `gog batch begin` output and pass it to `--batch`:

  ```bash
  BATCH_ID=$(gog batch begin --doc <docId> --name 'table-polish' | node -e 'const d = JSON.parse(require("fs").readFileSync(0, "utf8")); process.stdout.write(d.batch_id ?? "");')
  gog docs cell-style <docId> --table-index 1 --row 1 --col 1 --col-span 3 --tab '<tab>' --background-color '#F3F4F6' --batch "$BATCH_ID"
  gog docs cell-style <docId> --table-index 1 --row 1 --col 1 --tab '<tab>' --bold --batch "$BATCH_ID"
  gog docs table-column-width <docId> --table-index 1 --col 1 --width 130 --tab '<tab>' --batch "$BATCH_ID"
  gog batch end "$BATCH_ID"
  ```

## Revise in place

- Rewrite your own doc while no one else has touched it:
  `gog docs write <docId> --replace --markdown --file /tmp/<draft>.md --check-orphans`
  `--check-orphans` stops before an open comment would lose the text it is attached to. On a document with tabs, always pass `--tab '<tab>'` so you replace only that tab instead of overwriting the whole file.
- Append a new section to a doc or tab:
  `gog docs write <docId> --append --markdown --tab '<tab>' --file /tmp/<section>.md`
- Once someone else has edited or commented, make surgical edits:
  `gog docs update <docId> --at '<exact text>' --text '<new text>'`, `gog docs find-replace <docId> '<old>' '<new>'`, or `gog docs sed <docId> 's/old/new/g'`. Use `gog docs structure <docId>` to inspect paragraph structure.

## Suggest and comment in documents that aren't yours

In a doc someone else owns, propose changes as suggestions unless they asked you to edit directly.

- **Propose a plain-text insertion as a suggestion:** read the document's `revisionId` FIRST with `gog docs info <docId>`, then locate the insertion index with `gog docs find-range <docId> '<exact text>'` (reading `info` first ensures a concurrent change in between rejects the stale revision instead of inserting at a shifted offset):
  `gog docs suggestions insert <docId> ' (confirmed)' --index 164 --revision '<revisionId>' --tab-id '<tabId>'`
  `gog docs suggestions insert` is insertion-only.
- **Propose a replacement (delete + insert) as a suggestion:** use `gog api call` with `writeMode: SUGGEST`, including `tabId` in each location when the doc has tabs:

  ```bash
  cat > /tmp/suggest.json <<'EOF'
  {
    "writeControl": { "writeMode": "SUGGEST" },
    "requests": [
      { "insertText": { "location": { "index": 164 }, "text": "by Friday 14 November" } },
      { "deleteContentRange": { "range": { "startIndex": 120, "endIndex": 164 } } }
    ]
  }
  EOF
  gog api call docs v1 docs.documents.batchUpdate --params '{"documentId":"<docId>"}' --body @/tmp/suggest.json --allow-write --force
  ```

- **Add an anchored comment** (requires edit access on the doc; `--assignee` emails the assignee):
  `gog docs comments add <docId> '<your comment>' --at '<exact text>' --tab '<tab>' --assignee <email>`
  Or by UTF-16 range: `--range '120:164'`. If you lack edit access (commenter-only), omit `--at`/`--range` to add a general comment and quote the passage you mean.
- **Read and manage conversations:** `gog docs comments list <docId> --locate`, `gog docs suggestions list <docId>`, `gog docs comments reply <docId> <commentId> '<reply>'`, and `gog docs comments resolve <docId> <commentId>`.

## Visual QA before sending

Export the whole doc to PDF and read every page (note: `--tab` export fails on this connection; always export the whole doc):

```bash
gog docs export <docId> --format pdf --out /tmp/<name>.pdf
```

Fix what looks wrong before sharing:

- **Table runs off the page or crushes columns:** set explicit widths with `gog docs table-column-width`, narrow page margins or switch to pageless with `gog docs page-layout`, or shorten column headers.
- **Unstyled table header or awkward row split across pages:** apply `gog docs cell-style` to row 1, `gog docs table-row pin-header --rows 1`, and `gog docs table-row style --prevent-overflow`.
- **Heading came through as plain text or raw markdown marks (`**`, `|`) remain:** fix with `gog docs format`, `gog docs find-replace`, or rewrite cleanly with `gog docs write --replace --markdown`.
