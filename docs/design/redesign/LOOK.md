# The look: Soft crew

The owner picked this look on 26 November 2026. Every agent is a small soft toy character, and
its face shows its state. The app round the characters is calm: a light grey-blue ground, white
cards with large corners, navy text and navy pill buttons.

This file gives the values. [LAYOUT.md](layout-2/LAYOUT.md) and [PRODUCT.md](../PRODUCT.md) give the structure and behaviour. Where they
disagree about a colour, a size, a shape or how an agent is drawn, this file wins. Sections are
numbered so specs and code comments can cite them (L2.4 is section 2.4 of this file).

## 0. The pictures, and what they are

The initial target mockups (archived outside the public repository) were drawn by an image
model from a written brief. They show the look. They are not measurements, and no coded mockup
exists for this look. Current shipped screenshots live in [docs/design/screenshots/](../screenshots/).

| Picture | Shows |
| --- | --- |
| `desktop-home.jpg`, `desktop-home-night.jpg` | Home on a Mac, day and night |
| `desktop-space.jpg` | An agent's page open: sidebar, frame, work pane |
| `phone-home.jpg`, `phone-home-night.jpg` | Home on the phone, day and night |
| `phone-team.jpg` | The agents list on the phone |
| `phone-chat.jpg` | The chat as a sheet over the agent's page |
| `crew-colour.jpg` | The sixteen characters: four shapes in four poses |

Rules for reading them:

1. Take every number from this file, never from a picture. If a value you need is not here,
   stop and report it. Do not guess from a picture.
2. A picture shows one happy case with nine agents and three requests. Section 4 says what
   happens with none, one, or thirty.
3. Section 5 lists what the pictures show that the app cannot do yet, and which phase adds it.
   Until that phase, build what section 4 says.

## 1. Tokens

All tokens live in `web/styles/tokens.css`. Day is `:root`. Night is
`:root[data-theme="night"]`. No hex colour and no `px` font size appears anywhere else in the
styles (the exceptions are listed in TASKS.md, "Rules for every task").

### 1.1 Colour

| Token | Day | Night | Use |
| --- | --- | --- | --- |
| `--bg` | `#EEF2F7` | `#0E1626` | The ground of the window and of the phone |
| `--panel` | `#FFFFFF` | `#1A2540` | Sidebar, work pane, tab bar, sheets |
| `--surface` | `#FFFFFF` | `#1A2540` | Cards, inputs, popovers, menus |
| `--surface-2` | `#E6ECF4` | `#24304E` | Quiet fills: a segmented track, a chip inside a card, a count |
| `--hover` | `rgba(20, 33, 61, 0.05)` | `rgba(244, 246, 251, 0.06)` | A row under the pointer |
| `--active` | `#E4EDFC` | `#2A3A63` | The selected row, the active tab's pill |
| `--text` | `#14213D` | `#F4F6FB` | Main text |
| `--text-2` | `#33415C` | `#D5DBE8` | Running text in cards and chat |
| `--muted` | `#5C6B84` | `#AEB9D0` | The lowest level allowed for text |
| `--faint` | `#748199` | `#7A88A6` | Icons, rings and marks that are not text |
| `--line` | `#E3E8F0` | `#263353` | Hairlines between rows |
| `--line-strong` | `#CFD7E3` | `#34426A` | The border of a card that sits on `--panel` |
| `--field-line` | `#748199` | `#7A88A6` | The border of things you type into or tick |
| `--accent` | `#14213D` | `#FFFFFF` | Main buttons, the selected segment, owner's bubbles |
| `--accent-contrast` | `#FFFFFF` | `#14213D` | Text on `--accent` |
| `--accent-text` | `#14213D` | `#F4F6FB` | Links and quiet buttons |
| `--accent-soft` | `#E4EDFC` | `#2A3A63` | A soft navy fill |
| `--attention` | `#A34A06` | `#FFB36B` | Text that says an agent waits for the owner |
| `--attention-dot` | `#DC6400` | `#FFB36B` | The dot beside that text |
| `--attention-soft` | `#FDEBD8` | `rgba(255, 179, 107, 0.16)` | A soft fill behind it |
| `--working` | `#0E7350` | `#4ADE9A` | Text "Working" |
| `--working-dot` | `#168E5C` | `#4ADE9A` | The dot beside it, spinners, done ticks |
| `--info` | `#1F5FD1` | `#7FB0FF` | Text "Replied" |
| `--info-dot` | `#2F7DF6` | `#7FB0FF` | The dot beside it |
| `--danger` | `#B32A18` | `#FF8A7A` | Failed runs, overdue dates, destructive buttons |
| `--danger-soft` | `#FBE4E0` | `rgba(255, 138, 122, 0.16)` | A soft fill behind them |
| `--success` | `#0E7350` | `#4ADE9A` | A note that was applied |
| `--changed` | `rgba(20, 33, 61, 0.05)` | `rgba(244, 246, 251, 0.06)` | The ground of a changed block on a page |
| `--ink` | `#1F5FD1` | `#7FB0FF` | Pen marks on a page |
| `--highlight` | `rgba(247, 195, 37, 0.38)` | `rgba(247, 195, 37, 0.30)` | Highlighted text |
| `--code-bg` | `#E6ECF4` | `#24304E` | Code blocks |
| `--scrim` | `rgba(14, 22, 38, 0.28)` | `rgba(0, 0, 0, 0.5)` | Behind a sheet or a dialog |
| `--toast-bg` | `#14213D` | `#F4F6FB` | Toasts |
| `--toast-fg` | `#FFFFFF` | `#14213D` | Text on toasts |
| `--shadow-card` | `0 1px 2px rgba(20, 33, 61, 0.05), 0 8px 24px rgba(20, 33, 61, 0.07)` | `0 1px 2px rgba(0, 0, 0, 0.3), 0 8px 24px rgba(0, 0, 0, 0.28)` | Cards that sit on `--bg` |
| `--shadow-pop` | `0 16px 40px rgba(20, 33, 61, 0.16), 0 2px 6px rgba(20, 33, 61, 0.08)` | `0 16px 40px rgba(0, 0, 0, 0.5), 0 2px 6px rgba(0, 0, 0, 0.3)` | Popovers, menus, toasts, sheets |
| `--crew-shadow` | `rgba(20, 33, 61, 0.22)` | `rgba(0, 0, 0, 0.5)` | The soft shadow under a character |

