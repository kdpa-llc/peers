# Rooms design specification

**An answer changes the conversation. Only a new file version proves the note changed.** Keep the question, evidence and correction path close enough to use with one thumb.

This is the design behind the optional [Rooms](IMPLEMENTATION.md) client. Code comments cite its sections (SPEC §6 is section 6). It was written on 11 December 2026 as a proposal, so some passages describe intended behaviour or compare it with the original design. The [implementation guide](IMPLEMENTATION.md) says what ships today. Where they differ, the guide, the [accepted records](../../../adr/) and the [contracts](../../../specs/CONTRACT_TESTS.md) win.

Examples use the demo vault: Sam owns it, Jo is a member, and Website Relaunch, Q1 Tax Filing, Finances and Kitchen Renovation are demo agents.

## 1. What stays familiar

Peers opens a vault of ordinary Markdown and Org files. Each project can have an agent and a place to talk to it. The agent’s own Space, its working notes and original sources remain connected. Keep the [Soft crew](../../../adr/0009-redesign-soft-crew.md) faces, readable pages, one workspace, real file names and support for shared vaults. Preserve existing links, keyboard commands, comment tools, triggers, integrations and recovery.

An agent assignment can be a folder or a page. The [layout](../../../adr/0005-folder-agents-and-layouts.md) determines grouping, order, ownership, inbox, generated paths and sources. A PARA layout is one example. A vault can have different names or no such groups. An assignment guides work. It does not prevent an agent from seeing other vault material. Show an out-of-scope write for review.

**Proposed changes.** Put Files and Tasks one tap from Home. Label the plus by its actual outcome. Separate decisions from updates. Keep the current app available as a fallback for each trial.

| Place | Main action | What stays reachable |
| --- | --- | --- |
| Home | Settle one question, inspect a problem or continue reading | Direct link to the named project, other waiting work, replies, active runs, next task |
| Team | Find the right agent | State in words, assigned place, helpers, filters, archived agents, instructions, conversations and settings |
| Tasks | Complete, schedule or select | Dates, project filters, undated items, task details, source and bulk actions |
| Files | Browse without a query | Actual folder tree, configured inbox, current locations, file actions, retained deleted versions |
| New | Save a note, add tasks or ask an agent | One separate plus button, draft recovery and a named destination |
| Search | Find by name, body or command | Magnifier on each root, recent items, desktop command bar and existing hotkeys |
| Settings | Manage this account and device | Named initial on each root, usage, preferences and role-appropriate administration |

The phone root bar is **Home · Team · Tasks · Files** and a separate plus. Keep the location order stable. The magnifier moves to the top. Test its reach cost against the existing bottom Search. The Tasks badge, if shown, means overdue open items and says so in its accessible name. Display it only with an accurate total. A plus badge means unsent work in this session. Neither repeats the Home count. A user wanting another agent trades the old Home strip for one tap into Team. Test this cost before changing navigation.

## 2. Home, counted for this reader

The headline uses **items this viewer can act on**. One open choice and one review that Sam can reach in T3 give “2 decisions”. The unread Finances reply and working Kitchen Renovation stay visible. In the scripted demo, the same owner has no handoff. Show “1 decision” and leave the tax request under Waiting with an explanation. A confirmed reply clears the last actionable choice while keeping the wait in sight. For Jo, a member with no owner handoff, that same review belongs under “Waiting on an owner”. It does not inflate Jo’s decision count. If access or routing is unknown, explain the missing path and show the waiting state. Never imply there is an approval button in Peers.

### Classification

Use one permission-filtered record per actionable item. Derive Home, the review visit, the sidebar and the companion from the same current records. Keep an agent total separate. A single agent can have two open questions. Counts refer to distinct visible items, never to the number of components displaying them.

