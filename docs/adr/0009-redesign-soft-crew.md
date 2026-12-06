# ADR 0009: the redesign, Soft crew

## Status
Accepted.

## Context
Today's interface works for a demo vault of nine agents and breaks down at thirty: Home is a wall
of equal tiles, agents are identical letter tiles, phone tabs are panes instead of places, two bars
float over the page, and there are no shared scales for type or corners. On 26 November 2026 the
owner picked the "Soft crew" look to address this.

## Decision
1. **Soft crew look**: day uses a light grey-blue ground, white large-cornered cards, navy text,
   and navy pill buttons; night uses the same structure on dark navy with a white main button.
2. **Colour restraint**: navy is the only strong interface colour; other colour comes from crew
   characters and three state colours (needs you, working, replied), always paired with words.
3. **Characters over letter tiles**: every agent is a small soft toy whose pose shows its state
   (needs you, working, replied, quiet).
4. **Agent colour, folder shape**: each agent keeps one of twelve colours in its definition, while
   its top-folder group sets its shape (cube, ball, arch in order; pebble for ungrouped or vault).
   Groups are also written on headings and filter chips, and come from vault folders and layout,
   never from folder names in code.
5. **Client-shipped character art**: `web/crew/` ships sixteen grey pictures (four shapes by four
   poses) and two props, tinted via CSS mask and blend mode so nothing is generated at run time.
6. **No serif**: titles and names use the system rounded face where available and system sans
   elsewhere; page text uses system sans, with no web font added.
7. **Written spec as source of truth**: `docs/design/redesign/LOOK.md` defines every value; target
   pictures show the look, not measurements, and there is no coded mockup target.
8. **Action-first Home**: Home shows a count headline, up to three speech-card requests over their
   characters, working and resting rows, change/task/schedule cards, a capture field, and no chat.
9. **Agents-first sidebar**: the sidebar defaults to Agents grouped under folder headings and sorted
   by what needs you first, with Files (vault folders on disk) one tap away.
10. **Four phone tabs**: phone navigation uses four tabs (Home, Agents, Files, Search); pages and
    chats open as pushed screens with a Back action.
11. **Docked page tools**: page tools live in the page header on desktop and in a bottom dock on
    the phone; nothing floats over page text.
12. **Read-only task rows**: tasks on Home show a ring that opens the source page, not a checkbox,
    since Peers has no editor.
13. **Quiet task keywords and state colours**: task keywords (Next, Waiting) are sentence-case tags;
    due dates stay neutral unless overdue (red), and orange means an agent waits for you.
14. **In-composer model control**: the composer holds the conversation's model control (effective
    immediately), while agent settings store the default model for new conversations.
15. **File name as source switch**: the file name under a page's title proves it is a file on disk
    and toggles its raw source view.
16. **No component library**: per ADR 0002, the client stays plain modules and hand-written recipes.
17. **Deferred phone chat sheet**: shipping chat as a pushed screen avoids gesture code; a
    draggable chat sheet over the page is a stretch task.

## Consequences
- Home no longer shows every agent as an equal tile; quiet agents stand small under "Resting".
- Pinning an agent moves to a menu item, and the phone drops the dedicated Chat tab.
- Adding a shape or pose requires new art drawn to `LOOK.md` L2.1, not just stylesheet edits.
- Character tinting relies on CSS masks and blend modes, verified on a real phone with a fallback.
- The rounded display face appears only on systems that provide one; others fall back to sans.
- Existing agents keep their stored colour, while their shape follows changes to vault groups.
- Home requires one new server field for open tasks in phase 5.
- Without a component library, focus return, Escape handling, and accessibility stay hand-written.