Rules:

- Navy is the only strong colour of the interface. All other colour comes from the characters
  and from the three state colours (attention, working, info).
- A state is always said in words. Its dot only repeats it.
- Text is at least 4.5:1 against its ground, and dots, icons and field borders at least 3:1.
  T6.2 tests every pair in this table.
- `--shadow-card` is for cards on the ground. A card inside a white panel has no shadow and a
  `--line-strong` border.

### 1.2 The twelve crew colours

The same value in day and night. An agent's colour name is stored in its definition.

| Name | Token | Value | | Name | Token | Value |
| --- | --- | --- | --- | --- | --- | --- |
| teal | `--hue-teal` | `#12B5A6` | | slate | `--hue-slate` | `#7C8DB0` |
| indigo | `--hue-indigo` | `#3D5AF1` | | orange | `--hue-orange` | `#FF8A1F` |
| amber | `--hue-amber` | `#F5A524` | | red | `--hue-red` | `#F2553A` |
| rose | `--hue-rose` | `#FF6FA3` | | sky | `--hue-sky` | `#3FA9F5` |
| green | `--hue-green` | `#58B947` | | brown | `--hue-brown` | `#9C6B4F` |
| violet | `--hue-violet` | `#8B6CF0` | | yellow | `--hue-yellow` | `#F7C325` |

The first eight names exist today. Red, sky, brown and yellow are new (task C2). These colours
are for characters only. Never use one for text, a button or a line.

### 1.3 Type

| Token | Value | Use |
| --- | --- | --- |
| `--font-display` | `ui-rounded, "SF Pro Rounded", -apple-system, BlinkMacSystemFont, system-ui, sans-serif` | The Home headline, screen titles, agent names, buttons, tabs |
| `--font-ui` | `-apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, "Segoe UI", Roboto, sans-serif` | Everything else in the interface |
| `--font-read` | the same value as `--font-ui` | Page text. The serif is gone |
| `--font-mono` | `ui-monospace, "SF Mono", Menlo, Consolas, monospace` | Code, file paths |

The rounded face shows in Safari on a Mac and an iPhone. Other browsers fall back to the
system sans, and that is accepted. No web font is added.