| Current `needs_you` input | Proposed destination | How it clears |
| --- | --- | --- |
| `asks` | Decisions if open and addressable. Otherwise inspect conversation. | Accepted answer, superseding message, archive or confirmed resolution |
| `waiting` | Eligible owner with a working handoff gets Review. Others see the dependency. Unclassified requests say “Waiting in T3”. | Refresh the thread. A specific outcome requires a matching request identity and result. |
| `replies` | Updates, by conversation and reply timestamp | That reader sees or marks the displayed reply read. A newer reply remains. |
| `failures` | Needs attention if recoverable, else informational run history | Inspect the failed run. Preserve current expiry rules. No implicit retry. |
| `notes` | Private unresolved comment or lost anchor for its author | Reattach, explicitly discard or resolve the original comment |
| `review` | Owner review of changed agent definition | The owner resolves it. Never enable a trigger by opening the item. |
| `invalid` | Owner repair of a layout or definition | A valid state replaces the invalid record |
| `lost` | Reconnect or review a missing assignment | A confirmed repair or removal |
| `outside_scope` | Review of a concrete file revision, with source changes first | Acknowledge only the displayed revision after inspection. Do not imply the contents were approved. |
| `spaces` | Inspect failed Space build and last working version, within role | Verified rebuild, repair or removal |

- Use stable identity from the backing object and version. Join repeated representations of the same event, such as a question in chat and Home. Keep unrelated events in one conversation distinct. A runtime wait never inherits an ordinary choice button. Unknown items must retain a safe route to details.
- With only questions and reviews, use “1 decision” or “N decisions”. With repairs, failed work or changed sources, use “1 needs attention” or “N need attention”. With none, use “No decisions waiting” and lead with what the user can resume. Never say all caught up when replies remain.
- The ordinary [Home payload](../../../../src/vault/app.ts) limits replies and unresolved notes to ten each and computes outside-scope items from at most 60 unseen files. A short list can be incomplete. Require viewer-scoped totals and continuation before promising exact totals or “Review all”. Until then use section names without totals, keep existing access to outstanding work and label partial groups explicitly. Do not reuse the owner’s private brief feed to fill a member’s list.
- Today [`needsCount` and `needsYouAgentCount`](../../../../web/lib/agents.ts) count different units. The former sums delivered entries, the latter counts non-archived agents asking, waiting, needing review or reporting an error. Comparing 3 items with 2 agents is not evidence of a counting defect. Name both units. Reconcile external badges separately.
- Start with a verified urgent source or configuration issue when present, otherwise an answerable question, then review items. Preserve existing stable order within a group. Pin the active item and focus during interaction. Show up to four additional rows, then Review all with a real continuation. Keep unread replies, active work and task access visible below. A working row opens the exact run with Stop in view.
- Preserve the [review visit](../../../adr/0031-needs-you-queue.md). Arrivals join after existing items. A current item settled elsewhere stays in its slot. Previous, Next, Leave pending and Finish are deliberate. No auto-advance. Show answered, read and still pending separately. A new arrival cannot change what Finish does. A new visit sees new work.

## 3. The decision and the evidence

1. **Name the agent.** The underlined or chevron-marked name opens the project. The character is decorative. The title asks a single concrete question. The one or two sentences below it name the consequence and any material uncertainty. Readers see “Maya hasn’t confirmed Tuesday” before either answer.
2. **Give evidence its own control.** “See 2 sources” expands in place and announces expanded state. A passage row names the document and the relevant fact. Show an exact quote only after checking a readable source and its anchor against the relevant version. A missing anchor can open a labelled file. A missing or restricted source offers a return path without protected metadata. Distinguish a direct quote, a summary and a proposal. Keep plain questions usable when no evidence link is available.
3. **Keep genuine alternatives equal.** Date choices share fill, outline, type and target size. The label names the action. “Propose Tue 9 Mar” sends those words to Website Relaunch. The helper names the recipient. It never emails Maya. The first option gets no default endorsement. Explain a recommendation in text when there is evidence for one. A single explicit command such as Save can use the strong filled style.
4. **Preserve answer text.** The [current parser](../../../../src/vault/messages.ts) recognises a valid final question with two or three distinct short choices. A pick sends that exact text as the next message. Today’s [scripted question](../../../../src/vault/conversations.ts) offers “Move QA to Tue 9 Mar”. Never relabel an existing choice while sending hidden text. Invalid blocks remain text. Free replies and the conversation stay available.
5. **Protect the tap.** Bind to agent, thread, open message and exact choice. Retain the current press guard and redraw hold, including the 500 ms rest on the relevant moving or opening controls. Capture the original target through release. A blur, cancelled press, pointer slide, changed answer or disappearing target cancels safely. A second tap can never advance, choose another item or fall through a dismissed surface. Keyboard users get the same protection without an arbitrary extra delay.

