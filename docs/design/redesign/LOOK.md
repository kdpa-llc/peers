# The look

Peers draws every agent as a small soft toy character, and its face shows its state. The app
round the characters is calm: a pale sea ground, white cards, dark ink text and one green for
the thing to press. Home has a small coast with the sun by day and the moon by night.

This file gives the values and the recipes. The [Rooms guide](rooms/IMPLEMENTATION.md) and
[PRODUCT.md](../PRODUCT.md) say what each screen does. Sections are numbered so code comments
can cite them (L2.4 is section 2.4 of this file). Screenshots of every main screen are in
[docs/design/screenshots/](../screenshots/).

## 1. Tokens

All tokens live in [`web/styles/tokens.css`](../../../web/styles/tokens.css). Day is `:root`.
Night is `:root[data-theme="night"]`. [Spaces](../../../web/kit/kit.css) use the same values, so
a page an agent builds matches the app. A [test](../../../tests/contrast.test.ts) keeps the two
files and this table the same.

### 1.1 Colour

| Token | Day | Night | Use |
| --- | --- | --- | --- |
| `--bg` | `#F1F6F8` | `#0B1620` | The ground of the window and of the phone |
| `--surface` | `#FFFFFF` | `#142432` | Cards, inputs, lists, popovers, menus |
| `--panel` | `var(--surface)` | `var(--surface)` | App frames. The same colour as `--surface` |
| `--surface-2` | `#EDF3F6` | `#203442` | Quiet fills: a segmented track, a count, a chip inside a card |
| `--hover` | `rgba(16, 38, 56, 0.045)` | `rgba(241, 245, 249, 0.06)` | A row under the pointer, and the ground of a changed block |
| `--active` | `#D8F4EC` | `#133D3A` | The selected row, the active tab |
| `--text` | `#102638` | `#F1F7FA` | Main text |
| `--text-2` | `#2F4759` | `#D3E0E8` | Running text in cards and chat |
| `--muted` | `#4E6375` | `#B3C6D3` | The lowest level allowed for text |
| `--faint` | `#62788A` | `#8CA5B5` | Icons and marks that are not text |
| `--line` | `#DEE8ED` | `#2A404E` | Hairlines between rows |
| `--line-strong` | `#C2D2DB` | `#3C5665` | The border of a card inside a panel |
| `--field-line` | `#62788A` | `#A5BFCE` | The border of things you type into or tick |
| `--edge` | `#18746A` | `#90CEBF` | The focus ring and the border of a choice |
| `--accent` | `#00675F` | `#8AEBD7` | Main buttons and the selected segment |
| `--accent-contrast` | `#FFFFFF` | `#082925` | Text on `--accent` |
| `--accent-text` | `#006259` | `#87EAD4` | Links and quiet buttons |
| `--accent-soft` | `#EBFAF5` | `#163032` | A soft green fill |
| `--message` | `var(--accent)` | `#155B56` | Your own messages in a chat |
| `--on-message` | `var(--accent-contrast)` | `#F0FFFA` | Text on `--message` |
| `--answer` | `#FFFFFF` | `#26534D` | An answer you can pick |
| `--answer-rim` | `transparent` | `#6BA69C` | The border of that answer |
| `--attention` | `#A84A06` | `#FDBA74` | Text that says an agent waits for you |
| `--attention-dot` | `#EA580C` | `#FB923C` | The dot beside that text |
| `--attention-soft` | `#FFF4E8` | `rgba(251, 146, 60, 0.15)` | A soft fill behind it |
| `--warning` | `#FFF3D8` | `#382811` | The ground of a caution, such as a changed source |
| `--warning-ink` | `#754613` | `#FFDA95` | Text on `--warning` |
| `--working` | `#047857` | `#34D399` | Text "Working" |
| `--working-dot` | `#0C8C5D` | `#34D399` | The dot beside it, spinners, done ticks |
| `--info` | `#1B55BA` | `#9DC6FF` | Text "Replied" and the dot beside it |
| `--info-dot` | `#18746A` | `#90CEBF` | Focus rings |
| `--danger` | `#A9291B` | `#FFAB9F` | Failed runs, overdue dates, destructive buttons |
| `--danger-soft` | `#FEF2F2` | `rgba(248, 113, 113, 0.15)` | A soft fill behind them |
| `--success` | `#047857` | `#34D399` | A comment that was applied |
| `--ink` | `#2563EB` | `#7CB3FF` | Pen marks on a page |
| `--highlight` | `rgba(247, 195, 37, 0.38)` | `rgba(247, 195, 37, 0.30)` | Highlighted text |
| `--code-bg` | `#EDF3F6` | `#203442` | Code blocks |
| `--sky` | `#CEF1FB` | `#15334A` | The sky behind the Home title |
| `--sun` | `#BD6600` | `#FFE393` | The sun and moon marks beside a date |
| `--scrim` | `rgba(15, 23, 42, 0.28)` | `rgba(0, 0, 0, 0.55)` | Behind a sheet or a dialog |
| `--toast-bg` | `#18233A` | `#F1F5F9` | Toasts |
| `--toast-fg` | `#FFFFFF` | `#0D111A` | Text on toasts |
| `--shadow-rest` | `0 2px 5px rgb(20 54 73 / 5%), 0 0 0 1px rgb(20 54 73 / 4%)` | `0 2px 7px rgb(0 8 16 / 16%), 0 0 0 1px rgb(182 236 245 / 6%)` | A small control or a list at rest |
| `--shadow-lift` | `0 5px 16px rgb(18 54 70 / 9%), 0 1px 4px rgb(18 54 70 / 7%)` | `0 4px 15px rgb(0 6 14 / 30%), 0 0 0 1px rgb(180 237 250 / 9%)` | The card you act on now |
| `--shadow-card` | `0 1px 2px rgba(15, 23, 42, 0.04), 0 4px 16px rgba(15, 23, 42, 0.045)` | `0 1px 2px rgba(0, 0, 0, 0.35), 0 6px 20px rgba(0, 0, 0, 0.25)` | Cards that sit on `--bg` |
| `--shadow-pop` | `0 14px 36px rgba(15, 23, 42, 0.14), 0 2px 6px rgba(15, 23, 42, 0.07)` | `0 16px 40px rgba(0, 0, 0, 0.55), 0 2px 6px rgba(0, 0, 0, 0.3)` | Popovers, menus, toasts, sheets |
| `--crew-shadow` | `rgba(20, 33, 61, 0.22)` | `rgba(0, 0, 0, 0.5)` | The soft shadow under a character |

