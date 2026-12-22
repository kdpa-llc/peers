# 0052. Give each reader their own shortcuts on Home

A recent page disappears after a few other visits. A frequently used dashboard
can sit behind dozens of Spaces. Readers should be able to keep either in reach
on every device paired to their account.

## Decision

Store up to eight canonical note or dashboard entry paths per reader in the
vault state database. Keep the latest pin first. Adding an existing pin or
removing an absent one leaves the order intact. [The request](../specs/home-pins.schema.json)
sets the desired state explicitly. Resolve the actor again after reading the
request body. Send the refresh event only to that reader.

Check each path again before showing a shortcut. Apply file policy and hidden
ancestors. Allow Markdown, Org and the actual entry of a visible app manifest.
A pin grants no access and starts no process. Do not mark a file seen until the
reader opens it. Follow explicit moves in the same file tracker transaction.
Drop deleted paths and never guess a destination from a similar name. Suppress
missing or hidden entries on reads and reclaim their slots on the next add.
Pins identify a path, so an in-place edit still leaves a working shortcut.

There is no new vault file, browser persistence, agent setting or shared
ordering. Old clients ignore the optional list and old servers omit the control.
See contract 27.