### Truth after the tap

| Evidence | Visible result | Safe next action |
| --- | --- | --- |
| Press accepted locally | “Sending answer…” with choice and recipient. Count unchanged. | Suppress repeat sends and cross-surface duplicates. |
| Conversation accepts the answer | “You proposed Tue 9 Mar” and “Answer sent to Website Relaunch. No edit confirmed yet.” | Decrement once. Open conversation. Leave the next controls away from the old target. |
| Definitive rejection before dispatch | “Answer not sent” with reason when known | Recheck this message. Offer review and a deliberate retry if still valid. |
| Lost acknowledgement or ambiguous result | Delivery unknown | Reconcile original request and message identities. Check status. No blind retry, timer or offline dispatch. |
| Answered elsewhere, superseded or permission lost | Already answered with a confirmed reply only. Otherwise question unavailable, “Question changed” or “Access changed” | Remove choices. Name another reply or person only when visible and verified. No private residue after revocation. |
| Agent replies without a verified change | Reply, with its actual words | Open the conversation. Leave the note unchanged in the UI. |
| A later file version exists | File, time, version comparison and known author | Review the specific revision. Attach a cause only if the run and write are linked. Otherwise “Launch plan changed”, with no causal claim. |
| Run fails, stops or changes several files | Last observed state and known affected paths | Check each outcome. A stop or failure cannot prove nothing was written. |

No five-second hold, unsend or general rollback. A correction is a follow-up message or anchored comment. If a version can safely be reversed, make that a separate action with a preview. Never call Stop an undo.

A dispatch conflict alone cannot prove another answer. The [existing handler](../../../../src/vault/conversations.ts) uses the same conflict for a missing, different or in-flight question. Reconcile the thread before choosing the words. Use “Question no longer available. Check the conversation.” if the outcome remains unknown.

**Approval boundary.** The [engine](../../../../src/vault/engine.ts) exposes waiting. The [chat menu](../../../../web/ui/menus.ts) can open a specific conversation in T3 for an eligible owner when the connection exists. In the staged connected-owner case, label this “Q1 Tax Filing · Needs you in T3”. The [scripted server](../../../../src/vault/server.ts) cannot issue that link. Today the waiting list exposes a thread and title, without a verified request kind, request ID or result. Review opens the explanation. Open in T3 leaves Peers. Recheck access on activation, preserve [the first-open warning](../../../../web/state.ts) and keep pairing material out of logs and durable history. T3 has a terminal and a separate session. Revoking a Peers device blocks new links but cannot sign an existing browser out of T3. Refresh the thread on return. Unless the exact request ID, kind and outcome are verified, report only the current thread state. A new wait on the same thread could be a different request. [In-app runtime answers](../../../adr/0012-answering-agent-requests.md) remain a separate, unproven proposal.

**Offline boundary.** An already loaded view can show its last checked time, keep navigation, mark stale data and let the reader consult already loaded excerpts. With no loaded data, explain how to reconnect. The [worker](../../../../web/sw.js) is not a vault cache. Never introduce persistent offline vault storage as part of this design. Preserve in-session wording through dismissal, identify the reload limit and revalidate viewer, target, versions and permission after reconnect. No queued approval, stop, new capture write or message send. Existing annotation draft recovery has its own contract. A disconnected device can still show previously loaded data until it learns about revocation. Recheck the session before resuming or refreshing content. On detected revocation clear content, drafts and routes scoped to that Peers session.

## 4. Capture, with an observable result

A round plus opens one sheet with **Note · Tasks · Ask**. Note is the initial global mode. A contextual Add task can enter Tasks with an explicit writable target. On desktop the same modes are reachable from New and the command bar. Preserve the entered text and show a review when switching operation, destination or recipient. Mode changes cannot submit. Keep the action above the keyboard. Close returns to the invoking screen and restores focus.

| Mode | What the reader sees before the last tap | Confirmation and recovery |
| --- | --- | --- |
| Note, folder | “New Markdown note” and exact filename, e.g. `Inbox/Paint samples.md`. Allow the name to be changed. | “Note saved” and Open note after a successful create. Never overwrite a collision. |
| Note, page | “Append one Org entry” and `Inbox.org`, or the corresponding Markdown operation. Preview the entry and file. | “Entry added to Inbox.org” and Open entry. Retain unrelated bytes. Never add a task keyword to an ordinary thought. |
| Tasks | Writable page, parent context, format, non-empty lines and count. Show any unsupported line. | “3 tasks added” with page, item list and link back to the source. Check all three after reload. |
| Ask | Named agent, existing or new conversation, any additional recipients and who can read it | Open the actual message or retain the failed draft. A sent question is never a file receipt. |

