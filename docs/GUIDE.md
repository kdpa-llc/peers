# Using Peers

How to find your way around, plan a week, share a vault and open it on a phone. To install Peers, follow the
[quick start](../README.md#-quick-start). For the layout file, apps and command options, see
[CONFIGURATION.md](CONFIGURATION.md).

- [Around the app](#around-the-app)
- [Everyday tasks](#everyday-tasks)
- [Open it on your phone](#open-it-on-your-phone)
- [Share a vault](#share-a-vault)
- [Open the agents' T3](#open-the-agents-t3)

## Around the app

- **Talk to a folder's agent.** Open any page; its agent is in the right pane. `+` starts another conversation, and the model chip in the composer picks the model and effort for that conversation.
- **Give any folder or page an agent.** Right-click it in the sidebar. **Remove agent** keeps its memory and conversations for later.
- **Send notes.** Press `P` for the pen or `A` for an arrow (from the page header on desktop or the **Mark** dock on phone), mark the page, type what you want, press Enter.
- **Mention.** Type `@` in any chat to pick another agent.
- **Home.** Questions first, with the answers to pick and the passages they rest on. Then approvals and failures, replies and work in progress, the week's tasks, spaces and dashboards, pages changed since you looked, and your pins.
- **Review an agent.** Owners can open **Review** from Home to check where the agent can write and which triggers will run. **View details** shows the schedules, file paths and instructions. Choose **Confirm** to accept those settings. If they changed while the page was open, choose **Review latest** and check them again. Paused agents and triggers stay paused.
- **New.** Save a note, add several tasks to one page after a preview, or ask an agent. Each says where it goes before you press it.
- **People.** Open **Settings → People & Devices** to add people, generate per-user pairing codes and links, see who said what in shared chats and card comments, and manage paired devices.
- **Spaces.** Choose **Give this agent a space** from an agent's settings or menu; step between **Space**, **Notes** and **Sources**, click a card's `from …` label to trace its notes and sources, press **Comment** to pin feedback on a card, or open **Version N** to restore an earlier build.
- **Tasks.** Open tasks across Markdown and Org pages by date. Filter by date, agent, type or status, act on several at once, and undo.
- **Apps.** Ask an agent for a dashboard ("a board of my projects with what is due next"), then open its folder. The bar above it says what it reads and whether it is online; **Allow** gives it the sites it asks for.

## Everyday tasks

![Home puts the open decision first](design/screenshots/desktop-home-day.jpg)

On a phone, **Home** puts questions first, **Team** shows agents and their conversations, **Tasks** groups open work by date and **Files** opens folders. Use **+ → Note** to save in the vault, **Tasks** to preview several lines on one page or **Ask** to send an agent a message. On a computer the same places are in the sidebar.

**Find a space.** Open **All spaces** from Home or Files, or search for the **Spaces** command. Browse agent spaces by group or choose **Dashboards** for standalone views. On a long note, **Sections** searches the visible headings. On a project note or space, open **More → Tasks for …** for that agent’s live list. Use **All tasks** to widen the list. If you give an Org task a short reference in a `:TID:` property, such as `T042`, Tasks and Search show it and find it. The property is optional. If several tasks share a reference, each keeps its own file and position.

**Pin something you use every day.** Open an Org or Markdown note, Space or dashboard and choose **More → Pin to Home**. You can also tap a pin in **All spaces**. Up to eight shortcuts follow you across your paired devices. Other readers keep their own list.

**Check what an agent remembers.** In the agent’s settings, choose **Memory → Refresh**. If the agent learns something while you edit, **Include new lines** adds those facts to your draft. Read it and tap **Save**. If someone rewrote the saved text, compare the two copies. **Use saved** discards your draft. **Replace saved** writes your version.

**Check a scheduled run.** Tap a schedule under **Home → Coming up** to see its instructions and next run in the vault’s time zone. **Latest conversation** opens the newest chat that trigger started. If a different chat needs approval, tap its banner to find the request.

**Switch chats with a draft.** Text and attached files stay with the original conversation while this tab is open. Swipe the row of files to see more. Peers uploads a file when you choose it and includes it in a message when you tap **Send**. Reloading the tab clears unsent chat drafts.

**Plan the week.** Open **Home → Agenda** or **Tasks → Agenda**. Tap a day to see its tasks and tap again to return to all seven days. A task can appear on its scheduled day and its deadline, with one row in the week. Open **Past deadlines**, **Past schedules** or **Undated NEXT** to review each group separately.

**Change a date.** Open an Org heading in Tasks and choose **Plan dates…**. For example, schedule the work for Tuesday and leave its Friday deadline in place. Check both dates and choose **Save dates**. Moving a date keeps the time and repeat settings. Clearing one removes its complete timestamp. **Undo** checks that the file still matches the saved version.

On **Home → Recent changes**, choose **Notes** for unread notes or **All files** to include dashboard updates and other files. The switch appears when both lists have something different to show. Opening a note marks that note seen. Switching lists leaves read status unchanged.

Org files can set their own task states with `#+TODO:`. Peers uses those states for capture, completion and **Change status**. If someone edits a page while you’re working, refresh Tasks and check the latest text before retrying.

An unchecked box stays open when its Org heading is closed. Tasks and Search show the heading’s keyword beside the box. In Tasks, choose **Under closed headings** to review these items together. Opening one leaves the source unchanged.

A dashboard can [link to a passage or an open task](../web/kit/GUIDE.md). A task link opens the details for the exact source version. If it has changed, choose **Open note** to review the current text.

## Open it on your phone

The phone needs HTTPS to install the app and to send notifications. [Tailscale](https://tailscale.com/) Serve gives your computer an HTTPS address
that only your own devices can open:

```bash
tailscale serve --bg 4777
peers up ~/"Peers Vault" --origin https://<mac>.<tailnet>.ts.net
peers pair     # type the code on the phone
```

The app icon shows how many decisions are waiting on your Home screen. An unread reply can still send a notification. You can change delivery and quiet hours under **Settings → Notifications**.

Quiet hours apply to all your paired devices. If you travel, check the time zone below **From** and **To**. Editing either time keeps the saved zone. To move the same hours to local time, tap **Use** followed by your device’s time zone.

## Share a vault

One Peers server can serve several people at once on the same vault. Notes, folders, spaces and agents stay shared, while each person gets their own client view: independent "changed since you looked" diffs, independent thread unread counts and Home queue, private unsent draft marks, and attribution showing who wrote a message, card comment or page edit.

- **In the browser:** open **Settings → People & Devices**, enter a name under **Add person** (default **Member**, or **Owner**), and click **Add person** (or **Pair device** next to an existing person) to generate a copyable one-time `/?pair=CODE` link and 6-character code, valid for 10 minutes.
- **From the CLI:**
  ```bash
  peers pair --user "Elena" --create      # create a user and print a one-time pairing code
  peers users                             # list users (--add, --disable, --enable)
  ```

**Owners** administer people, vault settings, `.peers/layout.json`, adding or removing agents, editing their shared settings and memory directly, provider sign-ins, embedded T3 links, app permissions, and all devices. **Members** collaborate across notes, spaces, chats, tasks and allowed apps, rename themselves, and pair or remove their own devices. See [ADR 0014](adr/0014-multi-user.md).

## Open the agents' T3

Off by default. Peers can open any conversation directly in the embedded T3 web app, useful for inspecting full tool-call transcripts, handling runtime approvals, or opening a shell terminal inside the container. Publish T3 on a second port and expose it on a **separate hostname** from Peers (for example `https://t3.home.example` alongside `https://peers.home.example`, or `http://localhost:3773` alongside `http://127.0.0.1:4777` locally):

```bash
# Expose Peers on https://peers.home.example -> 127.0.0.1:4777
# and T3 on https://t3.home.example -> 127.0.0.1:4778
peers up ~/"Peers Vault" --origin https://peers.home.example --t3-port 4778 --t3-origin https://t3.home.example
```

Use a distinct hostname for `--t3-origin` because browser cookies ignore ports (RFC 6265): serving Peers and T3 on different ports of the same hostname (such as `<mac>.<tailnet>.ts.net` and `<mac>.<tailnet>.ts.net:8443`) causes the browser to send `peers_session` to T3 as well. Peers prints a startup warning if `--t3-origin` shares a hostname with Peers.

Peers hands out short-lived, reduced-scope one-time links (`orchestration` and `terminal` scopes only) to sign a browser in. **Warning:** enabling this opens a second authenticated entry point into the container where a paired T3 session can run commands with access to `/vault` and `/state` (including the agents' Claude Code and Codex sign-ins), and revoking a device in Peers' Settings does not end its T3 session: see [ADR 0010](adr/0010-opening-the-agents-t3.md) for how to revoke T3 sessions.
