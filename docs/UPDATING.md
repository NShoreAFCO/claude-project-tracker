# Updating from the package (upstream)

Your repository has two kinds of files:

- **Core**: everything except `instance/`. It comes from the package and is updated by merging.
- **Instance**: `instance/` is yours. The package never contains this folder, so a merge can never conflict with it.

The one rule: **do not edit core files in your repository.** If core needs a fix, make it in the package (or send it there) and merge it back. Then updates stay a plain, conflict-free merge.

## One-time: add the package as "upstream"

A fork already has it. For a repository created from the template:

```powershell
git remote add upstream https://github.com/NShoreAFCO/claude-project-tracker.git
git fetch upstream
git merge upstream/main --allow-unrelated-histories -m "Track the package as upstream"
```

`--allow-unrelated-histories` is needed only this first time, because a template copy starts with its own history. If git reports conflicts in that first merge, take the package's version of every core file, since you have not changed core:

```powershell
git checkout --theirs -- . ':!instance'
git add -A
git commit -m "Track the package as upstream"
```

## Each update

```powershell
git fetch upstream
git merge upstream/main
npm install
npm test
npm run check
npm run db:migrate:remote
npm run deploy
git push
```

- `npm test` and `npm run check` must pass before you deploy. If `check` reports a missing theme token, the update added one: add it to `instance/theme.css` (the update notes and `docs/THEMING.md` name it).
- `npm run db:migrate:remote` applies new database migrations, if any. It is safe to run when there are none.
- The package runs the same `typecheck`, `test` and `check` steps in GitHub Actions (`.github/workflows/ci.yml`) on every pull request and on `main`. `.github/` is core: do not edit it in a deployment, and the denylist in `npm run check` applies to it.
- Release v0.3.0: migration 0007 (`npm run db:migrate:remote`); add the three `--underlay-*` theme tokens to `instance/theme.css`; re-run `npm run hook:install` on each machine; the gate lock now needs the gate to be reached (breaking, see `CHANGELOG.md`).
- Release v0.3.3: re-run `npm run hook:install` on each machine (hook time budget); no migration.
- Release v0.3.5: no migration; start a new Claude session afterwards (MCP tool definitions changed; no breaking change).
- Release v0.7.0: migration 0008 (inbox folder rules and two indexes, additive). Run `npm run backup`, then `npm run db:migrate:remote`, then `npm run deploy`. The new Worker needs the migration: deployed first, My work and the editors' inbox fail to load, and unmatched hook calls are retried later. No new theme tokens; no hook reinstall.
- Release v0.8.0: no migration; start a new Claude session afterwards. MCP results changed: `get_portfolio_summary` adds `health` per open project and `get_briefing` a health line, `list_persons` takes `project_id` (the people of one project), and the `get_guide structure` topic adds a rule on task descriptions. No breaking change.
- Release v0.9.0: migration 0009 (review fields and a check-back date on work packages, additive). Run `npm run backup`, then `npm run db:migrate:remote`, **before** `npm run deploy`: the new Worker writes the new columns, so deployed first, every new work package fails. Going back to the previous Worker needs the preparation below. New MCP tool `list_my_workpackages` (the signed-in person's open work packages) and new work package fields; MCP clients see them after a reconnect. No breaking change.
  - **Going back from v0.9.0 to v0.8.x.** The previous Worker runs on the new schema, but it knows neither the status `review` nor that review commands are internal. It would show stored commands to viewers, write them into delete and purge events, and write them into `snapshot/projects.json` of the audit export, where they stay in the Git history for good. An item in `review` at 0 % would count as not started (gate locks come back, its parent can go to `todo`), would not keep its project from closing and would appear in no count. So, **before** you deploy the previous Worker, run `npm run backup`, then set the items in review to `doing` and empty the commands (items in the trash included; `<database>` is your D1 database name):

    ```powershell
    node scripts/wrangler-env.mjs d1 execute <database> --remote --command "UPDATE workpackage SET status = 'doing', version = version + 1 WHERE status = 'review'"
    node scripts/wrangler-env.mjs d1 execute <database> --remote --command "UPDATE workpackage SET review_command = NULL, version = version + 1 WHERE review_command IS NOT NULL"
    ```

    Deploy the previous Worker right afterwards, and make sure nobody sets `review` or a command in between. These two statements leave no entry in the history; the commands remain in the backup, so keep it private.
- Release v0.12.0: migration 0010 (the person behind documents, revisions and deletions, additive). Run `npm run backup`, then `npm run db:migrate:remote`, **before** `npm run deploy`: the new Worker reads and writes the new columns, so deployed first, reading and writing documents, deleting, restoring and the trash fail. Older entries keep showing the client name. The audit export gets person ids; the heading of a section appended from now on names its author, and the export copies document text into Git, where such a name stays for good.
  - **Going back from v0.12.0 to the previous version.** No preparation is needed: the previous Worker runs on the new schema and shows the client names as before. But it does not touch the new columns, so a document it changes keeps the person of the earlier change. So clear the persons of everything written meanwhile, and run the statements right before you deploy v0.12.0 again: what the previous version writes after them is missed. `<time>` is just before you deployed the previous version, in UTC, for example `2027-01-31T14:00:00.000Z`; `<database>` is your D1 database name. Run the last statement for `project`, `workpackage`, `milestone`, `context_doc`, `person` and `risk`:

    ```powershell
    node scripts/wrangler-env.mjs d1 execute <database> --remote --command "UPDATE context_doc SET updated_by_person_id = NULL WHERE updated_at >= '<time>'"
    node scripts/wrangler-env.mjs d1 execute <database> --remote --command "UPDATE context_doc SET released_by_person_id = NULL WHERE released_at >= '<time>'"
    node scripts/wrangler-env.mjs d1 execute <database> --remote --command "UPDATE <table> SET deleted_by_person_id = NULL WHERE deleted_at IS NULL OR deleted_at >= '<time>'"
    ```

- Read `CHANGELOG.md` for anything else to do. Release R1 needs `policy.admins` in `instance/instance.config.json` (the admin email address or addresses, which must be among `deploy.allowedEmails`); until then `npm run setup:check` fails. Running `npm run setup` again asks for it.
- Release R5 enforces roles: viewers cannot write, and closing or reopening a project and verifying a `sign_off` need the `decider` role. Check the People view before you deploy and give the right people `decider`.
- Without a saved token file (`secrets/`), the scripts that call Cloudflare (`db:migrate:remote`, `deploy`, backup) use wrangler's own login: run `npx wrangler login` once (`npx wrangler whoami` shows the state). The account comes from the instance config. If neither a token nor a login exists, the message "run npm run setup first" appears.

## Sending a fix to the package

1. Fork the package repository (`gh repo fork NShoreAFCO/claude-project-tracker --clone`) if you don't have one.
2. Make the change there, with a test, and run `npm test` and `npm run check`. Keep your organisation's names out of core: the maintainers check pull requests for organisation names before merging.
3. Open a pull request against the package.

## For the package maintainers: bringing changes from a branded deployment

A deployment that follows the rule above has core files identical to the package. Changes made there in core can be brought over directly:

```powershell
# in the package repository
git remote add deployment https://github.com/<owner>/<deployment-repo>.git
git fetch deployment
git cherry-pick <commit>        # commits that only touch core
```

Commits that touch both core and `instance/` must be split first. Run `npm run check` before pushing; it fails if a deployment's name slipped into core.

## Efficiency upgrade (0.3.4 → 0.3.5 → 0.4.0)

Both versions make MCP results smaller. REST and the dashboard keep their output shapes (only some error message texts changed, see below, and the context bundle picks its documents as described in the CHANGELOG). Deploy as usual, then start a new Claude session so it sees the new tool definitions.

**0.3.5.** MCP results omit empty fields, `on_behalf_of` is no longer in the tool schemas (still accepted), and work packages can be addressed by `project_id` + `wp_code`. Nothing to do.

**0.4.0 (breaking for MCP clients).** No migration. Check these:

- Clients that read the result of a write (for example a field other than `id`, `code`, `version`, `status`, `progress`, `warnings` and server-set dates) must pass `return: "full"`.
- Clients that relied on `get_project` returning everything must pass `view: "full"`. `wp=<code>` now returns the work package plus a list of child rows (see `depth`).
- Clients that relied on `list_projects` returning every project must pass `status`. Work package counts need `counts: true`.
- `search` returns `{hits, more?}` instead of a bare list, and `list_risks` returns slim rows (pass `id` for one full risk).
- A 409 conflict reply carries only `version` and the fields you patched in `current`.
- `get_context_bundle` defaults to 12,000 bytes, newest documents first.
- Error message texts of `GATE_LOCKED`, `WP_DONE` and `SCHEDULE_STRICT` changed. The codes did not. Match on the code, not the text.
- Update saved prompts and agent instructions, for example a claude.ai project or a Copilot Studio agent, that start with `get_context_bundle` or end with `append_context` for the handover. Use `get_briefing` at the start and one `log_progress` with `handover_md` at the end. The text in [`docs/ai/claude-ai-project-instructions.md`](ai/claude-ai-project-instructions.md) is current.

## Reconstructing actual dates (one-off, after updating to 0.3.x)

Work packages created before the actual dates existed may lack `actual_start` / `actual_end`. `scripts/reconstruct-timeline.mjs` proposes them from the tracker's own history. It is a dry run unless you pass `--apply`.

The script reads and writes through `/api/*`, which takes only a person's login (editor or above), not the hook's service token. Log in with `cloudflared` and pass your own Access token (it expires; fetch a new one if the script reports a 302 or 401):

```powershell
$env:TRACKER_URL = "https://<your-tracker-host>"
cloudflared access login $env:TRACKER_URL
$env:TRACKER_ACCESS_TOKEN = cloudflared access token "-app=$env:TRACKER_URL"
```

Then, per project:

```powershell
node scripts/reconstruct-timeline.mjs --project <project-id>                      # table only
node scripts/reconstruct-timeline.mjs --project <project-id> --git <path-to-repo> # add commit dates of linked branches
node scripts/reconstruct-timeline.mjs --project <project-id> --apply              # write the changes
```

The table lists, per work package, the current and proposed start and end, and where each proposed value comes from. Check it before using `--apply`.

Start of a work package without one, first match wins: the earliest progress event (notes do not count), the opening of a gate that unlocks it (the latest such opening when several gates unlock it), the nearest ancestor's start, the project start date, the project creation date. A work package that is still `todo` gets no start; a `dropped` one only from its own events or commits. With `--git`, the first commit date on a linked branch replaces the gate, parent and project fallbacks and any later event date. The end is set for done work packages only: the date it was set to done, else the last commit, else the last progress event. The start is never later than the end. A gate counts as opening only if its latest decision is go. If `--git` is given and git fails (bad repository path, git missing, timeout), the script prints the error and exits with code 2 without proposing or writing anything.

`--apply` writes only the fields that change, as explicit sets through the REST API, and never overwrites an existing date. Exit codes: 0 success, 1 the tracker could not be read or a write failed, 2 bad usage or missing environment variables.