### File behaviour to specify before implementation

- A folder inbox can create a named file using the supported vault format. A page inbox appends an entry using the chosen page’s format. Display the actual operation and editable name or heading. No hidden truncation, silent filename invention, replacement of a matching heading, or substitution of another project. Retain ordinary line endings, delimiters, existing drawers, metadata, blank-line convention and trailing text.
- No inbox, no write access, an ambiguous page, a generated or protected target, an invalid name, or a deleted/moved destination requires an explicit new choice. Disambiguate identical filenames by parent or full path. Keep the draft. Re-evaluate write eligibility on the server. File creation and appending should need no model call. Existing file triggers can still run.
- For tasks, split non-empty lines for preview. Ignore blank separators. Preserve order, Unicode and the visible text. Show proposed stripping of a list marker or checkbox before saving. Treat indented, multiline or ambiguous structure as something to review rather than quietly changing its meaning. Support Keep as one or return to Note. Reject unsupported content with a line number and retain the whole draft. Never derive ownership from a folder name or model guess.
- Use a single checked write to one page for the complete batch. Verify the expected current file identity or absence, content fingerprint, permission and format immediately before commit. Refuse stale writes. Return the real target, operation, resulting version or hash, number and stable locators of created entries, and any safe recovery capability. No implicit writes to several pages. This is **new** work. The existing [task mutations](../../../../src/vault/app.ts) accept one title for add and bulk changes to existing tasks.
- Give a deliberate attempt a stable identity. Repeating the same request after a lost response must reconcile the original result, including after reconnect. Never replay a successful action or silently append duplicate text. Avoid promising an external-editor lock. Define how a concurrent file change is detected and what happens across a crash before allowing direct writes.
- Only show Undo if a precise, safe inverse is available for the actor, file and current resulting version. Optional `previous_version` alone cannot guarantee this. Compare before restore. On mismatch keep both texts and offer review. A safe inverse for a fresh file needs separate support. Otherwise the receipt offers Open. A group of writes has no automatic whole-vault undo.
- Keep drafts and explicit failures separate by viewer, vault and original target. A new draft may already be open. Preserve it while offering Restore question, edit, discard and deliberate resend for the older text. Retain unsent access via the marked plus even after a toast expires. A recovered draft is still unsent. Keep the session boundary of [ADR 0025](../../../adr/0025-phone-root-screens.md) unless a separate storage decision changes it.

## 5. Tasks

- Default groups are Overdue, Today, Next 7 days and Later or undated. The vault time zone determines today. Keep independent project, type, state and date filters. Do not invent dates for plain checkboxes. Preserve the distinction between a scheduled day and a deadline. Show the actual field and absolute date on review, especially across midnight.
- A completion circle has its own 44 × 44 target and a label with task title. The rest of the row opens details. Separate the two focus stops. Show file, owner if known, state, date, supported actions, Open source and any nested or repeating work affected by a change. A repeating Org task may advance rather than disappear.
- In Select, replace navigation with named batch actions. Pin a count and Cancel. Use a checked **square** and a row tint. Tapping a row only selects. A group selection must define whether it covers a filtered page or all matches. Keep it optional until the entire scope can be named. Retain existing keyboard and range selection.
- Calculate eligible items from the current file format and action, then recheck on the server. [Scheduling](../../../../src/vault/task-actions.ts) applies to supported Org headings. In the example, Book the tiler and Call Mum about Sunday can move to Sat 12 Dec. Write the launch email is an undated checkbox. Show that title and reason, then “Move 2 to Sat 12 Dec” or Cancel. With none eligible, explain and offer another action.
- A multi-file change is distinct from adding three rows in one checked write. Show confirmed, skipped, failed and unknown counts, naming the affected items and files. Retry only confirmed failures after revalidation. Never replay successes. Keep unresolved rows selected. Explain when no safe reversal is possible. A selection alone can never delete anything.
- Delete has a separate confirmation with selected titles, nested content, count, paths and an obvious Cancel. A changed preview must be checked again. A safe restore uses a known matching file version.

