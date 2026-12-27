# Google Slides with gog

Every slide should make one clear point with room to breathe—prefer concise headlines, short bullets (3–5 max), and structured tables over walls of text.

## Create a deck

1. **From a template (preferred when the principal or org has one):**
   `gog slides create-from-template <templateId> '<title>' --replace 'event=Founders Dinner' --replace 'date=Nov 14' --parent "$GWS_EA_HOME_FOLDER_ID"`
   Use `--replacements /tmp/replacements.json` for many keys, or `--exact` for literal text instead of `{{key}}` placeholders.
2. **From Markdown notes:**
   `gog slides create-from-markdown '<title>' --content-file /tmp/<deck>.md --parent "$GWS_EA_HOME_FOLDER_ID"`
   Put speaker talking points under `## Notes` on each slide.
3. **Blank deck:** `gog slides create '<title>' --parent "$GWS_EA_HOME_FOLDER_ID"`.

## Inspect and edit slides

- List slides and inspect elements: `gog slides list-slides <presentationId>`, `gog slides read-slide <presentationId> <slideId>`.
- Manage slides: `gog slides add-slide`, `gog slides new-slide`, `gog slides duplicate-slide`, `gog slides move-slide`, `gog slides delete-slide`, `gog slides update-notes <presentationId> <slideId>`.
- Edit text & typography: `gog slides replace-text`, `gog slides insert-text`, `gog slides style-text <presentationId> <objectId> --range '0:40' --bold --size 18 --text-color '#111827'`, `gog slides paragraph-style <presentationId> <objectId> --align START --line-spacing 120`, `gog slides bullets <presentationId> <objectId> --range '0:40' --on`.
- Native tables on a slide:
  - Create: `gog slides table create <presentationId> <slideId> --rows 4 --cols 3`
  - Style cells (0-based `--row` and `--col`): `gog slides table cell style <presentationId> <tableObjectId> --row 0 --col 0 --fill-color '#F3F4F6' --bold`
  - Style borders (0-based `--row` and `--col`): `gog slides table border style <presentationId> <tableObjectId> --row 0 --col 0 --row-span 4 --col-span 3 --border-color '#D0D7DE' --weight 0.75`
- Shapes and images: `gog slides element create-shape <presentationId> <slideId> --type TEXT_BOX --x 40 --y 80 --width 300 --height 120`, `gog slides element style`, `gog slides insert-image`.
- Batch multi-element edits atomically with `gog batch begin --presentation <presentationId>` → `--batch "$BATCH_ID"` → `gog batch end "$BATCH_ID"`.

## Comments and visual QA

- Comments on decks use Drive commands: `gog drive comments list <presentationId>`, `gog drive comments reply`, `gog drive comments resolve`.
- Inspect rendered slides before sharing: export the whole deck (`gog slides export <presentationId> --format pdf --out /tmp/<name>.pdf`) or render individual slides (`gog slides thumbnail <presentationId> <slideId> --out /tmp/slide.png --size large`) and fix any overlapping text, clipped tables, or awkward wrapping.
