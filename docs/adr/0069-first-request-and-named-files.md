# 0069. Ask for state early and name the packaged files by content

**Accepted.** Extends [0043](0043-packaged-rooms-client.md) and [0059](0059-one-design.md).

On a phone away from home the wait to open Peers was mostly the network. Every
visit checked three files that had not changed. The first request for data
waited until the whole client script had arrived. Replies with the file list
and Home went out uncompressed.

**Compress JSON replies.** Replies of 1,400 bytes or more use Brotli, or gzip
when the browser does not offer Brotli. They still say `no-store`, and neither
the server nor the service worker keeps them. Event streams and vault files are
unchanged. Compression can leak a secret when an attacker both adds text to a
reply and watches its size from another site. Peers refuses cross-site requests
and its session cookie is never part of a reply, so the reply sizes say nothing
that opening the page would not.

**Name packaged files by content.** The built page asks for the script, the
stylesheet and the two start scripts with the hash of their content. The server
answers `immutable` only when the hash matches the bytes it sends. Any other
address is checked on every visit, as before, so a tab from before an update
gets the current file and does not keep it under the old name. The service
worker follows the same rule for the stylesheet. It still never keeps scripts;
the browser's own cache does. The page itself is always checked. The package
includes a Brotli copy of the script and the stylesheet. The server uses a copy
only if it unpacks to the file beside it.

**Ask for state early.** `web/boot-state.js` is a small script that runs before
the client arrives and asks for the state the client will need. The client takes
that answer once, only if it is the request it was about to make. If the script
is late, it asks for nothing. A lost request is made again. Live events continue
from the position in the answer, so an early snapshot misses nothing.

**Draw once.** The client chooses the route before it builds the panes. Opening
a note no longer builds Home first. A refresh that returns the same file list,
people, layout or agents leaves the panes alone. Agent rows say "2 min ago", so
equal rows are redrawn once a minute has passed.

Simulated phone with a 4× slower processor, 10 Mbit/s and 40 ms of delay each
way, on a vault with about 36 agents and 700 notes. Home is the mean of two
medians of three visits, a note is the median of four. The versions ran in turn
on a busy computer, so treat the times as a guide. The sizes are exact.

| Measure | Before | After |
| --- | ---: | ---: |
| Home, first visit | 951 ms | 789 ms |
| Home, later visits | 625 ms | 560 ms |
| A note, first visit | 1,302 ms | 910 ms |
| A note, later visits | 842 ms | 580 ms |
| Data, first visit to Home | 674 kB | 457 kB |
| Data, later visits to Home | 165 kB | 22 kB |
| Script time for 8 refreshes without a change | 239 ms | 17 ms |