## 6. Projects, notes and sources

### Keeping your place

| Gesture | Result | Back, Close or Escape |
| --- | --- | --- |
| Project name on Home or Team | Open that agent’s place. Keep the invoking location and scroll. | Return to that location. A direct link gets a sensible parent. |
| Space, Notes or Sources | Switch level in the same project. A level switch replaces the previous level entry. | Leave the project in one step after changing to a list. Never walk a loop of previous levels. |
| Open an individual file | Show its note, source or viewer. Remember the list and anchor. | Return to the invoking list or exact search results, including query and focus. |
| Source from a question, change or trail | Open its readable passage with document title, location and attribution. | Restore the same disclosure, selected line or trail and calling scroll position. |
| Agent name in the header | Open agent settings for this role. | Return to the same file, level or conversation. |
| Chat, a picker or a comment | Keep the file mounted with its scroll, selection and drafts. | Close only the top layer. Return focus to the opener or its nearest surviving equivalent. |

Preserve addressable file and thread links, browser back/forward, refresh and collapsed navigation. If a file moves, resolve verified identity before updating the route. If it disappears, keep the draft and show what remains accessible. A route change never submits text. Confirm any necessary discard.

### Page and discussion

- Keep a single identity band with name, level switch and Comment. The title line exposes Edit only where supported. Under the title show author when known, time and History or a verified change link. The compact bottom dock has its own space and a visible chat target. Expand the descriptor to distinguish multiple pending topics. With no work, show a short invitation to ask about this note.
- Maintain legibility for Org drawers, links, nested checkboxes, tables and code. Wrap text and paths. Confine unavoidable horizontal scrolling to the table, image or code block. Retain the current viewers for PDF, images and other file types. Keep original material legible. A display summary never silently rewrites the stored text.
- Use [three levels](../../../adr/0011-spaces-in-three-levels.md). The content of an agent-authored Space is outside this design. Frame loading, existing last good version, first build, error, review, retry, version list and recovery around the canvas. Preserve the kit, sandbox, explicit permissions and live app controls. Never show untrusted content as shell markup.
- A source can be changed outside the app. Flag that specific revision for inspection. Never call it tamper-proof. A claim can lead to a note section and several original sources. Preserve the distinction between an original passage, a derived note and an agent’s interpretation. A missing link cannot become a fabricated quotation.
- A change review labels before and after by time, range and author when verified, and shows enough surrounding lines to understand a deletion. Provide Open note, Comment on this change and History. A line highlight alone cannot supply provenance. Restore covers the **whole** file and requires review against the latest hash. [Page history](../../../adr/0021-a-short-history-for-pages.md) can coalesce saves, omit unsupported files and prune old versions. [Deleted history](../../../adr/0024-page-history-survives-delete.md) is time-limited. Keep a readable empty state when no comparison exists.
- In Edit, preserve both lines on conflict. Recheck the current version before saving. Never guess a merge. Offer copy and return to the local draft even if only a read-only version remains.
- Keep [one comment mode](../../../adr/0027-one-comment-mode.md) across selections, paragraph pointing, ink, regions and supported Space cards. Show exact target, recipient, who can read it, draft count, Send N comments and reviewable history. Draft and unresolved annotations remain private to the author. Failed draft **edits** retain their current journal and recovery behaviour. A failed **send** requires explicit retry. Replacing a lost anchor keeps its identity and text. Undo of removal waits for the original operation. Preserve [the numbered contracts](../../../specs/CONTRACT_TESTS.md) 11 and 13–15.

## 7. Team, live work and settings

**Agents.** Group by the vault configuration. Include a clear path to a quiet or archived agent and the vault’s general agent. Each row shows a name and a state even with images off. With several conversations, surface pending review or a question before a routine update, with a link to the correct thread. A working thread must not hide a separate approval. Paused, missing assignment, invalid definition and failed run are different explanations. The shell, instructions, editable memory, assignment, helpers, triggers and last run remain reachable. Review changed definitions before enabling automation. No new autonomy or language for committing a user to a purchase, publication or external send.

