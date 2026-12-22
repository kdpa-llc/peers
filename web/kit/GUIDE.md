# Building a Peers Space

A space is a designed HTML page you build from your notes. The owner reads the space first,
answers its questions, comments on cards, and can step down into your notes and sources to check
any claim. Keep the space short, honest, and easy to scan on both a laptop and a phone.

## The three things every space must have

Peers checks your entry page as text before trusting it. Include all three:

1. **Link the kit and helper in `<head>`:**
   ```html
   <link rel="stylesheet" href="_peers/kit.css">
   <script src="_peers/peers.js"></script>
   <script src="_peers/kit.js"></script>
   ```
   The kit follows Peers' theme on `<html data-theme>` and its design's colours. Your own tokens win.

2. **One status sentence in `<head>`:**
   ```html
   <meta name="peers-status" content="On track for March 14; waiting on a pricing decision.">
   ```
   Keep it one plain sentence, at most 200 characters. Home shows this line for your space.

3. **Cards with `data-card` and `data-from`:**
   Every card in the entry page must carry:
   - `data-card="<id>"` — unique on the page, lower-case letters, digits, and dashes only
     (for example `timeline`, `next-actions`, `budget-2026`). Its title comes from its `<h2>`
     (or a `data-title="..."` attribute if there is no `<h2>`).
   - `data-from="<paths>"` — the vault paths of the notes the card came from, each with an
     optional `#Heading`, separated by `;`. Every path must exist in the vault and be readable
     by your space's `peers.app.json`.
   ```html
   <section class="pk-card" data-card="timeline"
     data-from="Projects/Website Relaunch/Launch plan.md#Milestones">
     <div class="pk-card-h">
       <h2>Timeline</h2>
       <button type="button" class="pk-from">from Launch plan</button>
     </div>
     ...
   </section>
   ```

Never put a number or fact on a space that is not in one of the notes named in `data-from`.
Update one card at a time when its notes change, and leave unrelated cards alone.

## Kit classes

Use these classes from `_peers/kit.css`. Do not invent custom colours or fonts; if you need a
CSS variable, use the kit's tokens (`--text`, `--muted`, `--surface`, `--surface-2`, `--line`,
`--accent`, `--success`, `--attention`, `--danger`).