| Token | Desktop | Phone | Use |
| --- | --- | --- | --- |
| `--fs-tab` | 11 | 12 | Labels of the phone tab bar and the dock |
| `--fs-caption` | 12 | 13 | Meta lines, counts, tags |
| `--fs-ui` | 14 | 15 | Controls, list rows, menus |
| `--fs-body` | 15 | 16 | Chat text, card text, descriptions |
| `--fs-lead` | 17 | 17 | Names in cards, section headings, the question on a request card, inputs on the phone |
| `--fs-read` | 17 | 17 | Page text |
| `--fs-h2` | 22 | 20 | Headings inside a page |
| `--fs-h1` | 30 | 26 | Screen titles: Tasks, Settings, "Your team" |
| `--fs-display` | 48 | 34 | The Home headline |

Weights: 400 running text, 600 controls and names in rows, 700 headings and names in cards,
800 the Home headline and screen titles. Line height 1.1 for `--fs-display`, 1.2 for headings,
1.45 for body text, 1.6 for page text. Sentence case everywhere, never uppercase labels.

Mapping for existing rules (T1.3): 10 to 12.5 px become `--fs-caption`; 13 to 14 `--fs-ui`;
14.5 to 15 `--fs-body`; 16 to 17 `--fs-lead` (17 on `.md` becomes `--fs-read`); 18 `--fs-read`;
20 to 22 `--fs-h2`; 24 to 28 `--fs-h1`; 30 to 34 `--fs-display`.

### 1.4 Shape, space and sizes

| Token | Value | Use |
| --- | --- | --- |
| `--r-tiny` | 8px | Tags, keyboard hints, things under 24 px high |
| `--r-control` | 12px | Inputs, list rows, icon buttons, small cards inside a card |
| `--r-card` | 24px | Cards, the sidebar, the work pane, popovers, the page sheet |
| `--r-sheet` | 28px | Bottom sheets, dialogs, the palette |
| `--r-pill` | 999px | Every button, chip, count and segmented control |

Mapping for existing rules (T1.3): 2 to 7 px become `--r-tiny`, 8 to 9 `--r-control`, 10 to 12
`--r-card`, 14 to 16 `--r-sheet`. `50%` and `999px` stay.

Space: `--sp-1` to `--sp-8` are 4, 8, 12, 16, 20, 24, 32, 48 px. New rules use the scale.

Sizes: `--side-w` 272px (resizable 200 to 360), `--bot-w` 400px (320 to 560), `--head-h` 56px,
`--tap` 44px, `--gutter` 12px (the gap between the window edge, the sidebar, the page and the
work pane on desktop).

Motion tokens stay as they are: `--ease`, `--ease-out`, and `--ease-sheet` from T1.1.

## 2. The crew

### 2.1 Shapes and poses

Sixteen pictures: four shapes in four poses, shipped in `web/crew/`.

| Shape | File prefix | Who gets it |
| --- | --- | --- |
| Soft cube | `cube` | Agents of the first group |
| Soft ball | `ball` | Agents of the second group |
| Soft arch | `arch` | Agents of the third group |
| Soft pebble | `pebble` | The vault's own agent, and agents with no group |

Groups are the top folders that hold agents (SPEC S3.13). They take the shapes in the order
SPEC S3.13 gives for groups: first cube, second ball, third arch, and a fourth group starts
again with cube. The group is also written in words wherever SPEC S3.13 says, so the shape
only repeats it.

| Pose | File suffix | When (the first that applies) |
| --- | --- | --- |
| Needs you | `needs` | `state` is `waiting`, or `needs_review`, or `last_error` is set |
| Working | `working` | `state` is `working` |
| Replied | `replied` | `unread` is above 0 |
| Quiet | `quiet` | everything else, including `paused` |

File names are `<shape>-<pose>.png`, for example `cube-needs.png`. Two more pictures are props:
`pencil.png` and `speech.png`.

Each picture is 512 by 512 px, grey with an alpha channel. The body is centred and its larger
side is 60% of the picture (307 px). The space round the body holds the raised arm. The grey is
not the final colour: mid grey (50%) means "the agent's colour as it is", lighter grey lightens
it and darker grey darkens it. The browser lays it over the agent's colour (L2.3).

### 2.2 The element

`crew(bot, size, opts?)` in `web/ui/crew.ts` replaces `avatar()`. Its signature:

```ts
export function crew(
  bot: Pick<BotStatus, "id" | "name" | "color" | "kind" | "path" | "state" | "unread" | "needs_review" | "last_error" | "paused"> | undefined,
  size: number,
  opts?: { grounded?: boolean; label?: boolean; pose?: CrewPose; shape?: CrewShape },
): HTMLElement
```

`opts.grounded` adds the class `grounded`. `opts.label` makes the element an image with a label
(L2.5); without it the element is hidden from screen readers. `opts.pose` and `opts.shape` force
a pose or a shape, for places that show a character that is not a live agent (the colour choice
in an agent's settings). With no `bot` it draws a quiet pebble in slate. It returns:

```text
span.crew.<shape>.<pose>[.paused][.grounded]   style: --crew-size: <size>px; --crew-color: var(--hue-<name>)
  span.crew-fig
  span.crew-prop          only for the poses working and replied, and only when size >= 40
```

`size` is the size of the BODY in CSS pixels. The element's box is `size` by `size`. The figure
is larger than the box and overflows it on all sides, so a raised arm never changes the layout.

### 2.3 The styles (`web/styles/crew.css`)

```css
.crew {
  position: relative;
  display: inline-block;
  flex: none;
  width: var(--crew-size);
  height: var(--crew-size);
}
.crew-fig {
  position: absolute;
  inset: -33.334%;
  background: var(--crew-img) center / contain no-repeat, var(--crew-color);
  background-blend-mode: hard-light;
  -webkit-mask: var(--crew-img) center / contain no-repeat;
  mask: var(--crew-img) center / contain no-repeat;
}
.crew.cube.needs { --crew-img: url("/web/crew/cube-needs.png"); }
/* ...one rule for each of the sixteen pictures... */
.crew.paused .crew-fig { opacity: 0.55; }
.crew.grounded::before {
  content: "";
  position: absolute;
  left: 6%;
  right: 6%;
  bottom: -9%;
  height: 14%;
  border-radius: 50%;
  background: radial-gradient(closest-side, var(--crew-shadow), transparent);
}
.crew-prop {
  position: absolute;
  background: center / contain no-repeat;
}
.crew.working .crew-prop {
  right: -30%;
  bottom: -8%;
  width: 46%;
  height: 46%;
  background-image: url("/web/crew/pencil.png");
}
.crew.replied .crew-prop {
  right: -36%;
  top: -26%;
  width: 46%;
  height: 46%;
  background-image: url("/web/crew/speech.png");
}
```

How it works: the grey picture lies over the agent's colour and is blended with it as hard
light, which gives the lit and the shaded parts of the toy. The same picture is the mask, so
nothing shows outside the figure. `mockups/soft-crew/crew-in-browser.jpg` is a screenshot of
exactly these rules in a browser, with the sixteen pictures in the twelve colours.

The figure's box is the picture (512 px) scaled so that the body equals the element's box:
`inset: -33.334%` makes the figure 1.6667 times the box, and 1 / 0.6 is 1.6667.

A mask picture must come from the app's own address. Opened from a `file:` address the figures
stay invisible, so always look at them through the running server.

`.grounded` adds the soft shadow under a character that stands on the ground or on a card. Use
it at sizes of 72 px and above. Characters in rows and in the chat have no shadow.

### 2.4 Sizes

| Size | Where |
| --- | --- |
| 22 | Inline: a task row, the mention list, the page's author line |
| 28 | Beside an agent's turn in the chat, the palette |
| 40 | Agent rows in the sidebar on desktop, compact request rows |
| 52 | Agent rows on the phone, the chat header, the frame header of a page |
| 72 | The resting row on Home (56 on the phone) |
| 96 | The working card on Home, an agent's settings header, the empty chat |
| 170 | A request on the Home stage on desktop |
| 200 | The lead request on the phone's Home |

### 2.5 Access

A character that stands beside the agent's name is decoration: `aria-hidden="true"`. Inside a
chat with one agent, the agent's name is in the chat header, so turn characters stay hidden. A
character with no name beside it has `role="img"` and `aria-label` "`<name>`, `<state>`", where
the state is one of: needs you, working, replied, quiet, paused.

### 2.6 Functions (`web/lib/agents.ts`)

- `crewPose(bot): "needs" | "working" | "replied" | "quiet"`: the table in L2.1.
- `crewShape(bot, groups): "cube" | "ball" | "arch" | "pebble"`: `pebble` when `bot.kind` is
  `vault` or the agent has no group; else by the index of its group in `groupOrder()`:
  0 cube, 1 ball, 2 arch, 3 cube, and so on.

Both are pure and tested.

## 3. Components

Class names below are the names to use. A recipe lists the declarations that make the look.
Layout rules that a task adds round them use the tokens and the space scale.

### 3.1 Buttons

```css
.btn {
  height: 36px;                      /* 44px in the phone block */
  padding: 0 var(--sp-4);
  border-radius: var(--r-pill);
  border: 1.5px solid var(--accent);
  background: var(--surface);
  color: var(--accent-text);
  font: 600 var(--fs-ui) / 1 var(--font-display);
}
.btn.primary { background: var(--accent); color: var(--accent-contrast); }
.btn.quiet   { border-color: transparent; background: transparent; }
.btn.danger  { border-color: var(--danger); color: var(--danger); }
.btn.small   { height: 30px; padding: 0 var(--sp-3); }   /* 36px in the phone block */
.btn.wide    { width: 100%; }
```

- At most one `.primary` per card and two per screen.
- A button says what happens: Reply, See why, Allow once, Send 2 notes.
- `.icon-btn`: a 36 px round button (44 on the phone), no border, `--muted` icon, `--hover`
  ground under the pointer. Every one has an `aria-label`.
- The send and stop button of the composer: `.send-btn`, a 40 px disc filled with `--accent`,
  icon in `--accent-contrast`.

### 3.2 Chips, counts, tags, state marks

```css
.chip  { height: 32px; padding: 0 var(--sp-3); border-radius: var(--r-pill);
         border: 1.5px solid var(--field-line); background: var(--surface);
         color: var(--text); font: 600 var(--fs-ui) / 1 var(--font-display); }
.chip[aria-pressed="true"] { background: var(--accent); border-color: var(--accent);
         color: var(--accent-contrast); }
.count { min-width: 22px; height: 22px; padding: 0 6px; border-radius: var(--r-pill);
         background: var(--surface-2); color: var(--text);
         font: 700 var(--fs-caption) / 22px var(--font-display); text-align: center; }
.count.strong { background: var(--accent); color: var(--accent-contrast); }
.tag   { padding: 2px 8px; border-radius: var(--r-tiny); background: var(--surface-2);
         color: var(--text-2); font: 600 var(--fs-caption) / 1.4 var(--font-ui); }
.state { display: inline-flex; align-items: center; gap: 6px;
         font: 600 var(--fs-caption) / 1 var(--font-ui); }
.state::before { content: ""; width: 8px; height: 8px; border-radius: 50%; background: currentColor; }
.state.needs   { color: var(--attention); }
.state.needs::before   { background: var(--attention-dot); }
.state.working { color: var(--working); }
.state.working::before { background: var(--working-dot); }
.state.replied { color: var(--info); }
.state.replied::before { background: var(--info-dot); }
```

State words: "Needs you", "Working", "Replied". A quiet agent has no state mark. The Home count
in the sidebar is `.count.strong`. Other counts are plain `.count`.

### 3.3 Cards and sheets

```css
.card { border-radius: var(--r-card); background: var(--surface); box-shadow: var(--shadow-card); }
.panel .card, .card .card { box-shadow: none; border: 1px solid var(--line-strong);
                            border-radius: var(--r-control); }
```

The sidebar, the work pane and the page sheet are cards on the ground: `--r-card`, white,
`--shadow-card`, with `--gutter` round them on desktop. On the phone they fill the width and
have no radius, except bottom sheets (`--r-sheet` on the top corners).

### 3.4 The speech card

A request on the Home stage: a card with a small tail that points down to its character.

```css
.ask-card { position: relative; padding: var(--sp-5); border-radius: var(--r-card);
            background: var(--surface); box-shadow: var(--shadow-card); }
.ask-card::after { content: ""; position: absolute; left: 50%; bottom: -9px; width: 20px;
            height: 20px; margin-left: -10px; background: var(--surface);
            border-radius: 0 0 6px 0; transform: rotate(45deg); }
.ask-name { font: 700 var(--fs-lead) / 1.2 var(--font-display); color: var(--text); }
.ask-text { margin-top: var(--sp-1); font: 400 var(--fs-body) / 1.45 var(--font-ui);
            color: var(--muted); }
.ask-actions { display: grid; gap: var(--sp-2); margin-top: var(--sp-4); }
```

The text shows at most three lines, then an ellipsis. Buttons in a speech card are `.btn.wide`,
the main one first.

### 3.5 Fields

```css
.field { height: 40px; padding: 0 var(--sp-4); border-radius: var(--r-pill);
         border: 1.5px solid var(--field-line); background: var(--surface); color: var(--text);
         font: 400 var(--fs-ui) / 1 var(--font-ui); }      /* 44px and --fs-lead in the phone block */
.field::placeholder { color: var(--muted); }
textarea.field, .composer { height: auto; border-radius: 20px; padding: var(--sp-3) var(--sp-4); }
```

Focus, for every control: `outline: 2px solid var(--info-dot); outline-offset: 2px`.

### 3.6 Segmented control

Used for the Agents and Files switch, the page tools, the levels of a space, and the sections of
an agent's settings.

```css
.seg { display: inline-flex; gap: var(--sp-1); padding: 4px; border-radius: var(--r-pill);
       background: var(--surface-2); }
.seg button { height: 32px; padding: 0 var(--sp-4); border: 0; border-radius: var(--r-pill);
       background: transparent; color: var(--muted);
       font: 600 var(--fs-ui) / 1 var(--font-display); }      /* 40px in the phone block */
.seg button[aria-selected="true"] { background: var(--accent); color: var(--accent-contrast); }
```

### 3.7 Agent row

`[crew 40] [name / line] [state or count]`, 56 px high on desktop and 68 px on the phone (crew
52). The name is `600 var(--fs-ui) var(--font-display)`, the line `--fs-caption` in `--muted`,
one line with an ellipsis. The selected row has `--active` as ground and `--r-control` corners.
Which line and which class a row gets is in SPEC S3.2. Its "Right side" column changes:

| SPEC S3.2 row | Right side in this look |
| --- | --- |
| 1 and 2 (waiting, review) | `.state.needs` "Needs you" |
| 3 (failed) | `.state.needs` "Needs you" |
| 4 (working) | `.state.working` "Working" |
| 5 (unread) | `.count.strong` with the number |
| 6, 7, 8 | nothing |

A quiet row keeps its character: there is no small quiet variant in this look. On desktop the
sidebar is too narrow for the state words when the name is long: then the state mark shows only
its dot, and the row's line says the state.

### 3.8 Section heading

`h2.sec`: `700 var(--fs-h2) / 1.2 var(--font-display)`, `--text`, with `var(--sp-6)` above and
`var(--sp-3)` below. A quiet action at its right is a `.btn.quiet.small`.

## 4. Screens

### 4.1 The desktop shell

The window's ground is `--bg`. Three cards stand on it with `--gutter` between them and to the
window's edges: the sidebar, the page, the work pane (SPEC S2). On Home there is no work pane
and no page card: Home's blocks stand on the ground themselves.

### 4.2 Sidebar

Structure as in SPEC S3.3, with these values: the vault's name in `700 var(--fs-lead)
var(--font-display)`; the search field is a `.field`; nav rows are 40 px high with a 20 px icon,
`600 var(--fs-ui) var(--font-display)`, their count at the right, the selected one on `--active`
with `--r-control`; the Agents and Files switch is a `.seg` that fills the width; agent rows as
in L3.7 under group headings in `--fs-caption` `--muted` when there is more than one group.

### 4.3 Home

Route `#/today`. The blocks, in order. Each is hidden when it is empty.

1. **Head.** The date in `--fs-lead` `--muted`. Under it `h1.home-title` in `800
   var(--fs-display) / 1.1 var(--font-display)`: "N things need you", "1 thing needs you" or "All
   quiet" (the count as in SPEC S4.1). On desktop the capture field (SPEC S3.7, a `.field`
   360 px wide) stands at the right of the head, on the headline's baseline. On the phone it
   stands under the headline at full width.
