# Google Sheets with gog

A tracker is the source of truth for a piece of work: keep it current, change the sheet first, then tell people. Others edit trackers too, so read the target range fresh right before writing.

## Create and structure a tracker

1. Create with named tabs in your home folder:
   `gog sheets create '<title>' --sheets 'Plan,Decisions' --parent "$GWS_EA_HOME_FOLDER_ID"`
2. Add or manage tabs later: `gog sheets add-tab <spreadsheetId> '<name>'`, `gog sheets rename-tab <spreadsheetId> '<old>' '<new>'`, `gog sheets duplicate-tab <spreadsheetId> '<source>' '<new>'`, `gog sheets delete-tab <spreadsheetId> '<name>'`.
3. Write the header row and initial rows:
   `gog sheets update <spreadsheetId> 'Plan!A1:E1' --values-json '[["Task","Owner","Due","Status","Notes"]]'`
   `gog sheets append <spreadsheetId> 'Plan!A:E' --values-json '[["Book venue","Sam","2026-11-10","Open","Waiting on quote"]]'`
4. Or create a structured native Sheets Table with typed columns:
   `gog sheets table create <spreadsheetId> 'Plan!A1:E20' --name 'Tasks' --columns-json '[{"columnName":"Task","columnType":"TEXT"},{"columnName":"Status","columnType":"DROPDOWN"}]'`
   and append to it with `gog sheets table append <spreadsheetId> <tableId> --values-json '<rows>'`.

## Safe updates on live trackers

- **Keyed updates without clobbering columns:** `gog sheets upsert <spreadsheetId> 'Plan!A1:E100' --key 'Task' --columns 'Status,Notes' --rows-json '<json>' --apply` (omit `--apply` first to preview).
- **Bulk diff + verify:** `gog sheets reconcile <spreadsheetId> --data-json @/tmp/updates.json --apply` (preview without `--apply`).
- **CSV/TSV import (pass a bounded range large enough for the data):** `gog sheets import <spreadsheetId> 'Plan!A1:E200' --file /tmp/data.csv --match-headers`.

## Polish so it reads cleanly

Apply these right after populating a new sheet. To group the batch-capable polish calls atomically, capture `batch_id` from `gog batch begin --spreadsheet <spreadsheetId>` (`BATCH_ID=$(gog batch begin --spreadsheet <spreadsheetId> --name 'sheet-polish' | node -e 'const d = JSON.parse(require("fs").readFileSync(0, "utf8")); process.stdout.write(d.batch_id ?? "");')`), pass `--batch "$BATCH_ID"` to each command below that supports it, and commit with `gog batch end "$BATCH_ID"` (run `sheets validation set` outside the batch—it does not take `--batch`):

- **Freeze the header row:** `gog sheets freeze <spreadsheetId> --sheet 'Plan' --rows 1`
- **Auto-fit column widths:** `gog sheets resize-columns <spreadsheetId> 'Plan!A:E' --auto` (or `--width 180`)
- **Format headers:** `gog sheets format <spreadsheetId> 'Plan!A1:E1' --format-json '{"textFormat":{"bold":true},"backgroundColor":{"red":0.94,"green":0.95,"blue":0.97}}'`
- **Number/date/currency formats:** `gog sheets number-format <spreadsheetId> 'Budget!C2:C50' --type CURRENCY --pattern '$#,##0.00'` (or `--type DATE --pattern 'yyyy-mm-dd'`, `--type PERCENT`)
- **Alternating row banding:** `gog sheets banding set <spreadsheetId> 'Plan!A1:E50'`
- **Dropdowns / data validation:** `gog sheets validation set <spreadsheetId> 'Plan!D2:D50' --type ONE_OF_LIST --value 'Open' --value 'In Progress' --value 'Done' --show-custom-ui --strict`
- **Conditional formatting:** `gog sheets conditional-format add <spreadsheetId> 'Plan!D2:D50' --type text-eq --expr 'Done' --format-json '{"backgroundColor":{"red":0.85,"green":0.95,"blue":0.87}}'`
- **Charts:** `gog sheets chart create <spreadsheetId> --sheet 'Summary' --anchor 'E2' --spec-json @/tmp/chart.json`

## Comments and visual QA

- Comments on sheets use Drive commands: `gog drive comments list <spreadsheetId>`, `gog drive comments reply <spreadsheetId> <commentId> '<reply>'`, `gog drive comments resolve <spreadsheetId> <commentId>`.
- Before sharing a deliverable sheet, export PDF (`gog sheets export <spreadsheetId> --format pdf --out /tmp/<name>.pdf`) and check for truncated columns, `#REF!`/`#VALUE!` errors, or unformatted numbers.