Rules:

- Green is the only strong colour of the interface. All other colour comes from the characters,
  the Home illustration and the state colours (attention, working, info).
- A state is always said in words. Its dot only repeats it.
- Text is at least 4.5:1 against its ground, and dots, icons and field borders at least 3:1.
  The contrast test checks the pairs the app uses, in both themes.
- A card inside a panel has no shadow and a `--line-strong` border.
- Alternatives without a recommendation have equal weight. Only one action per card is filled.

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

These colours are for characters only. Never use one for text, a button or a line.

### 1.3 Type

| Token | Value | Use |
| --- | --- | --- |
| `--font-display` | `ui-rounded, "SF Pro Rounded", -apple-system, BlinkMacSystemFont, system-ui, sans-serif` | The Home headline, screen titles, agent names, tabs |
| `--font-ui` | `-apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, "Segoe UI", Roboto, sans-serif` | Everything else in the interface, including buttons |
| `--font-read` | the same value as `--font-ui` | Page text |
| `--font-mono` | `ui-monospace, "SF Mono", Menlo, Consolas, monospace` | Code, file paths |

The rounded face shows in Safari on a Mac and an iPhone. Other browsers fall back to the
system sans, and that is accepted. No web font is added.

Sizes are written in `rem`, so they follow the text size set in the browser. The table gives
pixels at the usual setting of 16. Phone means a window under 820 px.

| Token | Desktop | Phone | Use |
| --- | --- | --- | --- |
| `--fs-tab` | 11 | 12 | Labels of the phone tab bar and the dock |
| `--fs-caption` | 12 | 13 | Meta lines, counts, tags |
| `--fs-ui` | 14 | 15 | Controls, list rows, menus |
| `--fs-body` | 15 | 16 | Chat text, card text, descriptions |
| `--fs-lead` | 17 | 17 | Names in cards, the question on a card, inputs on the phone |
| `--fs-read` | 17 | 17 | Page text |
| `--fs-h2` | 22 | 22 | Headings inside a page |
| `--fs-h1` | 30 | 26 | Screen titles such as Tasks and Settings |
| `--fs-home-title` | 34 | 34 | The Home headline |
| `--fs-display` | 48 | 34 | The largest size, for a page with one short line |

Sentence case everywhere, never uppercase labels.

### 1.4 Shape, space and sizes

| Token | Value | Use |
| --- | --- | --- |
| `--r-tiny` | 6px | Tags, keyboard hints, things under 24 px high |
| `--r-control` | 10px | Buttons, inputs, list rows, small cards inside a card |
| `--r-card` | 18px | Cards, the sidebar, the chat pane, popovers |
| `--r-room` | 20px | The large cards and lists on Home, Tasks, Files and Team |
| `--r-sheet` | 24px | Bottom sheets, dialogs, the command bar |
| `--r-pill` | 999px | Chips, counts and segmented controls |

Space: `--sp-1` to `--sp-8` are 4, 8, 12, 16, 20, 24, 32, 48 px.