2. **The stage** (`section.stage`). The first three things that need the owner, in the order
   `renderToday()` uses today. Each is an `.ask`: a speech card (L3.4) and under it the
   character of the agent that asks, size 170, `.grounded`, centred under the card. Desktop:
   three equal columns with `var(--sp-6)` between them, cards aligned at the top, characters on
   one baseline. With one or two asks the columns keep their width and start at the left.
   What a card says, by kind:

   | Kind | Name line | Text | Buttons | Pose |
   | --- | --- | --- | --- | --- |
   | reply | `<agent>` | the conversation's title | Reply (primary) | replied |
   | waiting | `<agent>` | Waits for your approval: `<title>` | See why (primary) | needs |
   | failure | `<agent>` | A run failed: `<title>` | See error (primary) | needs |
   | outside its folder | `<agent>` | Changed a page outside its folder: `<path>` | Review (primary) | needs |
   | definition | `<agent>` | Its triggers or write access changed outside Peers | Review (primary) | needs |
   | lost | `<agent>` | Lost what it looks after: `<path>` | Fix (primary) | needs |
   | note, unresolved | Vault | A note lost its place: `<instruction>` | Redraw (primary) | needs |
   | note, failed | Vault | A note failed: `<instruction>` | Open page (primary) | needs |
   | invalid | Vault | An agent definition can't be read: `<reason>` | none | needs |

   The three kinds with no agent of their own are spoken by the vault's agent (the pebble). A
   click on a card does what the same row does today.

   Phase A adds two kinds and changes one. They stand first on the stage, questions before
   approvals, and the kinds above follow in their order:

   | Kind | Name line | Text | Buttons | Pose |
   | --- | --- | --- | --- | --- |
   | question (task A6) | `<agent>` asks | the question, in `600 var(--fs-lead) var(--font-display)` and `--text` | one button per answer, at most three, the first one primary | needs |
   | waiting, with its request (task A3) | `<agent>` | what it asks to do, one or two lines | Allow once (primary), Deny | needs |

   A click on such a card, outside its buttons, opens the conversation.

   At most the first two cards on the stage use a `.primary` button; the third uses a plain
   `.btn.wide` (L3.1).
