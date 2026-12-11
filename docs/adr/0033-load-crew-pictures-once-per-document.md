# ADR 0033: Load crew pictures once per document

## Status

Accepted.

## Context

Crew faces use a grey PNG for their hard-light background and for their alpha mask. On
WebKit the background uses a no-CORS request and the mask uses CORS. Applying them to
new elements repeatedly fetched the same PNG. The service worker answered those requests
from its cache when it controlled the page. See the [W1 measurements](../../scripts/crew-request-probe.md).

## Decision

Request vault state before starting the independent loads for the sixteen faces and
two props, so stalled pictures cannot occupy the connections needed for startup. Use separate
object URLs for a face's background and mask at each drawn size and display, backed by
the same PNG bytes. WebKit can reuse a softer raster when a 56 px face and a 52 px face
share their URLs. It can also reuse a raster after display metrics change. Let CSS
rasterize each size. Props use one object URL per size and display.

A face built while its PNG is pending or has failed uses the original CSS URL. Once
its PNG is ready, the next redraw uses the local URLs.

## Consequences

The document retains the PNG blobs, preloaded images and local URLs for the sizes and
displays it has drawn. The browser releases the URLs when the document ends.

The server's PNG responses still use `no-cache` and ETags. An updated service worker
preloads the release's images into a new shell cache and removes the previous cache on
activation. An open WebKit page picks up changed art on its next load after worker
activation. Before this change, WebKit could pick it up at the next redraw. Release
changes to the PNGs need a shell version bump.
