# 0058. Stop issuing startup links after the first device pairs

Accepted. See contract 36.

A Peers service restart used to mint an owner pairing link even for an
established vault. The link was short lived, but anyone able to read
the process or container log could try to use it before it expired.

Keep the initial local onboarding link for an ordinary vault with no device
records. After the first pairing, print a plain local address on restart.
An expired or revoked device still counts as a record. An exchange never
mints an automatic link, including on first start.

The host launcher recognizes both readiness lines. To add another device
use the paired app or explicitly run `peers pair` from a trusted terminal.
With `peers serve` use `peers pair <folder> --local` with the same state
directory. No existing devices or pairing grants are changed by a restart.
