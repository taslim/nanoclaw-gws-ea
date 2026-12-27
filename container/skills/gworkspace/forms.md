# Google Forms with gog

A form runs from building to close, and you own all of it.

## Build and publish

1. **Create and file it** (new forms start outside your home folder):
   ```bash
   gog forms create --title '<title>' --description '<what it is for>'
   gog drive move <formId> --parent "$GWS_EA_HOME_FOLDER_ID"
   ```
2. **Add questions** (types: `text`, `paragraph`, `radio`, `checkbox`, `dropdown`, `scale`, `date`, `time`):
   ```bash
   gog forms add-question <formId> --title 'Will you join us?' --type radio --option 'Yes' --option 'No' --required
   ```
   Repeat `--option` for each choice; use `--description` for help text, `--scale-low`/`--scale-high` for scales, and `gog forms update` to edit title/description. Batch multiple questions with `gog batch begin --form <formId>` → `--batch "$BATCH_ID"` → `gog batch end "$BATCH_ID"`.
3. **Publish and grant responder access:**
   ```bash
   gog forms publish <formId>
   ```
   Then grant responders Drive permissions with `"view": "published"`. Anyone with the link:
   ```bash
   gog api call drive v3 drive.permissions.create --params '{"fileId":"<formId>"}' --body '{"type":"anyone","role":"reader","view":"published"}' --allow-write --force
   ```
   For named people, use `"type":"user"` with their `"emailAddress"`, one call each. Google emails each of them unless you add `"sendNotificationEmail":false` to `--params`.
4. **Share the responder link:** read `responderUri` from `gog forms get <formId>`.

## Track responses and close

- Google doesn't email you responses, and you can't turn that on. While the form is open, keep it in the matter it serves (`ncl matters place <id> --file <formId>`), with the matter's next look set for when responses are worth reading, more often near the deadline.
- At each look, read every page of `gog forms responses list <formId>` (it defaults to 20 per page and returns `nextPageToken` when more remain—keep calling with `--page '<nextPageToken>'` until no token is returned) before updating any tracker sheet.
- When the deadline arrives or the job is done, close it:
  `gog forms publish <formId> --accepting-responses=false`
  Read every remaining response page one last time (`--page '<nextPageToken>'` until none remains), bring the sheet up to date, and close the matter if nothing else remains.

## Filling out someone else's form

The tools available to you can't submit answers to someone else's form. Say so as soon as a job needs it, and give the principal the form's questions with suggested answers ready for them to submit.