Sizes: `--app-rail-w` 64px, `--tree-w` 280px (the sidebar, resizable), `--bot-w` 380px (the
chat, resizable), `--head-h` 56px, `--tap` 44px (the smallest touch target), `--gutter` 12px (the
gap between the window edge, the sidebar, the page and the chat on desktop).

Motion tokens are `--ease`, `--ease-out` and `--ease-sheet`. [MOTION.md](../MOTION.md) says when
to use each.

## 2. The crew

### 2.1 Shapes and poses

Sixteen pictures: four shapes in four poses, shipped in `web/crew/`.

| Shape | File prefix | Who gets it |
| --- | --- | --- |
| Soft cube | `cube` | Agents of the first group |
| Soft ball | `ball` | Agents of the second group |
| Soft arch | `arch` | Agents of the third group |
| Soft pebble | `pebble` | The vault's own agent, and agents with no group |

Groups are the top folders that hold agents. They take the shapes in the order of the sidebar:
first cube, second ball, third arch, and a fourth group starts again with cube. The group is
also written in words as a heading or a chip, so the shape only repeats it.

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

`crew(bot, size, opts?)` in `web/ui/crew.ts` draws a character. Its signature:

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
nothing shows outside the figure.

The figure's box is the picture (512 px) scaled so that the body equals the element's box:
`inset: -33.334%` makes the figure 1.6667 times the box, and 1 / 0.6 is 1.6667.

A mask picture must come from the app's own address. Opened from a `file:` address the figures
stay invisible, so always look at them through the running server.

`.grounded` adds the soft shadow under a character that stands on the ground or on a card. Use
it at sizes of 72 px and above. Characters in rows and in the chat have no shadow.

### 2.4 Sizes

| Size | Where |
| --- | --- |
| 18 to 22 | Inline: a task row, the mention list, a page's author line |
| 28 | Beside an agent's turn in the chat, compact rows |
| 32 to 40 | Agent rows, the chat header, a request |
| 56 to 74 | The header of an agent's page, a choice of colour |
| 96 | An agent's settings, the empty chat |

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

The rules live in the stylesheets. This section says what each part is for, so a new screen
reuses it. Every control has at least a 44 px touch target on a phone, even when it draws
smaller.

### 3.1 Buttons

`.btn` is 36 px high with `--r-control` corners and a `--field-line` border. `.btn.primary` is
filled with `--accent`, `.btn.quiet` has no border, `.btn.danger` is for destructive actions,
`.btn.small` is 32 px high and `.btn.wide` fills the width.

- A button says what happens: Reply, Allow once, Send 2 comments.
- `.icon-btn` is a round button with an icon only. Every one has an `aria-label`.
- `.send-btn` sends and stops in the composer: a 40 px disc filled with `--accent`.

### 3.2 Chips, counts, tags, state marks

`.chip` is a 32 px pill, filled with `--accent` when it is chosen. `.count` is a number on
`--surface-2`, and `.count.strong` on `--accent`. `.tag` is a small label. `.state` is a dot with
a word: `.needs` "Needs you", `.working` "Working", `.replied` "Replied". A quiet agent has no
state mark.

### 3.3 Cards, sections and sheets

A `.card` on the ground is white with `--r-card` corners and `--shadow-card`. Inside a panel it
has a border instead. Home, Tasks, Files and Review share one section shape: a heading on the
ground, a link at its right, and one white list below. On a phone, sheets rise from the bottom
with `--r-sheet` on the top corners.

### 3.4 A question

The card shows one question, the exact answers the agent offered and who receives the reply.
Answers use `--answer` with equal weight. When the agent recommends one, a word says so. The
passage it cites is quoted under the question with a link to the source.

### 3.5 Fields

Inputs are 40 px high with a `--field-line` border. On a phone they use `--fs-lead`, so iOS does
not zoom. Focus is a 2 px outline with a 2 px gap.

### 3.6 Segmented control

`.seg` holds two to five choices of the same kind, such as Space, Notes and Sources. The chosen
one is raised.

### 3.7 Agent row

A character, the name, one status line and a state or a count. A long name or line ends in an
ellipsis. On desktop the line is short, so a large team fits.

## 4. Writing styles

- One file per part of the app, loaded in the order of the links in
  [`web/index.html`](../../../web/index.html). `shared.css` holds what several screens use.
- Use tokens. Add a token before you repeat a colour.
- Some rules start with `:root` or `:root[data-duo-mode]`. The prefix raises the weight of a
  rule that must win over an earlier file. Use it only for that.
- Phone rules sit under `max-width: 819px`. Positions of a foldable phone are attributes on the
  root element (`data-duo-mode`), set by [`web/lib/duo.ts`](../../../web/lib/duo.ts).
- Check Day, Night, 200% text, forced colours and reduced motion.