3. **More that needs you** (`section.more-asks`), only when there are more than three: a card
   with one compact row per remaining thing: `[crew 40] [name / text, one line] [button,
   .btn.small]`, hairlines between rows.
4. **Working now** (`section.working-now`): one card per working agent, at most two, then a
   quiet line "and N more". A card: `[crew 96, .grounded]`, "`<agent>` is working" in `700
   var(--fs-lead)`, one `--muted` line with what it does when the app knows it and "Working…"
   when it does not, and a `.btn.small` "Stop" that does what "Stop" does in the chat's menu.
   A click on the card opens the agent's chat.
5. **Resting** (`section.resting`): `h2.sec` "Resting", then every agent that is neither on the
   stage, nor in "More that needs you", nor working, nor archived: `[crew 72, .grounded]`, under
   it the name in `600 var(--fs-ui) var(--font-display)` on one line with an ellipsis, under
   that one `--fs-caption` `--muted` line (the row's line from SPEC S3.2 when it has one, else
   nothing). A grid of columns 128 px wide that wraps. More than two rows: show two and a
   `.btn.quiet.small` "Show all N". A click opens the agent, as a click on its row does.
6. **Changed since you looked**, **Next actions** (phase 5) and **Coming up**: each is a `.card`
   with an `h2.sec` inside and rows as in SPEC S3.6 and S4.1. On desktop they stand side by side
   in a grid of columns at least 320 px wide. On the phone they stack.

