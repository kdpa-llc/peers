/** Only offer complete lines appended to the exact memory that was opened.
 * The in-browser editor uses LF. Never guess at a merge inside a line. */
export const EMPTY_MEMORY = "# Memory\n";

export function appendedMemory(original: string, saved: string): string | undefined {
  const before = (original || EMPTY_MEMORY).replace(/\r\n?/g, "\n");
  const after = saved.replace(/\r\n?/g, "\n");
  if (!after.startsWith(before)) return undefined;
  const tail = after.slice(before.length);
  if (!before.endsWith("\n") && !tail.startsWith("\n")) return undefined;
  const lines = before.endsWith("\n") ? tail : tail.slice(1);
  return lines.trim() ? lines : undefined;
}

export function includeMemoryLines(draft: string, lines: string, original: string): string {
  // A matching line in the original (e.g. under another heading) is not
  // evidence that the reader has already copied this addition by hand.
  const before = (original || EMPTY_MEMORY).replace(/\r\n?/g, "\n");
  const edited = draft.replace(/\r\n?/g, "\n");
  const block = "\n" + lines.replace(/\n$/, "") + "\n";
  const copies = (text: string) => {
    const body = "\n" + text + "\n";
    let count = 0;
    for (let at = body.indexOf(block); at >= 0; at = body.indexOf(block, at + block.length - 1)) count++;
    return count;
  };
  if (copies(edited) > copies(before)) return draft;
  // The reader may have edited away an earlier copy while adding this
  // one. Check the insertion point too, without interpreting Markdown.
  const end = before.replace(/\n$/, "");
  const previous = end.slice(end.lastIndexOf("\n") + 1);
  const pair = "\n" + previous + block;
  if (previous && ("\n" + edited.replace(/\n$/, "") + "\n").endsWith(pair)
    && !("\n" + before + "\n").includes(pair)) return draft;
  return draft + (draft && !draft.endsWith("\n") ? "\n" : "") + lines;
}