| Class | Use | Small example |
| --- | --- | --- |
| `pk-space` | Outer page column | `<main class="pk-space">...</main>` |
| `pk-eyebrow`, `pk-title`, `pk-lead` | Header above stats and cards (`pk-title` states the goal or current focus rather than repeating the agent's name) | `<div class="pk-eyebrow">Projects</div><h1 class="pk-title">Relaunch on March 14</h1><p class="pk-lead">Summary.</p>` |
| `pk-stats`, `pk-stat` (`pk-k`, `pk-v`, `pk-d`, `pk-up`, `pk-warn`, `pk-down`) | Row of 3–4 key numbers: label, value, and neutral (`pk-d`), positive (`pk-up`), warning (`pk-warn`), or over/negative (`pk-down`) note | `<section class="pk-stats"><div class="pk-stat"><div class="pk-k">Open</div><div class="pk-v">3 <small>of 5</small></div><div class="pk-d pk-up">2 closed</div></div></section>` |
| `pk-grid`, `pk-col` | Two-column card layout (one column on phone) | `<div class="pk-grid"><div class="pk-col">...</div><div class="pk-col">...</div></div>` |
| `pk-card`, `pk-card-h`, `pk-from` | Card, its title row, and its trail button | `<section class="pk-card" data-card="notes" data-from="..."><div class="pk-card-h"><h2>Notes</h2><button type="button" class="pk-from">from Plan</button></div></section>` |
| `pk-card pk-urgent`, `pk-q`, `pk-btns`, `pk-btn` (`pk-primary`, `pk-quiet`) | Decision or question for the owner | `<section class="pk-card pk-urgent" data-card="q1" data-from="..."><p class="pk-q">Ship Friday?</p><div class="pk-btns"><button class="pk-btn pk-primary" data-ask="Ship Friday.">Ship</button><button class="pk-btn pk-quiet" data-ask="Wait until Monday.">Wait</button></div></section>` |
| `pk-list`, `pk-li` (`pk-t`, `pk-when`, `pk-amt`, `pk-ok`, `pk-due`) | Structured list rows with marks, dates, amounts | `<div class="pk-list"><div class="pk-li"><span class="pk-ok">✓</span><div class="pk-t">Draft copy<small>Maya</small></div><span class="pk-when">Nov 21</span></div><div class="pk-li"><span class="pk-due"></span><div class="pk-t">Deposit</div><span class="pk-amt">$500</span></div></div>` |
| `pk-timeline`, `pk-ms` (`pk-done`, `pk-now`, `pk-pt`) | Horizontal milestones (`--done` sets bar width) | `<div class="pk-timeline" style="--done: 50%"><div class="pk-ms pk-done"><span class="pk-pt">✓</span><span class="pk-when">Mar 1</span><div class="pk-t">Kickoff</div></div><div class="pk-ms pk-now"><span class="pk-pt"></span><span class="pk-when">Mar 6</span><div class="pk-t">Lock</div></div></div>` |
| `pk-vbars` | Vertical bar chart (`--h` sets bar height) | `<div class="pk-vbars"><div><b>12</b><i style="--h: 48px"></i><span>Oct</span></div><div><b>18</b><i style="--h: 72px"></i><span>Nov</span></div></div>` |
| `pk-hbars` (`pk-over`) | Horizontal bars against a budget mark (`--w`, `--b`) | `<div class="pk-hbars"><div class="pk-over"><span>Food</span><i style="--w: 86%; --b: 80%"></i><b>$810 / $750</b></div></div>` |
| `pk-meter` | Progress bar (`--w` sets fill width) | `<div class="pk-meter"><i style="--w: 60%"></i></div>` |
| `pk-ring` | Progress ring (`--p` is 0–100) | `<div class="pk-ring" style="--p: 65"></div>` |
| `pk-pill` | Small state or source label | `<span class="pk-pill">On track</span>` |
| `pk-avatar` | Small round person or agent picture | `<span class="pk-avatar"><img src="maya.png" alt="Maya"></span>` |
| `pk-sources` | "Built from" footer line | `<footer class="pk-sources"><span>Built from</span><span class="pk-pill">Plan</span></footer>` |

`_peers/kit.js` manages `pk-pin`, `pk-picked`, `pk-commenting`, and the drawing layer.
Keep `data-card` IDs stable and write commentable words in the card's HTML. When a comment
is sent, Peers looks for its card and quoted words in that file.

## Answering buttons with `data-ask`

Use `data-ask` for a proposed message. The button itself cannot edit a file.

```html
<div class="pk-btns">
  <button type="button" class="pk-btn pk-primary"
    data-ask="Approve the $4,200 tile quote and update Budget.md.">Approve quote</button>
  <button type="button" class="pk-btn"
    data-ask="Ask the contractor for a second quote before deciding.">Get another quote</button>
</div>
```

Space Kit calls `peers.ask(text)`. The owner confirms the message before sending.
Start labels with a verb. Use at most one `pk-primary` button per card.

## Optional live data

A button with `data-open-page="Notes/Plan.org"` opens a vault page. For a rendered passage, add
`data-open-line` (one-based) and `data-open-hash` (lowercase SHA-256 of the original file bytes),
or call `peers.open(path, { line, hash })`. Changed notes open without a jump. Keep the `pk-from` trail.
For the exact open task at that line, add `data-open-task` or call `peers.openTask(path, { line, hash })`.
A card’s optional `data-source-hashes` lists one such hash per `data-from` entry in order, separated by semicolons.

You can enrich static cards on load using `window.peers` from `_peers/peers.js`
(`peers.tasks(folder)`, `peers.page(path)`, `peers.text(path)`, `peers.list(folder)`). Always
keep real fallback HTML in the file so the space reads immediately and passes Peers' static check.

## Complete example page

```html
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="peers-status" content="Demo ready for March 14; waiting on pricing page sign-off.">
  <title>Website Relaunch</title>
  <link rel="stylesheet" href="_peers/kit.css">
  <script src="_peers/peers.js"></script>
  <script src="_peers/kit.js"></script>
</head>
<body>
  <main class="pk-space">
    <div class="pk-eyebrow">Projects · Owner: Sam</div>
    <h1 class="pk-title">Relaunch on March 14</h1>
    <p class="pk-lead">Relaunching on March 14 with a clearer story and 0.8s mobile loads.</p>

    <section class="pk-stats" aria-label="Key numbers">
      <div class="pk-stat">
        <div class="pk-k">Go live</div>
        <div class="pk-v">Mar 14</div>
        <div class="pk-d">Content lock Mar 6</div>
      </div>
      <div class="pk-stat">
        <div class="pk-k">Pages approved</div>
        <div class="pk-v">2 <small>of 5</small></div>
        <div class="pk-d pk-warn">1 waiting on legal</div>
      </div>
      <div class="pk-stat">
        <div class="pk-k">Open tasks</div>
        <div class="pk-v">3 <small>of 5</small></div>
        <div class="pk-d pk-up">2 done this week</div>
      </div>
      <div class="pk-stat">
        <div class="pk-k">Mobile load</div>
        <div class="pk-v">0.8s</div>
        <div class="pk-d pk-up">Under 1.0s goal</div>
      </div>
    </section>

    <div class="pk-grid">
      <div class="pk-col">
        <section class="pk-card pk-urgent" data-card="decision"
          data-from="Projects/Website Relaunch/Launch plan.md#Open decision">
          <div class="pk-card-h">
            <h2>Pricing page decision</h2>
            <button type="button" class="pk-from">from Launch plan</button>
          </div>
          <p class="pk-q">Launch March 14 without the enterprise tier, or hold until March 17?</p>
          <p>Legal sign-off is expected March 9, three days after content lock.</p>
          <div class="pk-btns">
            <button type="button" class="pk-btn pk-primary"
              data-ask="Launch March 14 without the enterprise tier and update Launch plan.md.">Launch March 14</button>
            <button type="button" class="pk-btn"
              data-ask="Hold launch until March 17 for legal sign-off and update Launch plan.md.">Hold until March 17</button>
          </div>
        </section>

        <section class="pk-card" data-card="timeline"
          data-from="Projects/Website Relaunch/Launch plan.md#Milestones">
          <div class="pk-card-h">
            <h2>Timeline</h2>
            <button type="button" class="pk-from">from Launch plan</button>
          </div>
          <div class="pk-timeline" style="--done: 25%">
            <div class="pk-ms pk-done"><span class="pk-pt">✓</span><span class="pk-when">Feb 28</span><div class="pk-t">Copy draft</div></div>
            <div class="pk-ms pk-now"><span class="pk-pt"></span><span class="pk-when">Mar 6</span><div class="pk-t">Content lock</div></div>
            <div class="pk-ms"><span class="pk-pt"></span><span class="pk-when">Mar 11</span><div class="pk-t">Mobile QA</div></div>
            <div class="pk-ms"><span class="pk-pt"></span><span class="pk-when">Mar 14</span><div class="pk-t">Go live</div></div>
          </div>
        </section>
      </div>

      <div class="pk-col">
        <section class="pk-card" data-card="next-actions"
          data-from="Projects/Website Relaunch/Launch plan.md#Before we launch">
          <div class="pk-card-h">
            <h2>Next actions</h2>
            <button type="button" class="pk-from">from Launch plan</button>
          </div>
          <div class="pk-list">
            <div class="pk-li">
              <span class="pk-due" aria-hidden="true"></span>
              <div class="pk-t">Finish mobile QA<small>Maya</small></div>
              <span class="pk-when">Mar 11</span>
            </div>
            <div class="pk-li">
              <span class="pk-ok" aria-hidden="true">✓</span>
              <div class="pk-t">Trim contact form to 3 fields<small>Maya</small></div>
              <span class="pk-when">Nov 23</span>
            </div>
          </div>
        </section>
      </div>
    </div>

    <footer class="pk-sources">
      <span>Built from</span>
      <span class="pk-pill">Launch plan</span>
      <span class="pk-pill">Decisions</span>
    </footer>
  </main>
</body>
</html>
```

## Authoring a space in OpenUI Lang (`index.openui`)

Instead of hand-writing HTML, a space (or any app) may use `index.openui` (with `"entry": "index.openui"` in `peers.app.json`, or as the default when no `index.html` exists). Peers compiles `.openui` on the server into static Space Kit HTML with `_peers/kit.css`, `_peers/openui.css`, `_peers/peers.js`, and `_peers/kit.js` — so card comments, trail links, staleness checks, and `data-ask` buttons all work identically.

```openui
root = Space({
  title: "Launch overview",
  eyebrow: "Space",
  status: "Three tasks due before the March 15 launch; mobile QA is the only blocker.",
  lead: "Everything needed to ship on time.",
  sources: ["Launch plan", "Decisions"],
  children: [metrics, Grid([tasks, timeline], 2), actions]
})
metrics = Stats([
  Stat("Days to launch", "14", "Mar 15"),
  Stat("Open tasks", "3", "1 blocker", "warn"),
  Stat("Done this week", "7", "+4", "good")
])
tasks = Card("Next up", [
  List([
    ListItem("Finish mobile QA", "Maya", "Mar 11", false),
    ListItem("Trim contact form to 3 fields", "Maya", "Nov 23", true)
  ])
], { id: "next-up", from: "Projects/Launch/README.md" })
timeline = Card("Milestones", [
  Timeline([
    Milestone("Design lock", "Feb 28", "Approved", "done"),
    Milestone("Mobile QA", "Mar 11", "In progress", "now"),
    Milestone("Public launch", "Mar 15", "Planned", "next")
  ])
], { id: "milestones", from: "Projects/Launch/README.md" })
actions = Buttons([
  Button("Review blockers", @ToAssistant("Walk through the launch blockers"), "primary"),
  Button("Open launch plan", @OpenPage("Projects/Launch/README.md"))
])
```

