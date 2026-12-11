# C2 space comment probe

Start: `b25d72dd`. Chromium and WebKit used a disposable demo on port 45002.

- The old kit reports cards and takes a Point click in the frame, posting `comment` with a
  card and its viewport rect. A kitless space reports neither. `C` still selects Point, but
  the iframe owns the click and the parent has no target. Its header waits for `space-ready`
  and its dock waits for that or Point. A parent overlay while kitless Point is active can
  pick the whole frame. Non-space apps have no tools. The list's `hasPin` currently requires
  a discovered card for every app comment, so a cardless comment never appears under Open.
- The probe card contained an entity-escaped span, a break, a script, a style, a hidden
  element, an SVG text label and a pin. Both engines returned
  `A & B C ' DNextScriptstyle {}HiddenChart12` as raw text. Rendered text had separate lines
  for the span, Next, Chart and 12. The server currently reads no card text at send.
  Use the same explicit text projection on both sides: decode entities, skip inert/hidden
  markup and the kit's pin, keep SVG text labels, and put a space at block and break
  boundaries. The stored HTML can verify authored cards and text. Script-drawn content and
  stylesheet-driven visibility require a browser, which the send path does not run.
- At the start commit, the note's active right end models the space's proposed tools.
  With a synthetic `Send 99`, it fit both 1048 px mouse and 1070 px touch canvases at right
  step 6. Switch coordinates and the 56 px header height matched the space at rest
  exactly in each browser. Book emulation with 464/23/464 px segments measured a 394 by
  80 px header, took step 7 for the tools, and retained the same switch bounds.
- The 320 px dock with the existing four-tool layout fit seven 44 px controls in a
  312 by 52 px pill, with separate `12 open` and `Send 99` labels. The space's old dock is
  288 px wide there. Reuse the four-tool dock and flatten its existing nested CSS.
  The two labels were set as width probes because the actual tray caps a batch at 50.
- The outer page's active element was the iframe. C, P, A, E, V, Ctrl+Enter and both Escape
  presses delivered keydown only to the inner document. The old kit handled only the
  first Escape in Point and left focus in the iframe. The shared sheet can keep focus
  there for selections and the kit can relay a small command vocabulary, including Escape
  after the sheet has closed.
- The guide is 205 lines. Contract rules 1, 3, 6 and 11–15 allow reading static source under
  the path policy and routing validated frame events through the existing comment actions.
