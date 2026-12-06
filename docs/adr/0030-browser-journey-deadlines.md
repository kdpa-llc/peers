# ADR 0030: Browser journey deadlines

## Status

Accepted.

## Context

The whole browser journey took 490 seconds on a quiet Mac. On a busy Mac it passed 91 stages before the 600-second watchdog stopped it. The phone New sheet stage alone took 123 seconds during a baseline run under load.

## Decision

Give each stage 240 seconds. Keep a 1,200-second watchdog for the whole run, including browser and server setup between stages. Report the stage name when either deadline fires. Both deadlines leave the individual browser assertions and their existing limits in place.

Unit benchmarks keep their elapsed-time budgets. The hostile Markdown, long reply, 1 MB scanner, search scan, startup guard, prune, and cold index checks keep their original samples. This keeps costs paid on first use in the measurement. Run shutdown, push ticks and stream revocation use their own short elapsed deadlines. The 30-second watchdog bounds waits for a fixture or completion signal.

The web API forwards caller cancellation to its deadline controller in all browsers. The first abort source determines the outcome. The deadline raises a 504 and the caller's cancellation carries its original reason. The request clears the timer and removes the forwarding listener when it settles.

## Consequences

The stage limit is about twice the baseline New sheet time. A hung stage fails with its name. The whole journey can take over twice as long as the quiet run. The script stops the temporary demo servers it owns when a deadline fires.
