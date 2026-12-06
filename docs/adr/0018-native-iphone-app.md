# ADR 0018: A native iPhone app that hosts the web client

## Status
Proposed. Parked on 1 December 2026 until an Apple developer account is ready. Nothing of it
is in the repository yet, and nothing is signed or distributed.

## Context
The owner uses Peers mostly from an iPhone, as an installed web app. That works, and it has
limits that come from the platform, not from Peers:

- A web app cannot appear in the share sheet, so a link or a note from another app cannot be
  sent to the vault.
- A web app cannot show a widget or a live activity, so "2 things need you" and a working
  agent are only visible inside Peers.
- To our knowledge, a notification from a web app on iPhone cannot carry answer buttons. An
  approval or a question (ADR 0012, ADR 0013) can therefore not be answered from the lock
  screen.
- Siri, Shortcuts and the Action button cannot start a capture.

The interface is a plain-module web client (ADR 0002). The pages agents build are web pages in
a sandbox (ADR 0006, ADR 0011), and the client already adapts to every iPhone screen,
including the foldable one (ADR 0016). A second interface written in SwiftUI would repeat
every screen, would still need a web view for the agents' pages, and would have to follow every
later change.

## Decision
1. **A native shell, not a rewrite.** The iPhone app is a small Swift app in `ios/` that shows
   the web client in a web view. The web client stays the only interface.
2. **The app asks for the server.** On first launch the owner types the address of their Peers
   server. No server address is in the repository. Pairing stays as it is: the web client's
   own code screen and its session cookie, which the web view keeps.
3. **One small contract between the two.** The app sets `window.PeersNative`
   (`platform`, `shell`, `build`) and makes `navigator.standalone` true before the client
   starts, so the client lays itself out as an installed app. The client can send typed
   messages to the app through one channel named `peers`. Later steps add message types and
   never change existing ones. The contract is written out in `ios/README.md`.
4. **Native parts come in steps.** Each step that touches the server gets its own decision
   record before it is built.

   | Step | What it adds |
   | --- | --- |
   | 1 | The bare app: server screen, the web client full screen, a screen for "can't reach Peers" |
   | 2 | Notifications with answer buttons. The server registers devices and sends through Apple's push service with a key that stays on the owner's server |
   | 3 | Capture from the share sheet |
   | 4 | A widget and a live activity |
   | 5 | Capture by Siri and Shortcuts |

5. **The owner's own devices first.** Builds reach the phone through TestFlight. A release on
   the public App Store is a separate decision: review is stricter for an app that shows a
   site, and other people's servers would need a relay for notifications.
6. **A project that is generated.** `ios/Peers.xcodeproj` is generated from `ios/project.yml`.
   The app uses Apple's frameworks only. No signing team and no account detail is in the
   repository: they come from a local file that is not committed.

## Consequences
- One interface to maintain. A change to the web client reaches the app with no new build.
- The app needs the same network path to the server that the phone has today.
- A service worker is usually not available in a web view, so the app has no offline shell.
  The screen for "can't reach Peers" covers that case.
- The npm package does not ship `ios/`: it is not in the `files` list of `package.json`.
- The browser journey does not cover the app. The app has its own unit tests and is checked
  with screenshots from the simulator.
- Building the app needs a Mac with Xcode. Building and running Peers itself does not change.
