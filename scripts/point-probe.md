# C1b Point probe

Base `e6650b9`. Probed with a disposable demo vault on port 29500. Chromium and
WebKit ran one at a time.

| Probe | What happens on the base |
| --- | --- |
| Space, mouse | Hover adds `pk-picked`. Mouse down opens nothing. The release click opens the card sheet. Moving away clears the outline while the sheet is still open. Dragging within the card selects text and the release click also opens a card sheet. |
| Space, touch | From a clean card, finger down leaves it unoutlined. On release, `mouseover` outlines it and the click opens the sheet. A Chromium phone swipe scrolled 137 px, issued `pointercancel` and sent no click. WebKit was tested with taps. |
| Space link | In Point the card sheet opens, the link's own handler sees no click and the frame's address stays put. In Read the same link follows its fragment. Both engines, mouse and touch. |
| Keyboard on a card | The card is outside the tab order. Start Point with C, focus a button or link in the card and activate it. Enter on the demo card's citation button opened the comment sheet in both engines. |
| Markdown and Org | Paragraphs and in-body headings have `data-line`. Markdown list items and their inner spans have it, as do code wrappers. A promoted first heading becomes the page title outside the body without `data-line`. In both parsers the table wrapper has lines and neither header nor body rows have them. |
| Text and app folder | A `.txt` file has one `pre.plain-text` with no lines marked. A Markdown file inside an app folder still has blocks when opened as a note. The space's HTML entry renders in an iframe with cards. |
| Triple click | Both engines selected a paragraph and returned the next heading element at offset zero as the range end. `onSelection` searches from that element's parent, the article, and finds no ending block. The sheet stayed closed. With a nested list next in Chromium, it opened because the end's parent had `data-line`, even though the selected text stopped before the list. |

The note, text, PDF and picture start with Pen and offer Pen, Arrow and Erase.
A space starts with Point alone. The note tool controls have no Point. Sideways
More has a Comment toggle and no individual tool choices. A note draft pin's
`select` sheet says Selection. The ink layer takes pointer events only during
drawing or erasing. Markdown table parsing is in `markdown.ts`. Org table
parsing is in `org.ts`.

## What the agent received

The fixture put identical paragraphs at lines 1 and 5, with distinct adjacent
text around line 5. The draft used `tool: "select"`, `lines: [5, 5]` and
`quote.exact: "Same twin paragraph."`. Each send used the real annotations API.
The agent line numbers below come from the demo engine's saved input.

| Edit after the draft | Quote | Sent to |
| --- | --- | --- |
| None | Whole block as from `quoteIn`, with empty context | Line 5 |
| None | Whole block with prefix and suffix from its neighbours | Line 5 |
| Insert a paragraph above both twins | Empty context | Place lost |
| Insert a paragraph above both twins | Prefix and suffix | Line 7 |
| Rewrite the picked twin | Prefix and suffix | **Line 1, the other twin** |
| Rewrite both twins | Prefix and suffix | Place lost |
| Insert above both twins | Put adjacent blocks inside `exact` | Lines 5 to 9, including the neighbours |

`resolve` trusts the stored lines when the hash matches. After an edit it calls
`locate`, which checks the prefix and suffix only when `exact` has multiple
hits. Any quote confined to the picked paragraph also occurs in its twin.
Putting unique surrounding text in `exact` broadens the range and the quote
the agent receives. A check in the browser would race a file write before
Send reads the file. Correct targeting needs a server-side resolver change.

The block tree also goes to the citation reader, app page and task APIs, and
chat rendering. Search and history read source text. This commit records the
probe only. The brief's stop rule applies before any Point changes.