**Chat.** Preserve the selected thread and agent across resize and movement. Show which message a question, stop or approval belongs to. Messages are shared with the vault after send. Surface additional recipients in mentions before dispatch. Support past threads, streaming text, copy, attachments, retryable drafts and a visible jump to new content while reading older messages. Keep scroll anchored above the composer. Never append private reasoning or raw tool output to a status line.

**Progress.** Use the latest redacted [live step](../../../adr/0039-live-steps.md), associated thread and elapsed time when available. Fall back to Working. No fraction without a known total. A live conversation has a visible Stop. After Stop show Stopping until confirmed, then the actual final state and any known writes. A late completion wins over a stale “Stopping”. If two conversations are active, stopping one never stops both. Completed runs collapse to a short summary with expandable permitted details.

**Model and effort.** Separate “This conversation, from the next message” from “New conversations with this agent”. Show current values, affected users and permitted options. Never change a working turn. Keep the existing opt-in to also set future defaults until a scoped alternative is proven. A default review is an illustration only. Do not expose a shared settings change to members.

**Use.** Keep the [existing accounting model](../../../adr/0023-run-log-and-agent-usage.md). Run count, sum of durations, tokens as reported, scope, period and missing reports. A sum of durations can exceed elapsed clock time. Partial usage is a lower bound, unavailable stays unavailable, and live runs are separate. Example totals of 25,000 tokens and 24 s use two completed demo runs. No invented price, budget meter or change to billing.

**Setup and privacy.** Follow [the shared-vault rules](../../../adr/0014-multi-user.md).

| State | Expected experience |
| --- | --- |
| Pair / retry | Identify the vault, offer one paste-friendly input and a generic error with a safe next step. Never echo a real code, token, or privileged link in logs or analytics. |
| First visit | Explain who can read files and sent messages and that an agent provider may process content. Offer browse and Team. No forced tour, import, automatic trigger changes or sample writes. |
| Owner | People, all devices, shared connections, layout, triggers and app permissions have visible scope. Preserve last-owner protection. Display pending sign-in accurately. Never change someone’s personal tools. |
| Member | Work on shared files, conversations and tasks, manage own paired devices and personal preferences. No administration, owner brief, owner-only run details, review links or owner activity in events. Respect all role changes immediately. |
| Notifications | Show the state for this device and account, permission and delivery limits. A paused state is different from a failed subscription. Ask for permission only on an explicit action. Preserve existing destinations, user-specific read state and a safe return on stale links. |
| Morning brief | Owner-only if enabled. Distinguish the dated summary from the current queue. Resolve every action against current access and state. Include disabled, building, ready, stale, partial and failed. Never expose private steps through shared aggregates. |
| Files, layout and recovery | Show what an ownership or layout change affects before applying it. Preserve creation, upload, move, rename, archive, pause, review and restore where supported. If access is revoked, clear the old view, stop its updates and explain how to reconnect. |

## 8. Visual language

White paper and deep ink carry the work. One stronger tint identifies the active question. A quieter wash connects the project’s band, selected passage and receipt. Reserve generous white space for reading. Use hairlines between ordinary rows. A question gets a large rounded field. A shadow indicates a raised sheet or overlay. Avoid a stack of equal boxed panels.

### Reference tokens

Values below are **proposal samples** in CSS pixels at the usual text size. Use relative text units and shared semantic tokens in a build. Rooms uses the existing [crew art](../../../../web/crew/) and system fonts. Test one representative agent and neutral mode before deriving other palettes.

| Role | Day | Night | Use |
| --- | --- | --- | --- |
| Canvas / main text | `#ffffff` / `#10182b` | `#0c1220` / `#f3f5f9` | Page and body |
| Secondary ink | `#536176` | `#bdc9da` | Real names, metadata, explanation |
| Subtle surface / divider | `#f1f4f7` / `#e0e5ec` | `#202b3e` / `#2a3548` | Groups and separators only |
| Website question / lighter band | `#ddf5ee` / `#effaf6` | `#103932` / `#112826` | Strongest tint once in the active pane |
| Link / edge | `#096553` / `#23735f` | `#82e7cf` / `#95cbbf` | Named action and answer outline |
| Equal alternatives | `#ffffff` | `#244d47` | Two or three full labels, same weight |
| Commit / text on commit | `#101c31` / `#ffffff` | `#e3ecf5` / `#10182b` | Single clear operation |
| Control line / danger | `#657388` / `#a9291b` | `#acb8cc` / `#ff998c` | Check marks, failure or destructive action with text |
| Warning surface / text | `#fff3d8` / `#754613` | `#382811` / `#ffda95` | Limits, interruption, unsupported items |

