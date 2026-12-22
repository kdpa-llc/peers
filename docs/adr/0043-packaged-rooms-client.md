# ADR 0043 — Share one installed browser module and keep Rooms optional

## Status
Superseded by [ADR 0059](0059-one-design.md): the package now holds one built shell, and the client
it replaced is gone. The reasons for a built shell stand. Amended [ADR 0002](0002-plain-module-web-client.md) and [ADR 0033](0033-load-crew-pictures-once-per-document.md).

## Context
The original type-stripped modules are convenient for source checkouts and have no client framework. The Rooms comparison on a phone-sized viewport showed that downloading more than a hundred resources and parsing the entire module graph on every load missed the startup budget. Compression reduced the transfer size. Warm starts still had a network round trip for each group of module checks. On a plain URL, importing the new features added 17 requests even when they were inactive. Both clients were measured on a simulated phone with a 4× slower processor, 10 Mbit/s and 40 ms of delay each way. Medians of five visits:

| Measure | Before packaging | Original design, packaged | Rooms |
| --- | ---: | ---: | ---: |
| First visit until Home is usable | 3,071 ms | 1,636 ms | 791 ms |
| Later visits | 1,646 ms | 629 ms | 361 ms |
| Requests on a first visit | 111 | 47 | 28 |
| Data on a first visit | 2,798 kB | 1,302 kB | 485 kB |

## Decision
Run the packaging step after TypeScript compilation. It builds one ES module, combines CSS in the same cascade order and makes smaller WebP copies of the existing crew illustrations. The originals, public module paths and shared parsers stay in the package. The two build tools, esbuild and @napi-rs/canvas, are development dependencies. Neither runs in the browser or needs to be installed separately by a vault owner.

The installed server chooses the entry independently of the viewer’s permissions.

- With no `rooms` parameter it uses the single module in the original HTML. The stylesheets and PNG pictures are unchanged. A tab keeps its existing choice of features.
- With `?rooms=all` or `?rooms=1` it uses the same module with the combined CSS and smaller art. Each feature still requires the server to offer it.
- Explicit `?rooms=off`, partial selections and a complete server withdrawal use the original individual modules. This keeps an independent fallback if a package build fails. Missing entry files also fall back to the source shell.

A source checkout uses individual modules. Set `PEERS_ROOMS_ASSETS=built` after building to exercise the installed paths locally, or `PEERS_ROOMS_ASSETS=source` to force the source shell.

Serve compressible static text with response validation and the correct encoding variance. Art URLs include the digest of the encoded bytes. Only matching art qualifies for immutable caching. The worker keeps presentation resources separate from current JavaScript and authenticated responses. It must never serve stale vault data as proof that a write succeeded. An opted-in Home request can include its first user-scoped snapshot in the authenticated state response, avoiding another round trip.

## Consequences
The build must run on a platform supported by both development tools. Updating the shell, stylesheet order or art requires a fresh build. Generated output stays in `dist/` and is part of package smoke testing. Source and packaged checks cover different risks. The upgrade check also exercised an already controlled tab, the prior API and withdrawal of all or part of the trial. It used a disposable baseline and never touched a real profile.
