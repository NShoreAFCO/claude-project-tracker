# Changelog

## v0.12.0 — 2027-01-02 (who wrote, released or deleted it)

**Migration 0010: run `npm run backup`, then `npm run db:migrate:remote`, before `npm run deploy`.** Deployed without it, documents, deleting, restoring and the trash fail. The list of MCP tools is unchanged. Reload open dashboard tabs afterwards. No breaking change, unless a client of yours reads the `by mcp:...` part of a document header (see "Good to know").

### Added
- Context documents, their revisions, releases and the trash name the person first and the client second: "Jane Doe · via Claude Code". Changes made in the dashboard show the person alone (#104, second part).
- The work package form has an optional code field, for example "WP3.2" or "T07". If another item in the project already has the code, a line below the field names it. Saving stays possible, but agents then need the id.
- REST: `created_by_person_name`, `updated_by_person_name` and `released_by_person_name` on documents, `changed_by_person_name` on revisions and `deleted_by_person_name` in the trash.

### Changed
- Agents see the person in the header above a document and in the heading of every section appended from now on: "Jane Doe via Claude Code".
- Lists to pick a work package from show its code before the title.
- If saving a form fails, the dialog scrolls to the error.
- `ws` is raised to 8.23.4 (`npm audit`, high). It is used for development and tests only.

### Good to know
- Older entries keep the client name; nothing is filled in afterwards.
- A client or script that reads `by mcp:...` from a document header or a section heading must adapt.
- The audit export gets person ids, not names, in its event lines, front matter and snapshot. The heading of a new section is part of the document text, so the name in it reaches the Git repository of the export and stays there.
- Going back to the previous version: see `docs/UPDATING.md`.

Upgrade: `git fetch upstream && git merge upstream/main`, then `npm install`, `npm test`, `npm run check`, `npm run backup`, `npm run db:migrate:remote`, `npm run deploy`.

## v0.11.1 — 2026-12-31 (who did it)

No migration when you come from v0.9.0 or later (from an older version, follow the v0.9.0 notes first: migration 0009). Deploy only. MCP unchanged. Reload open dashboard tabs afterwards. No breaking change.

### Changed
- The project history, the inbox and "Recently changed" in My work name the person first and the client second: "Jane Doe · via Claude Code". People who use the same MCP client can now be told apart, also in older entries that already have a person. Changes made in the dashboard show the person alone (#104, first part).
- Entries without a person keep the technical name, and the session hook, the webhook and the system stay recognisable.

### Good to know
- The person is the login. A person and an agent that share one login show the same name; only the client differs.
- Context documents, their revisions and the trash still show the client. That needs a migration and follows later (#104).

Upgrade: `git fetch upstream && git merge upstream/main`, then `npm install`, `npm test`, `npm run check`, `npm run deploy`. No migration from v0.9.0.

## v0.11.0 — 2026-12-27 (your steps in the status panel)

No migration when you come from v0.9.0 or later (from an older version, follow the v0.9.0 notes first: migration 0009). Deploy only. MCP unchanged. Reload open dashboard tabs afterwards. No breaking change.

### Added
- Project page: every entry under "Waiting on you" in the status panel has its next step as a link. "Check" opens the item's panel with the note on what to check, "Decide" opens the gate decision, "Ask again" opens the "New date" dialog. If you may not decide or edit, the step is plain text.

### Changed
- The status panel is one framed section with a coloured bar on top. Its four lists are boxes on a light ground, and "Waiting on you" stands out when something waits. Colours come from the theme.

Upgrade: `git fetch upstream && git merge upstream/main`, then `npm install`, `npm test`, `npm run check`, `npm run deploy`. No migration from v0.9.0.

## v0.10.1 — 2026-12-27 (views stay current under an open project)

No migration when you come from v0.9.0 or later (from an older version, follow the v0.9.0 notes first: migration 0009). Deploy only. Reload open dashboard tabs afterwards. No breaking change.

### Fixed
- My work and Deadlines no longer stay on "Loading ..." when you save something in a project opened from there. They show the current rows when you close the project.
- After such a save, My work keeps its project filter and the open saved view, the Gantt its project filter and switches, and the inbox its tab.
- An answer that arrives after you have moved on to another view no longer draws over it.
- Project page: a list in the status panel that was unfolded with "+n more" can be folded again with "Show less".

### Changed
- MCP guide (`get_guide`): agents set `human` on every new project management item, `false` when Claude does the work.

Upgrade: `git fetch upstream && git merge upstream/main`, then `npm install`, `npm test`, `npm run check`, `npm run deploy`. No migration from v0.9.0.

## v0.10.0 — 2026-12-26 (where the project stands)

No migration when you come from v0.9.0 (from an older version, follow the v0.9.0 notes first: migration 0009). Deploy only. MCP unchanged. Reload open dashboard tabs afterwards. No breaking change.

### Added
- Project page: a status panel above the tree with the health and its full reason, the progress bar, and four short lists: Now, Waiting on you, Next, Finished lately. An entry jumps to its row in the tree.
- Progress bars carry a thin mark for where the plan should be today. The tooltip names both values and how the progress is calculated.
- The tree marks the rows with your work with a dot, and folded parents above them with a ring.
- The Gantt hides dropped items. "Show dropped" brings them back and is kept in the address.
- `GET /api/projects` returns `last_work` and `progress_plan`; `GET /api/projects/:id` returns `progress_plan` and `my_review_ids`, the reviews that wait for the caller.

### Changed
- The dashboard opens as a list if you never chose a view. A stored choice stays.
- The list is flat, with the category in the row. List and cards put projects with work in the last 7 days first, then late ones, then the rest by title.
- The list shows the health reason in full and the work package counts in words. "Waiting" includes blocked items.
- My work uses two columns of independent height on wide screens, without empty space between sections. Long lists show 7 rows and "Show all".
- Project page: origin, repository, command, folder, tags and baseline are under Details.
- Quieter rows in the tree: Edit and the menu show on hover, focus and touch; "0 docs" is gone; the baseline shows only after a date has moved. To add a document to an item without any, use the picker in the Context tab.

Upgrade: `git fetch upstream && git merge upstream/main`, then `npm install`, `npm test`, `npm run check`, `npm run deploy`. No migration from v0.9.0.

## v0.9.0 — 2026-12-24 (my tasks: review, check-back dates, new dates)

**Migration 0009: run `npm run backup`, then `npm run db:migrate:remote`, before `npm run deploy`.** Deployed without it, every new work package fails. One new MCP tool and new work package fields: reconnect MCP clients afterwards and reload open dashboard tabs. No breaking change.

### Added
- Status "Needs review" (`review`): the work is finished and a person has to check it. It takes a note on what to check, an optional command to copy and a reviewer. The reviewer marks the item complete or sends it back with a comment. The comment is shown in the item's panel until the next review, and stays in the history.
- Waiting work can have a check-back date (`waiting_until`). Until that day it is paused and does not count as late.
- My work has new sections: Waiting for your check, Decisions, Ask again, Do next, Needs a new date, Later and waiting, Recently changed.
- New date: moves an item and, if you want, the work that depends on it, after a preview of what moves, what doesn't and why.
- MCP tool `list_my_workpackages`: the signed-in person's open work packages in one call (#98). There are now 32 tools.
- `upsert_workpackage` and `apply_changes` take `reviewer`, `review_check_md`, `review_command` and `waiting_until`.
- New REST routes: `GET /api/workpackages/reviews`, `POST /api/workpackages/:id/send-back`, `POST /api/workpackages/:id/reschedule`. `GET /api/projects/:id` returns `sent_back`, the open review comments.
- New refusals (409): `REVIEW_NEEDS_OPEN`, `NOT_IN_REVIEW`, `WP_NOT_OPEN`. A review without a note is refused with 400 (`REVIEW_NOTE_MISSING`). New warning: `REVIEWER_MISSING`.

### Changed
- My work shows your own work and unassigned work in your projects by default. An earlier choice of scope is not carried over.
- Owners and sponsors given as initials are matched to people. When nobody or more than one person fits, the write returns the warning `OWNER_NOT_FOUND` or `OWNER_AMBIGUOUS`. A newly entered short text that is someone's initials, such as "IT", becomes that person. Text owners already stored stay as they are.
- `wp_counts` has `in_review`, and project cards show five counts.

### Fixed
- Moving work packages to a follow-up project applies in full or not at all. Before, a refused move by an agent could leave a parent with a wrong status.
- A version conflict on a work package with a code offers to reload or overwrite again.

### Good to know
- `review_command` is only shown and copied, never run. Viewers don't see it, and events, reports and the snapshot export leave it out.
- Going back to v0.8.x needs preparation: see `docs/UPDATING.md`.

Upgrade: `git fetch upstream && git merge upstream/main`, then `npm install`, `npm test`, `npm run check`, `npm run backup`, `npm run db:migrate:remote`, `npm run deploy`.

## v0.8.4 — 2026-12-24 (dependency security update)

Security update of dependencies. No code, schema or MCP changes. No migration. `npm audit` reports 0 vulnerabilities (was 2: 1 critical, 1 low).

- New override `vite` ^8.3.7 (8.3.4 → 8.4.6): fixes the critical advisory GHSA-p4f5-76q4-ffq7 (remote code execution through a Vite dev server that is exposed to the network). `vite` comes in through `vitest` and `agents`. This project does not start a network-exposed Vite dev server; `npm run dev` uses `wrangler dev`.
- Override `hono` raised from ^4.13.16 to ^4.13.26 (4.13.23 → 4.13.28): fixes the low advisory GHSA-fchq-xxfc-3c5m in the AWS Lambda adapters, which this project does not use.

Upgrade: `git fetch upstream && git merge upstream/main`, then `npm install`, `npm test`, `npm run check`, `npm run deploy`. No migration.

## v0.8.3 — 2026-12-24 (parent rules, login lifetime)

No migration. Deploy only. No MCP tool added or removed, but writes on work packages with sub-work packages follow new rules, with new refusals (409) and warnings, listed below.

### Changed
- A parent's status follows its sub-work packages. A `todo` or `doing` parent is `doing` while at least one sub-work package is started (doing, done or with progress), else `todo`, up the whole chain. Setting the other value on a parent stores the calculated one and returns the warning `PARENT_STATUS`. `blocked`, `waiting`, `done` and `dropped` parents are left alone.
- A parent's progress is calculated only. Logging or setting progress on a work package that has sub-work packages is refused (`PARENT_PROGRESS`), as is logging progress on a dropped one (`WP_DROPPED`). Notes, logs without progress and effort stay possible.
- Dropping a work package drops the open work below it with the same reason (warning `CHILDREN_DROPPED`). Done and already dropped sub-work packages stay as they are.
- Reactivating a work package reopens its closed parents (warning `PARENT_REOPENED`); its siblings and children stay as they are.
- Gate locks: started work cannot come back below a gate lock by un-dropping, restoring or reopening (`GATE_LOCKED`). When a parent is reopened but stays locked, the write returns the warning `PARENT_GATE_LOCKED`. A parent that is `doing` only because of overridden work below it still counts as not started, so the lock on its other sub-work packages stays.

### Fixed
- MCP logins no longer end 30 days after login however often they are used. A login now ends only after 30 days without use (#95).
- A done work package no longer hides open work below it (#92). The dashboard keeps it unfolded like any other parent and shows "Done, but has open work". Mark complete is not offered while open work is below.
- A work package can no longer be set to done while a sub-work package is open (`OPEN_SUBWPS`). Adding or moving open work below a done one reopens it (`PARENT_REOPENED`); below a dropped one it is refused (`PARENT_DROPPED`).
- `docs/INSTALL.md`: two new troubleshooting rows for MCP logins.

### Good to know
- Existing data is not repaired. A parent whose stored status disagrees with its sub-work packages keeps it until the next change below it. If work below it had already started, that change can also end an old gate lock.
- A gate added after a sub-work package has really started does not lock that sub-work package's parent.

Upgrade: `git fetch upstream && git merge upstream/main`, then `npm install`, `npm test`, `npm run check`, `npm run deploy`. No migration.

## v0.8.2 — 2026-12-06 (version in the sidebar)

No migration. Deploy only. MCP unchanged.

### Added
- The sidebar shows the running tracker version under Log out ("Tracker Version: 0.8.2"; German "Tracker-Version: …"), also on localhost where Log out is hidden.
- `GET /api/whoami` returns `version` (from `package.json`).

Upgrade: `git fetch upstream && git merge upstream/main`, then `npm install`, `npm test`, `npm run check`, `npm run deploy`. No migration.

## v0.8.1 — 2026-12-06 (dependency security update)

Security update of dependencies and CI actions. No code, schema or MCP changes. No migration. `npm audit` reports 0 vulnerabilities (was 7: 1 critical, 4 high, 2 moderate).

- `wrangler` 4.157.0 → 4.171.0, `@cloudflare/vitest-plugin` 1.5.1 → 1.10.3, `@cloudflare/workers-types` 5.20261103.1 → 5.20261203.1. Fixes the `ws` advisory (memory exhaustion via pong responses) that came in through `miniflare`. These are development and deploy tools; the deployed Worker is not affected.
- New `overrides` in `package.json` set minimum versions for packages that come in through `agents` → `@modelcontextprotocol/sdk` / `client`: `hono` ^4.13.16 (now 4.13.23), `@hono/node-server` ^2.1.6 (now 2.1.11), `cross-spawn` ^7.1.1 (now 7.1.2, the critical Windows command-injection advisories). `ws` ^8.22.3 keeps the `miniflare` fix in place. The Worker does not import `hono` or `cross-spawn` itself.
- `allowScripts` approves `workerd@1.20261201.1` instead of `1.20261103.1`.
- CI: `actions/checkout` v4 → v7 and `actions/setup-node` v4 → v7, which run on Node 24 (GitHub deprecated the Node 20 action runtime). The project already built and tested on Node 24; only the actions' own runtime changes.

Upgrade: `git fetch upstream && git merge upstream/main`, then `npm install`, `npm test`, `npm run check`, `npm run deploy`. No migration.

## v0.8.0 — 2026-12-06 (navigation, task detail, MCP follow-ups)

No migration. Deploy only. MCP results changed (no tool added or removed): project health in `get_portfolio_summary` and a health line in `get_briefing`; `list_persons` takes `project_id`; the `get_guide` topic `structure` asks for a short `description_md` on new tasks; `apply_changes` returns a `NO_DESCRIPTION` warning for new tasks without one (never a refusal; it is always kept when the schedule warnings reach the cap of 50). Result sizes stay within the planned growth; the largest change is +388 characters in the `structure` guide topic.

### Added
- Links from My work, Deadlines and search open the project at the work package: the row unfolds, scrolls into view and is highlighted. Deep links look like `#/p/<project id>?wp=<work package id>` (a unique code typed by hand works too).
- Project view: an "In progress" filter and a free-text filter for the work package tree.
- Task detail opens in a pop-out panel from the task name, with its description and documents; the overview keeps the title only.
- A finished item that you cannot mark done says who can ("Waits for … to mark it done"), and a lock inherited from a gate names the gate.
- My work: a "Ready to close" section with the finished work packages you may close now, and a Mark complete button on each.
- People: a filter by project in the People view, and person pickers that group the project's people first.
- New REST routes: `GET /api/workpackages/ready` (optional `assigned_only`, `project_id`); `GET /api/persons` takes `project_id`; `GET /api/portfolio/summary` carries a `health` field per project.
- `docs/ai/ORCHESTRATED-RUNS.md`: how a run of an orchestrator such as NestOr keeps the tracker current. A `Tracker:` line per brief, a closing step ready to paste under `## Closing steps` in the project's `orchestration/rules.md` (`get_project`, at most one `apply_changes`, then one `log_progress` last, since a progress log on a done work package is refused), a mid-tier model for the step, and the allow rules for the three tools. Linked from `docs/INSTALL.md` and `docs/ai/PROJECT-STRUCTURE.md`.
- `get_guide context` gains one line that points to it.

## v0.7.1 — 2026-11-25 (inbox and My work fixes)

No breaking change. No migration. Deploy only. MCP keeps its tool and output shapes.

### Fixed
- Inbox ("To review", "Dismissed") and Folder rules: long folder paths, session ids and URLs now break inside the description, so the table no longer grows wider than the page and the row actions (project choice, Assign, Dismiss) stay visible, also in Firefox. The actions column has a header, and Time and By no longer break mid-word. On narrow screens the rows stack, with the actions under the description.
- My work, "Recently changed": the rows the Claude Code session hook logs on a project ("Claude Code session ended …") are left out, so they no longer push real changes out of the list. The project log and the inbox still show them.
- The test suite passes on an instance whose dashboard locale is not English: tests now always start in English.

## v0.7.0 — 2026-11-25 (workflow)

**Migration 0008 (additive): back up D1, run `npm run db:migrate:remote`, then deploy.** Run the migration before the Worker deploy: the new Worker needs the `inbox_rule` table and the `event_ts` index (My work, unmatched hook events with a folder and the inbox rules fail without them). The migration only adds a table and indexes, so the previous Worker keeps working on the migrated database. MCP keeps its tool and output shapes; the new routes are REST only.

### Added
- Inbox triage: a "To review" tab and a "Dismissed" tab. Events can be dismissed and restored one by one or in bulk (a checkbox per row, select all, "Dismiss selected" and "Restore selected").
- Folder rules for Claude Code hook events: "Ignore events from this folder" or "Always assign this folder to a project". A rule covers the folder and everything below it, can also move the events already in the inbox, and is listed and deleted in a "Folder rules" section under the inbox. A real project match always wins over a rule.
- The inbox badge counts only the events still to review, with no cap.
- The My work page (`#/work`): Decisions waiting on me, Overdue, Due in 14 days, Waiting or blocked, and Recently changed (changes by others in the last 7 days on your work packages, gates and projects). A scope toggle ("Assigned to me" or "Mine and unassigned in my projects", remembered per browser) and a project filter. Saved views sit in a strip above the sections and are managed in a "Manage views" panel on the same page; `#/work?view=<id>` opens one.
- A visible "Log progress" button on each open leaf row in the project dialog, pre-filled with the current progress.
- A visible "Mark complete" button on a work package at 100 %, and a "Record decision" button first on a reached gate that waits for its decision.
- New REST routes: `GET /api/inbox?state=open|dismissed&limit=`, `GET /api/inbox/count`, `POST /api/inbox/dismiss`, `POST /api/inbox/restore`, `GET /api/inbox/rules`, `POST /api/inbox/rules`, `DELETE /api/inbox/rules/:id`, `GET /api/me/recent`. Listing and changing folder rules needs write access. Details in `docs/SPEC.md`.

### Changed
- My work replaces My dashboard and My work packages in the sidebar; `#/my` and `#/mine` now open `#/work`. Deadlines stays.
- In the project dialog, done top-level work packages stay in the tree with their milestones; only their sub-packages fold away, and a "n done · Show/Hide" button in the toolbar shows them.
- Milestone and gate rows line up with the work package rows.

### Fixed
- Row "⋯" menus stay on screen and are no longer cut off by the dialog edge.

## v0.6.1 — 2026-11-24 (tree guide fix)

No breaking change. No migration. Deploy only.

### Fixed
- In the project dialog, the tree indent guides no longer cross the details (dates, progress, dependencies, actions) of sub-package and task rows, also on narrow screens.
- Dependency lists in the project dialog read "WP1, WP2" instead of "WP1 , WP2".

## v0.6.0 — 2026-11-24 (layout and visual hierarchy)

No breaking change. No migration. Deploy only. The changes are in the dashboard and in REST project cards and detail; MCP keeps its tool and output shapes.

### Added
- A health chip on every active or on-hold project card and in the project dialog heading: On track, At risk, Late, Stalled or On hold, with a short line saying why. The dashboard can filter projects by health, and the filter is kept in the URL (`health`).
- REST project cards and project detail carry `health` (`{ state, reasons }`, or `null` for projects that are neither active nor on hold); MCP results carry no health. The rules and their order are in `docs/SPEC.md`.
- Two policy settings for health: `health_wp_late_days` (default 7) is how far an open work package may run past its end date before the project is at risk; `health_gate_soon_days` (default 2) is how close to its due date a reached gate without a decision may get. "Stalled" follows the existing `stale_days`, so the Stale tile and the chip agree.
- A compact list view of projects next to the cards, with a toggle that each person's browser remembers.
- Dependency links in the project dialog: a predecessor is a link that unfolds the tree down to it.
- In the Gantt chart, the project title links to its project dialog; clicking the rest of the row still folds it.
- Optional theme tokens `--tier-band`, `--tier-rule`, `--tier-guide` for the work package tree and `--health-on-track`, `--health-at-risk`, `--health-late`, `--health-stalled`, `--health-on-hold` for the health chip. Each falls back to an existing token (see `docs/CUSTOMISING.md`).

### Changed
- Project cards open with the health chip and title, with the reason line under them and a clearer type scale; the card grid is wider.
- The project dialog tells work packages, sub-packages and tasks apart (header band, indent guides, rules), lists them in code order, folds done work packages, keeps one action per row and shows milestones and gates as slim rows.
- Gantt defaults: top-level work packages only, completed projects hidden, neutral progress fill, the same tier look and code order as the dialog.
- The Gantt critical path is a dark line under the bar with dark dependency arrows, and late keeps its red outline, so a bar that is both late and critical shows both. The legend matches.

### Fixed
- The sidebar Dashboard entry clears the category filter and shows all categories again.
- An edit in a project dialog opened from the Gantt, Deadlines or another view now redraws that view underneath instead of the project grid.
- Keyboard focus stays on the fold toggle in the project dialog after folding.

## v0.5.0 — 2026-11-23 (signals and order)

No breaking change. No migration. Deploy only. Most changes are in the dashboard; MCP and REST keep their tool and output shapes.

### Added
- An "Overdue · n d" chip wherever a late date shows: active project target dates, next milestones on project cards, work package and milestone rows in a project, Deadlines, My work packages and My dashboard. Something is late when its date has passed and it is not done, dropped or reached. Late Gantt bars and milestones get a red outline, and the Gantt legend explains both.
- The optional theme token `--status-late` sets the colour of the late chip and outlines. Without it they use `--status-blocked` (see `docs/THEMING.md`).
- The dashboard URL keeps the grid filters and the active tile (`attention`, `cat`, `status`, `completed`, `tags`, `owner`), so a filtered view can be reloaded, bookmarked and shared. Closing a project returns to the view it was opened from.
- `app.name` in the instance config may be a text per language (for example `{"en": "…", "de": "…"}`); the dashboard shows the one for the current language (see `docs/CUSTOMISING.md`).

### Changed
- Work packages are listed in code order (WP1, WP1.1, WP1.2, WP2, …) in the project view, the Gantt chart and the work package lists.
- Deadlines is split into Overdue, This week and Later, with a Today divider.
- Clearer labels: the attention tiles say what they count ("Projects with overdue milestones", "Blocked projects", …), and the labels for gates, progress and documents were reworded, in English and German.
- The project context tab is at `#/p/<id>/context` in every language. Old `…/kontext` links still open it and are rewritten to `…/context`.
- Dates in the dashboard use one formatter for the current language. Date fields show a YYYY-MM-DD hint where the browser has no date picker.
- `get_guide` topic `batch` adds a short "Fewer turns" section: independent writes go in one message as parallel calls, tracker tools are loaded in one tool search, and `expected_version` is passed only where two writers are likely.

### Fixed
- `GATE_LOCKED` for a dashboard person no longer includes the agent instructions (`record_gate_decision`, `log_progress` with `note: true`); agents still get them.
- Write acknowledgements now include `reached_at` when an `upsert_milestone` reaches the milestone on its own (all `requires` done).
- `get_guide` topic `context` no longer asks for `append_context` on `handover` after `log_progress`. One `log_progress` is the handover, with `handover_md` only where no session hook syncs `HANDOFF.md`, as the server instructions already say.
- `docs/ai/claude-ai-project-instructions.md`: pass `expected_version` only where another writer may change the same WP.

## v0.4.0 — 2026-11-16 (cheaper defaults, briefing, batch writes)

**Breaking for MCP clients.** No migration. Deploy, then start a new Claude session so it sees the new tool definitions. REST and the dashboard keep their output shapes. See `docs/UPDATING.md` for what to change in clients and saved prompts.

### Breaking (MCP only)

- `get_project` without `view` now returns the summary (it was the full view). Pass `view: "full"` for the old shape. The full view keeps the newest 20 branches and context index rows, with `branches_total` / `context_total` when cut.
- `get_project` with `wp=<code or id>` returns `{project, workpackage, children}`: the work package without its subtree plus outline rows for its children (`depth` 1–5, default 1; `status` filters them).
- `get_context_bundle` defaults to `max_bytes` 12,000 (was 60,000) and lists unpinned documents newest first. The bundle stays within `max_bytes`; what does not fit is listed, ending in "… and N more (use list_context)". The REST default is unchanged (60,000), but the REST bundle uses the same selection: unpinned documents newest first, a document that does not fit is skipped, a large handover gives its last sections, and risks and gates count inside `max_bytes`. Its keys are unchanged.
- `list_projects` without `status` returns only active and on-hold projects; work package counts need `counts: true`.
- `search` returns `{hits, more?}` instead of a bare list (new `limit` 1–50, default 10, and `kind`).
- `list_risks` returns slim rows (id, project_id, type, title, score, status, owner, due); pass `id` for one risk in full.
- Writes return compact acknowledgements (`id`, `code`, `version`, `status`, `progress`, `warnings` when present, and server-set dates). Pass `return: "full"` for the row. Applies to `upsert_workpackage`, `log_progress`, `upsert_milestone`, `upsert_risk`, `update_project`, `create_project`, `link_branch`, `log_token_cost`, `set_scores`, `write_context` and `set_context_meta`.
- A 409 conflict reply on every tool carries only `version` and the patched fields in `current`.
- The message texts of `GATE_LOCKED`, `WP_DONE` and `SCHEDULE_STRICT` changed to say what to do next. The codes are unchanged. REST returns the same text.
- The server instructions are shorter (725 characters, 1,554 before). They no longer ask for the `append_context` handover step.

### Added

- `get_briefing`: one read-only call for the start of a session (header and counts, in-progress and blocked work, next milestone and undecided gate, last handover, context index), at most 4,000 characters.
- `log_progress` takes `handover_md`, `claude_tokens` and `copilot_prompts`, so progress, handover and token cost are written in one session-end call. Checks run before anything is written.
- `apply_changes`: up to 100 work package and milestone operations in one all-or-nothing call, with `@ref` references to earlier operations. Every single-tool rule runs per operation; errors carry `failed: {index, code}`.
- `get_guide(topic)`: structure, gates, verification, closing, risks, context, batch and index, each at most 2,500 characters.
- `read_context` takes `tail_sections`, `section`, `headings` and `max_bytes`. A cut result ends with "[cut at N bytes]"; the same marker is used in the briefing.
- The context bundle ends with "… and N more (use list_context)" when documents are left out.

### Changed

- Three tool descriptions were trimmed, `get_project` has a one-sentence description, and all descriptions are shorter. The rule text moved to `get_guide`; the safety sentences stay in the descriptions.
- The emitted tool schemas and descriptions were trimmed (shorter parameter descriptions, no repeated enums), and the details that mattered to clients were restored afterwards.
- Docs: README section "Using the tracker from Claude (v0.4)", upgrade note in `docs/UPDATING.md`, an `apply_changes` example in `docs/ai/PROJECT-STRUCTURE.md`, and updated claude.ai project instructions.

### Known limitation

- The `more` count of `search` understates the remainder when a kind has more than 100 matches.

### Sizes

Characters, v0.3.5 → v0.4.0 (on the size-budget test project): `tools/list` 38,489 → 28,436; `upsert_workpackage` definition 6,774 → 3,838; `upsert_workpackage` result 1,096 → 125; default `get_project` 74,803 → 1,521 (the full view keeps its shape, with branches and context index rows cut to the newest 20); default context bundle about 33,600 → 8,372. The `tools/list` and `upsert_workpackage` definition did not reach the 20,000 and 3,000 targets set for this release; the tool list also gained `get_briefing`, `apply_changes` and `get_guide`.

## v0.3.5 — 2026-11-15 (smaller MCP results and tool list)

No breaking change. No migration. Deploy only. Start a new Claude session afterwards so it sees the new tool definitions.

### Changed (what MCP clients notice)

- MCP results omit empty fields (null, empty strings, empty lists), so every result is smaller. The REST API and the dashboard are not affected.
- `on_behalf_of` is no longer in the tool schemas, which shortens the tool list. It is still accepted, so existing callers keep working.
- Work packages can be addressed by `project_id` + `wp_code` (for example `WP3.2`) instead of the id in four tools: `upsert_workpackage`, `log_progress`, `link_branch` and `log_token_cost`.
- The MCP server reports its real package version instead of a fixed one.

### Sizes

Characters, before → after: `tools/list` 46,705 → 38,489; `upsert_workpackage` result 1,612 → 1,096; `get_project` full view 120,914 → 74,803 (on the same large project).

## v0.3.4 — 2026-11-05 (cheaper get_project reads)

No migration. Deploy only. Start a new Claude session afterwards so it sees the new tool parameters.

### Added

- MCP `get_project` takes optional `view`, `status` and `wp` parameters, so agents can read less. Large projects returned 100–173k characters, mostly the work package tree.
  - `view=summary`: project header, progress, counts by status plus overdue, milestones, risk summary and context index, without the work package tree.
  - `view=outline`: one slim row per work package; `status` keeps only the listed statuses and works with this view only.
  - `wp=<code or id>`: one work package in full with its subtree. Takes precedence over `view`.
- The default stays `view=full`, with unchanged output. The REST API and the dashboard are not affected.

## v0.3.3 — 2026-11-04 (session hook timing and installer)

No migration. Deploy is optional (only the hook and the installer changed). Re-run `npm run hook:install` on each machine that uses the session hook.

### Fixed

- The session hook gave up after about 750 ms in total. A post through Cloudflare Access often takes 400–700 ms, so many session ends went into the pending file and only arrived with the next session end. The hook now takes `--budget-ms <n>` (default 900, which fits Claude Code's 1.5 s default for SessionEnd hooks). `npm run hook:install` sets `--budget-ms 4000` and `"timeout": 5` in `settings.json`, which raises Claude Code's limit for the hook.
- `npm run hook:install` stopped with "not set up yet" on deployments that were set up by hand, without `npm run setup`, because the hook token is not in the secrets store there. It now uses the existing `TRACKER_URL`, `TRACKER_CF_CLIENT_ID` and `TRACKER_CF_CLIENT_SECRET` user environment variables and never writes them. It refuses if `TRACKER_URL` points to another tracker.

## v0.3.2 — 2026-11-04 (dashboard list fixes)

No migration. Deploy only.

### Fixed

- Deadlines, My work packages and the my-dashboard open human tasks showed a work package's stored progress, so parents (stored 0) showed 0 % and parents whose children were all done stayed listed as open. They now show the effective progress as on the project page and leave such finished parents out. `GET /api/workpackages/upcoming` applies `limit` after that filter.
- My dashboard, my active projects: the Due column was always empty because it read `end_date`; it now shows the project's `target_date`.

## v0.3.1 — 2026-11-04 (log and date rules)

Read "Breaking" before you deploy. Migration 0007 is unchanged in name; if you have not applied it yet, apply this version of it. Details: `docs/SPEC.md` section 25 (log rules, schema).

### Added

- `log_progress` (MCP and REST) takes `note: true`: a note is stored as an event (action `note`), changes no status, dates, progress or effort, and is accepted on any work package (gate-locked, done, dropped and blocked ones included).
- REST `authorize_done: true`: a person in the dashboard with write access can log on a `done` work package; `actual_end` moves to the log date. MCP logins, service tokens and the system can never authorise.
- `scripts/reconstruct-timeline.mjs`: proposes `actual_start` / `actual_end` for existing work packages from the tracker's history and, with `--git`, the commit dates of linked branches. Dry run by default; `--apply` writes explicit dates with version checks. It runs as you, with your Access token (`TRACKER_ACCESS_TOKEN`, editor role or above); see `docs/UPDATING.md`.
- Session hook: a log the server refuses with 409 `GATE_LOCKED` or `WP_DONE` is retried once as a note; a log the server did not take (network error, timeout, 5xx, 408, 429, or Access refusing the token) is kept in `tracker-pending.json` in the hook's state folder (at most 50 entries) and resent later. Credentials in an https remote URL are no longer sent.

### Changed

- Version 0.3.1 (package and MCP server).
- A progress log on an unlocked `todo` work package sets `doing`; `blocked` and `waiting` keep their status. `actual_start` becomes the log date when it is empty. Planned dates never move from a log.
- Migration 0007 backfill: `actual_start` of started work packages (not `todo`) comes from the first start-type event (notes excluded), else the latest opening of a gate that unlocks it, else the nearest ancestor's start, the project start date, the project creation date; it is clamped to `actual_end`. Idempotent.
- A log no longer sets `actual_start` from an existing `actual_end`.

### Breaking

- **Progress logs on locked or done work packages are refused.** On a gate-locked work package every progress log (with or without `progress`) returns 409 `GATE_LOCKED` until the gate opens or a person overrides it in the dashboard. On a `done` work package it returns 409 `WP_DONE` unless authorised as above. Use `note: true` to record a note; open a new sub-work package for new work. Update agents and scripts that log to such work packages.
- Notes are stored as events with action `note`; reports that count events by action see a new value.

### Upgrade from v0.3.0

1. Back up first: `npm run backup`.
2. If migration 0007 is not applied yet: `npm run db:migrate:remote`. If it is, run `scripts/reconstruct-timeline.mjs` (dry run first) to fill missing actual dates.
3. Re-run `npm run hook:install` on every machine that uses the session hook.
4. Reconnect MCP clients (new `note` parameter).
5. Run `npm test` and `npm run check`, then deploy.

## v0.3.0 — 2026-11-04 (usability release)

Read "Breaking" and "Upgrade from v0.2.0" before you deploy. Details: `docs/SPEC.md` section 25.

### Added

- Migration 0007 (additive): work package `code`, `actual_start`, `actual_end`; project `local_host`; person `dashboard_prefs`.
- Work package codes (max 12 characters), shown before the title everywhere.
- Actual dates, set automatically on first start, progress or `log_progress`, and on done; settable explicitly.
- Project `local_host`: the session hook sends the host name; hidden from viewers.
- The hook also syncs `HANDOFF.md` (slug `handoff`, pinned) next to `session.md`; the old `context_file` still works.
- Gate lists: milestone reads carry `reached`, `requires_status`, `unlocks_status`; the decision dialog shows them with a warning for a gate not yet reached; bundle "Gates" lines show `reached: yes|no`.
- Project cards carry `current_gate`.
- My-dashboard API (`/api/persons/me/dashboard`, `human_only` and `project_id` on `mine`, `/api/workpackages/open`, `/api/gates/open`) and the `#/my` view with saved views.
- UI shell: home link, left sidebar with categories, logout link (hidden on localhost), drawer below 900 px.
- Grid: completed filter (hide / only / all), tag filter with AND, filters kept in `localStorage`, redesigned cards.
- Theme tokens `--underlay-wp`, `--underlay-milestone`, `--underlay-gate` (7:1 contrast checked).
- Project page: Gantt link, host in the scope line, milestones and gates inside the work package tree, larger chevrons, branches folded.
- Gantt: planned, actual, progress and overdue bars; milestones (`M<n>`) and gates (`G<n>`) on work package rows; codes in labels.
- MCP usage guide: server instructions, `docs/ai/PROJECT-STRUCTURE.md`, tool description hints.

### Changed

- Version 0.3.0 (package and MCP server).
- Gantt dependency arrows (toggle): predecessor to dependent work package, and required work package to the milestone or gate that needs it. A gate flag is drawn on every row it unlocks (each gets its arrows); a milestone diamond once, on the topmost row of its work packages.

### Known issues

- The Gantt chart is not adapted to narrow screens: on mobile only the left part of the timeline is visible.
- Opening the mobile drawer does not move or trap keyboard focus.
- A project whose category key is not in the instance categories does not appear in the grid.

### Breaking

- **Gate lock.** A work package stays locked until its gate is reached (all `requires` work packages done or dropped) and has a go or go_with_conditions decision. A decision recorded before the gate is reached no longer unlocks early. Gates without any non-dropped `requires` work package never reach; their work packages stay locked until an override. `policy.gates.require_decision=false` is unchanged. Check the live data for gates with a go decision that are not yet reached before you deploy.
- New theme tokens: `npm run check` fails until `instance/theme.css` defines the three `--underlay-*` tokens.

### Upgrade from v0.2.0

1. Back up first: `npm run backup`.
2. Before deploying, list gates with a go decision whose `requires` work packages are not all done or dropped; they will lock their work packages.
3. Apply migration 0007: `npm run db:migrate:remote` (additive).
4. Add `--underlay-wp`, `--underlay-milestone` and `--underlay-gate` to `instance/theme.css` (values in `instance.example/theme.css`, rules in `docs/THEMING.md`).
5. Re-run `npm run hook:install` on every machine that uses the session hook (host and `HANDOFF.md`).
6. Reconnect MCP clients (new instructions and descriptions).
7. Run `npm test` and `npm run check`, then deploy.

## v0.2.1 — 2026-11-03

Security update of dependencies. No code, schema or config changes; `npm audit` reports 0 vulnerabilities.

- `wrangler` 4.151.3 → 4.157.0, `@cloudflare/vitest-plugin` 1.4.6 → 1.5.1, `@cloudflare/workers-types` 5.20261019.1 → 5.20261103.1. Fixes the `undici` advisories (via `miniflare`) and the nested `zod` advisory. These are development and deploy tools; the deployed Worker is not affected.
- `body-parser` 2.3.0 → 2.4.0 (lockfile only, via `@modelcontextprotocol/sdk` → `express`). The Worker does not import `express`.
- `allowScripts` approves `workerd@1.20261103.1`.

Upgrade: `git fetch upstream && git merge upstream/main`, then `npm install`, `npm test`, `npm run check`, `npm run deploy`. No migration.

## v0.2.0 — 2026-10-26

v0.2.0 bundles the conformity releases R1 to R5 below plus the fixes from the final review. Read "Breaking" and "Upgrade from v0.1.0" before you deploy.

### Fixed / changed in the final review

- Creating or reopening a work package is atomic against a concurrent close of the project: if the project was closed in between, nothing is written and the answer is 409 `PROJECT_CLOSED` (404 when the project is in the trash).
- Admin bootstrap: a login whose email is in `policy.admins` becomes admin when no live (not deleted) admin exists, and a `person` update event records it. While an admin exists, a deliberate demotion stays.
- `get_context_bundle` has a "Gates" section: undecided gate milestones and gate-locked work packages (left out when there is nothing to list).
- Restoring an open work package (or a sub-work-package restored with it) into a `done` or `abandoned` project gives 409 `PROJECT_CLOSED`.
- Risk links into a work package or milestone in the trash read as empty (REST, MCP, reports) and come back when the item is restored. A risk with such a link stays editable.
- Work packages created by a `go_with_conditions` decision are linked to the gate milestone with the role `requires`, so a later `hold` does not lock them.
- Overdue checks (portfolio and project views) and the `verified_at` date check use the UTC date.
- The gate decision event carries `note_md`, `evidence`, `conditions` and `on_behalf`.
- Restore from the trash is an admin action, no longer an editor action (see Breaking). The R5 section below is corrected accordingly.
- The MCP server reports version 0.2.0.

### Breaking (all of v0.2.0)

From R1:

- `wp_counts` on project cards and `list_projects` is now `{open, in_progress, waiting_blocked, done}`. `open` counts leaf work packages with status `todo` only; `in_progress` is `doing`; `waiting_blocked` is `waiting` plus `blocked`; parent work packages and `dropped` are not counted. The old `started` alias is removed. Code that read `open` as "not done" must change.
- Closed (`done`/`abandoned`) projects refuse new open work packages (409 `PROJECT_CLOSED`); reopen the project first.
- `npm run setup:check` fails until `policy.admins` is set.

From R2:

- Gate decisions need a project decision maker (409 `DECISION_MAKER_MISSING`); once a gate exists the decision maker can be changed but not cleared (409 `DECISION_MAKER_REQUIRED`).
- Writes with unknown `depends_on` ids and dependency cycles are refused (400). Stored legacy values are kept and reported as `DEP_UNKNOWN`.

From R3:

- The card field `last_activity` means the last progress (`last_progress_at`), not the latest event.
- A project with open risks shows a derived `risk` score; the manual score applies again once none are open.

From R5:

- Viewers lose write access everywhere (403).
- Reopening a closed project needs a decider.
- Viewers no longer see `local_path`, `session_id` or `repo_url`.

New in the final review:

- Restore from the trash is admin-only: REST, MCP `restore_entity` and the dashboard. Service tokens never restore; the MCP login of an admin may. Editors, deciders, viewers and MCP logins of non-admins get 403, and the dashboard shows the Restore button to admins only.

### Also in this release

Earlier sections did not list these.

- Error codes `PARENT_DELETED` (restore while the parent is in the trash), `SLUG_TAKEN` (restore of a context document whose slug was reused) and `TARGET_CLOSED` (moving work packages into a closed project), all 409.
- A context document deleted on its own gives up its slug (renamed `<slug>~deleted-<time>`), so a new document can take it.
- The agent view of persons (service tokens and MCP) leaves out phone, contact note and deletion data; the audit export shows contact data changes only as `[changed]`.
- Changing a person's access role or a user's email, and deleting a user's person, are admin-only; agents never do them.

### Known limitations (planned for v0.2.x)

- The audit export has no snapshot tables for decisions, risks and baselines; decisions are in the events.
- Editing a risk in the dashboard while its linked work package or milestone is in the trash clears that link.
- The context bundle lists undecided gates even when `policy.gates.require_decision` is false.
- The `PROJECT_CLOSED` check on restore runs just before the write, not inside it.
- The role-bootstrap event is recorded with channel `dashboard` even when the trigger is an MCP login.

### Upgrade from v0.1.0

1. Back up first: `npm run backup`.
2. Apply the migrations 0003 to 0006: `npm run db:migrate:remote`. They are additive; the previous Worker version keeps running on them.
3. Review the new `policy` keys in `instance/instance.config.json` (defaults in `instance.example/`): `admins`, `default_role`, `locales`, `stale_days`, `schedule_strict_default`, `target_date_required_categories`, `gates.require_decision`, `retention_days`, `hide_empty_categories`, `report.paper`, `report.pdf`, `score_scales`.
4. Make sure `policy.admins` holds at least one email.
5. Assign the `decider` role in the People view to everyone who should close projects, decide gates or verify sign-offs.
6. Reconnect MCP clients: the tool list changed (28 tools).
7. Run `npm test` and `npm run check`, then deploy.

## R5

### Added

- Dashboard by role: one client helper (`public/js/access.js`, mirrors the server's minimum roles) hides or disables write, close, decide, sign_off and purge controls; the header shows your name, role and a language switch (`policy.locales`, saved to your profile, applied without a reload). Empty project categories hide or collapse per `policy.hide_empty_categories`; active projects without a target date in a `policy.target_date_required_categories` category get an amber hint. The public instance config now carries `policy.locales`, `hide_empty_categories` and `target_date_required_categories`.
- Role enforcement: every REST route and MCP tool maps to one action (`read | write | decide | close | verify_sign_off | manage_roles | purge | restore`) with a minimum role (viewer < editor < decider < admin); an unmapped route or tool answers 403. Service tokens act as editor and never decide, close, verify a `sign_off`, manage roles, purge or restore, even with `on_behalf_of`. MCP logins act with the person's role but never manage roles or purge. Roles are read on every request. The full matrix is in `docs/SPEC.md` section 24.
- Closing a project (`done`, `abandoned`) and reopening it need a decider. Recording, changing or lowering a `sign_off` verification needs a decider; `review`, `test` and `demo` verification need a person. Restore from the trash and purge are admin actions (restore was an editor action before v0.2.0). Viewers may edit only their own language, display name and phone (`PATCH /api/persons/me`). The Claude Code hook checks the user's role.
- Hygiene: a project in a `policy.target_date_required_categories` category needs a target date to become `active` (400); `create_project` without status then gives `idea` plus a warning. Project `language` is checked against `policy.locales`.
- The OAuth consent and error pages use the instance default language and the instance string overrides.
- Setup, backup and deploy scripts fall back to wrangler's own login (`wrangler login`) with the account from the instance config when no saved token file exists.

### Changed

- Viewers no longer see `local_path`, `session_id` or `repo_url` (REST and MCP); branch `repo` and `pr_url` stay visible.
- `GET /api/whoami` accepts GET only.

### Breaking

- Viewers lose write access everywhere (403).
- Reopening a closed project needs a decider.
- Viewers no longer see the internal fields above.

### Migration

- None. Update, run `npm test` and `npm run check`, then deploy. Review the People view before deploying: everyone who should close projects or verify sign-offs needs the `decider` role, and the default role is still `editor`.

## R4

### Added

- Acceptance: project `objectives_md`, `scope_in_md`, `scope_out_md`, `success_criteria_md` and `language`; work package `deliverable`, `acceptance_criteria_md`, `verification` (`none | review | test | demo | sign_off`), `verified_by` and `verified_at`.
- Verification: completing a work package with a verification method (status `done`, or `log_progress` reaching 100) needs a person as verifier. Dashboard users and MCP logins verify as themselves, service tokens need `on_behalf_of`; otherwise 409 `VERIFICATION_REQUIRED`. Agents may name only their own person, cannot change another person's verification (403) and can raise but never lower the method (403). Reopening clears the verification.
- Portfolio overview: `GET /api/portfolio/summary` (`by_status`, overdue milestones, gates awaiting decision, blocked, stale, missing target date, missing owner, schedule issues, open high risks, each with count and project ids), `GET /api/workpackages/upcoming` and `GET /api/workpackages/mine`.
- Reports: `GET /api/projects/:id/report?format=md|html|pdf` in the project's language (else the instance default), names only, no contact data. PDF is rendered by the Cloudflare Browser Rendering binding `BROWSER`; `policy.report.pdf: false` leaves the binding out, and the PDF route then answers 503. `policy.report.paper` (`a4` | `letter`) sets the paper size.
- Server-side texts (reports) can be overridden per language in `instance/strings.<locale>.json`.
- MCP tool: `get_portfolio_summary`, read-only (28 tools in total). `create_project`, `update_project` and `upsert_workpackage` take the new fields.

### Changed

- `log_progress` reaching 100 on a work package with a verification method records the verifier like a status change to done.

### Migration

- `0006_r4_acceptance.sql`, additive only; the previous Worker version keeps running on it, but until the new Worker is deployed it can set work packages done without a verifier. Run `npm run db:migrate:remote`, then deploy straight away.
- PDF reports: no setup step, the binding is part of the generated `wrangler.jsonc`. On the Workers Free plan Browser Rendering allows 10 minutes a day and one PDF every 10 seconds (503 with `Retry-After` beyond that). The real PDF render is not verified yet: open one report as PDF after the first deploy. To switch PDF off, set `policy.report.pdf` to `false` and deploy.

## R3

### Added

- Risk and nonconformity log: `type` `risk | issue | opportunity | nc`, probability and impact (1–5), derived score 1–25, owner, response, action, status; `nc_*` fields for type `nc` only (400 otherwise; changing the type away from `nc` clears them). MCP `upsert_risk` and `list_risks`, REST `/api/risks`. Risks go to the trash with their project. The context bundle has an "Open risks" section.
- Derived `risk` score: while open risks exist (not closed, not opportunities) it is round((highest score − 1) / 24 × 10) and marked `derived`; the manual score is the fallback. Cards add `risk_summary` {open, max_score, high_without_action}; scores of 15 or more without an action are a portfolio warning.
- Progress transparency: `progress_basis` {mode, done, total, weighted_percent, reason} on projects. Manual progress needs `progress_manual_reason` when switching to manual or changing the value. Work package `effort_planned_pd` and `effort_actual_pd` (person-days); `log_progress` takes `effort_pd`, which adds to the actual effort.
- Activity: `last_progress_at` and `last_changed_at` on projects and work packages, and a derived `stale` flag (active project, last progress more than `stale_days` UTC calendar days ago; `policy.stale_days`, overridable per project type).
- MCP tools: `upsert_risk`, `list_risks` (27 tools in total).

### Breaking

- The card field `last_activity` now means the last progress (`last_progress_at`), not the latest event.
- A project with open risks shows a derived `risk` score; the manual score applies again once none are open.

### Migration

- `0005_r3_risk_progress_activity.sql`, additive only; the previous Worker version keeps running on it. Existing rows are backfilled from `updated_at`. Run `npm run db:migrate:remote`, then deploy.
- Legacy manual-progress projects without a reason stay editable; a reason is asked for at the next change of the manual value.

## R2

### Added

- Schedule validation: write results carry `warnings` for `DEP_START_BEFORE_PRED_END`, `START_BEFORE_GATE`, `CHILD_OUTSIDE_PARENT`, `MILESTONE_BEFORE_REQUIRED_END` and `DEP_UNKNOWN` (unknown or legacy free-text `depends_on`). Equal dates are no conflict. New `depends_on` ids must be work packages of the project, and cycles are refused (400). Per-project `schedule_strict` (policy `schedule_strict_default`): a write that adds an issue fails with 409 `SCHEDULE_STRICT`; existing issues never block unrelated edits; racing schedule writes get 409 `SCHEDULE_CONFLICT`.
- Baselines: `create_baseline` (MCP) and `POST /api/projects/:id/baselines`. Project detail adds `baseline`, `baseline_start`, `baseline_end`, `slip_days` and `critical` (longest calendar-day path over `depends_on` and milestone requires/unlocks; none when the plan has a cycle).
- Gates: milestone `gate`, decisions `go | go_with_conditions | hold | stop` via `record_gate_decision` and `POST /api/milestones/:id/decisions`. The decider is always the calling person (service tokens are refused); a named decision maker decides alone (admins on their behalf, with a note), a free-text one needs a note. `go` and `go_with_conditions` take a baseline, each condition becomes a work package, `stop` puts the project on hold with a pending closure decision.
- Gate lock: work packages an undecided gate unlocks (and their sub-WPs) cannot be started, progressed or finished (409 `GATE_LOCKED`). A person overrides with a reason (`POST /api/workpackages/:id/gate-override`); agents never can.
- Dashboard: Gantt schedule issues, baseline bars and slip, critical path, gate decision dialog and override dialog.
- MCP tools: `create_baseline`, `record_gate_decision` (25 tools in total). `update_project` takes `schedule_strict`.

### Changed

- `log_progress` no longer auto-starts a gate-locked work package.
- Agents cannot clear a gate flag, drop work packages from an undecided gate, delete the gate, move a locked work package, or change the project's decision maker while a gate is undecided (409 `DECISION_MAKER_LOCKED` for the last).

### Breaking

- Gate decisions need a project decision maker (409 `DECISION_MAKER_MISSING`); once a gate exists the decision maker can be changed but not cleared (409 `DECISION_MAKER_REQUIRED`).
- Writes with unknown `depends_on` ids and dependency cycles are refused (400). Stored legacy values are kept and reported as `DEP_UNKNOWN`.

### Migration

- `0004_r2_schedule_gates.sql`, additive only; the previous Worker version keeps running on it. Run `npm run db:migrate:remote`, then deploy.
- Schedule issues are computed lazily: rows hold NULL until a project is first read (project detail or context bundle) after the deploy, which stores them.
- Optional: set `policy.schedule_strict_default` and `policy.gates.require_decision` in `instance/instance.config.json`.

## R1

### Added

- People: `person` records for users and stakeholders; every write records the human behind it (`person_id`, `on_behalf_of` for the Claude Code hook). Owner, sponsor and decision maker on projects; owner and priority stakeholders on work packages. Dashboard: People view and owner initials on cards.
- `policy` block in `instance.config.json` (admins, default role, locales, stale days, retention days, gates, report, score scales). Setup asks for the admin email(s).
- Status rules: `done` and `abandoned` need a closure note, `done` also needs lessons learned, and only `done` requires that no work package is open; `dropped` needs a reason; `blocked_by` references (`wp:`, `ms:`, `ext:`) with `blocked_since`; `waiting_reason`; auto-start of `todo` work packages on first progress; `stalled_blocked` and `closure_due` flags. Dashboard: closure dialog, Blocked and Waiting chips.
- `move_workpackages` (MCP and REST): moves open work packages to a follow-up project.
- Soft delete with a Trash view: restore, and admin purge after `policy.retention_days`. `GET /api/delete-preview` for confirmation texts.
- Context document status (`draft`, `released`, `obsolete`); bundles leave out obsolete documents unless asked.
- MCP tools: `list_persons`, `upsert_person`, `move_workpackages`, `restore_entity`, `set_context_meta` (23 tools in total).

### Changed

- `delete_entity` and `delete_context` move items to the trash instead of removing them; `delete_entity` also accepts kinds `context_doc` and `person`.
- An MCP login whose email is no longer allowed is refused (403) at once, not when the grant expires.
- New context documents are `released` by default.
- Create/update project results carry `warnings`. Without owner and status, `create_project` makes an `idea` with a warning; an explicit `active` without owner fails.

### Breaking

- `wp_counts` on project cards and `list_projects` now has `open` (todo only), `in_progress`, `waiting_blocked`, `done` (the old `started` alias is removed). Code that read `open` as "not done" must change.
- Closed (`done`/`abandoned`) projects refuse new open work packages (409 `PROJECT_CLOSED`); reopen the project first.
- `npm run setup:check` fails until `policy.admins` is set.

### Migration

- `0003_r1_people_status_trash.sql`, additive only (new tables and columns); the previous Worker version keeps running on it. Run `npm run db:migrate:remote`, then deploy.
- Maintainers: add `policy.admins` (an allowed email) to `instance/instance.config.json`, or rerun `npm run setup`. The admin role is given at a person's first sign-in only; for people who already signed in, an admin changes the role in the People view.
- Known limitation: a purged person's name disappears from older history.