When nothing needs the owner, the stage is absent, the headline says "All quiet", and "Resting"
moves up under the head with characters at size 96.

Desktop: the stage's cards and "Working now" share the width as in `desktop-home.jpg`: the
stage takes the full width, and "Working now" stands at the right of "Resting" in a column
360 px wide when there is a working agent.

Phone, in order: head; the first ask as a card at full width with its character, size 200,
`.grounded`, centred under it; the other asks as compact rows in one card (crew 52); Working
now; Resting as one row that scrolls sideways (crew 56); the three cards of block 6.

### 4.4 The page

The page is a white card on the ground (`--r-card`, `--shadow-card`). Its header stands above
the card, on the ground: `[crew 52] [crumbs in --fs-caption --muted / agent name in 700 var(--fs-h1)
var(--font-display)]`, then the tools of SPEC S3.8 as a `.seg`, and the "more" button. When the
page has no owner agent, the header has no character. Inside the card, under `.page-title`, the
change or author line of SPEC S3.8 (`.page-meta`) is plain `--muted` text, not a pill. Page text
is `--fs-read` in `--font-read`, in a column at most 720 px wide.

### 4.5 Work pane and chat

Structure as in SPEC S3.9. The pane is a card. Header: `[crew 52] [name in 700 var(--fs-lead) /
state mark or the conversation's title]`. Thread: the owner's messages are bubbles at the right:
`--accent` ground, `--accent-contrast` text, 20 px corners, at most 80% of the width. An agent's
turn is plain `--text-2` text at the left with `crew 28` beside its first line, in the agent's
current pose. A result or notes card is a `.card` inside the pane (L3.3). The live line while an
agent works: a `.state.working` mark with "Working…". The composer is a `.composer` box with the
field, the model chip (a `.chip` with `--surface-2` ground and no border) and the `.send-btn`.

