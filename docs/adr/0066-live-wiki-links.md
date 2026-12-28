# 0066. Resolve wiki links from the current file list

**Accepted.** Extends [0011](0011-spaces-in-three-levels.md) and contract 39.

Peers loads a note and the file list in parallel. When a note arrived
first, its wiki links could stay marked missing for the entire visit.
Messages also kept the path found when they were rendered.

Share the citation index's path lookup with the reader. Use only the files
visible in the current tree. Preserve exact and `.md` matches. If a name
without an extension still has no match, try `.org` and `.markdown`. A
folder in the link constrains the match. Prefer a file beside the note,
then the vault root, then the shortest matching path in the vault.

Refresh the affected links and embedded images when the list changes.
Leave the surrounding DOM in place to preserve selections, comments
and chat drafts. File access still goes through the server's path checks.