Calculated contrast with WCAG relative luminance, normal opaque colours, rounded only for display. These checks apply to the samples, not every possible future combination.

| Foreground on background | Day | Night |
| --- | ---: | ---: |
| Main text on canvas | 17.68:1 | 17.13:1 |
| Secondary on question | 5.50:1 | 7.58:1 |
| Link on question | 6.13:1 | 8.64:1 |
| Edge on answer fill | 5.69:1 | 5.20:1 |
| Commit text on commit | 17.04:1 | 14.81:1 |
| Warning text on warning | 7.22:1 | 10.62:1 |

For each future agent hue, choose a tested foreground and border or use the neutral set. Never use the raw character colour as text or require a colour to understand a state. Red can remain part of a character. Reserve semantic red controls for danger, failure and overdue work. Test colour-off, forced colours, selected, pressed, disabled, hover and focus.

| Element | Proposed measure |
| --- | --- |
| Type | Native system body 16–17 with 1.4–1.55 line height. Rounded system display where present, ordinary system fallback. 32–34 root, 24–26 question, 16–17 row title, 13–15 supporting text, 12–13 short root labels, all scalable. No downloaded font. |
| Rhythm | Base steps 4, 8, 12, 16, 24, 32. Phone insets 16–20. A question gets 16–20 inside a 24–26 radius. Ordinary groups use 14–20. Avoid nested decoration. |
| Actions | Main answers 50 or taller, 8–10 between. Supporting hit targets at least 44 × 44, including icon, menu, selection and dismissal controls. Room outline 1.5–2. Labels wrap. A row can be the whole target. Avoid nested buttons. |
| Navigation | Four labelled root controls with a 52 plus. In a project, replace the root bar with a 56 minimum dock and Back. Reserve safe edges and the full dock height. Use 20–24 icons with accessible names. |
| Characters | Use the existing four poses, needs, replied, working and quiet. 64–76 at the question, 34–40 in rows, 28–32 in compact controls. Agent and state still read when art fails. Reserve its bounds while loading. No new illustration set is required. |
| Language | “Sends your answer to Website Relaunch”, “No edit confirmed yet”, “Open entry”, “Move 2 to Sat 12 Dec”, “Already answered”. State the verb, target and outcome. Avoid “Done” for a partial result. |

### Motion and access