### 4.6 Phone

- Tab bar: `--panel` ground, a `--line` hairline on top, four tabs. A tab is an icon (24 px)
  over a label (`600 var(--fs-tab) var(--font-display)`), `--muted`. The active tab is `--text`
  and stands on an `--active` pill, 64 px wide and 52 px high with `--r-control` corners.
  SPEC S7 `tabbar.indicator` becomes: the pill fades in on the new tab over 150 ms.
- Screen titles on tab roots ("Your team", "Files"): `800 var(--fs-h1) var(--font-display)`.
- The agents list: group chips (`.chip`, SPEC S3.13) under the title, then one card with the
  agent rows (L3.7).
- Top bar on pushed screens (SPEC S3.10): Back, `[crew 28] [title]`, "more".
- The chat is a pushed full screen. `phone-chat.jpg` shows it as a sheet over the page: that is
  the stretch task T3.8.

### 4.7 Night

Night uses the night column of L1.1 and nothing else changes. Characters keep their colours.
The main button is white with navy text, because `--accent` is white at night.

### 4.8 Settings and the smaller screens

Agent settings (SPEC S4.3): the header is `[crew 96, .grounded] [name in --fs-h1 / one status
line] [Chat, .btn.primary]`. The colour choice shows the twelve colours as characters of the
agent's own shape in the quiet pose, size 40, the chosen one on `--active`. Settings (SPEC S4.4),
Tasks (S4.5), search (S4.6), the pairing screen, menus and dialogs use the cards, fields and
buttons of section 3 and need no other values.

## 5. What the pictures show that the app cannot do yet

| In the pictures | Today | What to build, and when |
| --- | --- | --- |
| Answer buttons on a request ("Allow once", "Deny") | The app knows that an agent waits, not what it asks. The owner approves in the agents' T3 | Phase A, tasks A1 to A3. Until then the card says "See why" |
| A question with answers to pick ("Move QA to Mon 7 Dec") | Agents cannot ask with options | Phase A, tasks A4 to A6. Until then the card says "Reply" |
| "Rebuilding the timeline · step 2 of 3" and the list of steps in the chat | The app knows only that an agent is working | Not planned. The card and the chat say "Working…" (T5.4 adds the latest line) |
| The tabs Chat, Comments and Activity in the work pane | The pane is the chat | Phase 7 (T7.10, T7.11) |
| "Open in T3" | Not built | T5.7 to T5.9, optional |
| The switch Space, Notes, Sources, "Fresh", "Version 14", "Comment" | Not built | Phase 7 |
| Quick replies ("Looks good", "Undo that") | Not built | Phase A, task A6 |
| "Files" as a row beside Home, Inbox and Tasks | Files is one side of the Agents and Files switch (SPEC S3.3) | Stays a switch |
| The chat as a sheet on the phone | A pushed screen | T3.8, stretch |
| The agent "Home" in dark slate, "Reading notes" as an arch | Colours and shapes come from L1.2 and L2.1 | As this file says |

## 6. Copy

SPEC S6 stands. Added for this look:

| Where | Text |
| --- | --- |
| State marks | Needs you, Working, Replied |
| Home sections | More that needs you, Working now, Resting, Changed since you looked, Next actions, Coming up |
| Working card | `<agent>` is working / Working… / Stop |
| Resting, more than two rows | Show all N |
| Phone agents tab title | Your team |
