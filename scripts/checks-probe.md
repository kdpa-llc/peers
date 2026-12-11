# J3 baseline on `c5818397`

The scanner alone grew 3.77–4.73× from 250 to 1,000 characters across the ten hostile inputs. The independent probe took each size in turn in 15 trials of 400 calls. The full suite used the original test order and ran 30 times alongside the browser journey, with ordinary shared Mac load.

| Unit check | What it measures | Failures in 30 |
| --- | --- | ---: |
| Scanner | Relative elapsed growth and a separate 50 ms budget for 1 MB | 16 |
| Vault notifications | Event order with the fixture clock and mocked timers | 0 |
| Catch-up after restart | Event order with fake catch-up timers and a fixed clock for thread loads | 0 |
| `sourcesFor` on 500 pages | Elapsed budgets of 500 ms cold and 50 ms warm, plus file-read counts | 0 |
| Search with 2,000 pages | Elapsed budgets of 3 s for first open and rebuild and 30 ms for query, plus reopen read counts | 14 |
| `botStatus` for 30 agents | Elapsed budget of 20 ms, plus directory-read counts | 0 |

20 suite runs failed. The scanner failed its relative bound 15 times and its 50 ms budget once. One run printed 16.24× for bracket input. The budget miss was 91.81 ms for backticks. The search failures all exceeded the 3 s first-open budget.

The full browser journey passed in 1,114.5 s, with the existing sidebar stage taking 10.5 s. A second run stopped after 95.1 s at the comment-erase wait for `svg g.mark` to detach. The third run supplied browser load for the remaining unit runs and the scanner samples, then was stopped. The first run used built-in ports for its nested fixtures. Later runs mapped the fixture ports to the assigned range.

| P1 probe phase, both engines | `--runs 5` | `--runs 10` | `--runs 20` |
| --- | ---: | ---: | ---: |
| Matrix | 54.03 s | 92.20 s | 183.80 s |
| Journey | 26.18 s | 47.08 s | 90.11 s |
| Details | 18.00 s | 18.24 s | 17.84 s |

All nine probe invocations passed in strict mode. The Details phase executes the same cases once per engine regardless of `--runs`. The Matrix recorded WebKit scroll events with a visible old host, a zero range and a zero position before the sidebar moved.

J2 already waits for both L5b count badges after reload (`db90e886f`). The full matrix passed all 64 cells. J2 also gates both Duo errors (`d4f347d0f`). The upright capture waits for Search to reopen and the sideways capture waits for the new sheet with its second draft.