- Immediately acknowledge the press, then wait for evidence. A small disclosure or focus change can take 120–160 ms. A sheet may use the existing bounded exit. Limit movement to the element that changed. No countdown on an answer, celebratory jump or reordering a list under a finger. Never move focus to a newly arrived item. Preserve [bounded sheet cleanup](../../../adr/0034-bounded-sheet-exits.md) and use a single frame for reduced motion.
- Maintain [text contrast](https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum.html) of at least 4.5:1 for normal text and 3:1 for large text. Test meaningful non-text boundaries and indicators at 3:1. Our touch target is 44 × 44 CSS pixels. [WCAG 2.2 AA target size](https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum.html) uses a 24-pixel minimum with exceptions. The product goal is deliberately larger.
- Test [reflow](https://www.w3.org/WAI/WCAG22/Understanding/reflow.html) at 320 CSS pixels, 200% text, browser zoom, long names, unbroken paths and translated labels. Stack alternatives, shrink decorative art, let metadata take a new line and let content scroll. Preserve reading order and access to all four destinations. If labels cannot fit, permit additional height or an explicit labelled overflow before clipping. Do not lock text size.
- Restore focus and leave [focused controls visible](https://www.w3.org/WAI/WCAG22/Understanding/focus-not-obscured-minimum.html), including behind an on-screen keyboard. A [modal dialog](https://www.w3.org/WAI/ARIA/apg/patterns/dialog-modal/) names itself, keeps the background inert, cycles focus and consumes the outside press. Escape closes one layer. A wide non-modal pane has normal reading order. Tab, arrows, selection states and number shortcuts must not fire while typing or composing text.
- Give controls role, name, state and destination. Expose disclosure, tab, current page and checkbox states programmatically. [Announce meaningful status changes](https://www.w3.org/WAI/WCAG22/Understanding/status-messages.html) once without stealing focus. Do not announce every second of a run. Make failed work discoverable after a transient notice. Keeping correction close to the affected line follows [Microsoft’s guidance on efficient correction](https://www.microsoft.com/en-us/haxtoolkit/guideline/support-efficient-correction/).

## 9. Layout by available space

Use the existing mode resolver, sidebar and viewport code as the starting point. An exact width in this section is a test fixture, never a new device-detection rule. Existing [canvas](../../../adr/0019-one-canvas-shell.md), [sidebar](../../../adr/0026-one-sidebar.md), [open fold](../../../adr/0028-one-sidebar-on-open-duo.md) and [tablet drawer](../../../adr/0040-tablet-companion-drawer.md) decisions stand until an agreed change is recorded.

| Context | Reading and navigation | Conversation and overlays |
| --- | --- | --- |
| Ordinary phone, below 820 | Single pane. Four roots and plus. Project band, content and dock occupy separate rows. Preserve room for close and submit. | Full-height sheet when needed. Keep draft, action and current line in the visible viewport. |
| Ordinary tablet, 820–1180 | 64 rail. One Team control expands the existing sidebar. The note keeps its line breaks. | Right chat drawer over an inert canvas. Team peek sits above it. Dismiss one layer at a time. |
| Desktop, 1181 and up | Preserve sidebar preference and resize limits. Automatic pin at 1440 remains the current rule. Aim for 55–75 characters per reading line. | Companion alongside where space allows. Preserve minimum canvas width. Collapse the directory before squeezing the note. Tasks can keep an open detail beside the list. |
| Compact pane inside a wide window | Base decisions on usable pane width. Move the level switch below the header when it competes with the title. | Stack choices by default. Side by side only where both full labels fit with clearance. |
| Keyboard, rotation or resize | Keep route, scroll anchor, focused field, text selection, draft, question ID and visit position. | Resolve the visible viewport and each safe edge independently. Never put a submit or dismissal target behind a keyboard. |

### Fold and cover checks

The numbers below are **simulator fixtures from this repository**. They are not claims about hardware. Keep [adaptive views](../../../adr/0016-iphone-duo-adaptive-views.md) and [the local geometry resolver](../../../../web/lib/duo.ts). Prefer explicit overrides, then usable viewport segments, posture and only then the existing constrained coarse-pointer fallback. No user-agent matching. Re-evaluate the actual visual viewport, orientation and four safe edges. Test a control phone, ordinary tablet and fine pointer for false positives.

| Posture | Illustrative size | Layout and failure check |
| --- | --- | --- |
| Cover | 466 × 678, usable side strip 84 | Keep the reserved first 188 clear and the home edge safe. Mirror for rotation. If the browser owns the strip, as in a 382 × 580–618 view, use normal bottom controls. |
| Sideways cover | 678 × 466 | Reserve the first 132 and trailing 24 on the side strip, mirrored when inverted. New in the header. Compact question and queue share the width only if labels fit. For 594 × 368–406 test the browser-owned strip separately. |
| Upright | 669 × 867, also test 626 × 890 | One 64 rail. A peek up to 300 fits inside width minus 16. Split the height between reading and non-modal chat. |
| Flat | 951 × 620, also test 890 × 626 | One 58 rail. Peek up to 280. The existing 310 track can hold expanded Tasks or Settings navigation when chat closes. |
| Book | 464 + 23 + 464 by 620 | Keep 58 rail, reading page, menus, modal overlays, notices and scrim within the left segment. Cap peek at 320 and segment width minus 14. Chat in the other segment. Nothing interactive spans the hinge. |
| Laptop | 669 by 424 + 20 + 423 | Mark the selected sentence above. One compact count-free level switch. Controls, current question and reply below. During typing the draft, recipient, Send and keyboard stay together. Restore contextual navigation and marking tools on close. |

Use the existing single Team trigger when changing sidebar form. Keep at least 44 pixels of usable target area even where the visual header is thinner. Test cover safe areas, independent side boundaries, browser versus standalone, portrait to landscape mid-entry and reduced motion. Match browser tint to the actual surface on theme change. A screenshot cannot verify the virtual keyboard or hinge.
