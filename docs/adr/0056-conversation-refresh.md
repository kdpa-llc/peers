# 0056. Preserve a newer reply across overlapping refreshes

Opening a chat from a link, refreshing the thread list, and receiving an
agent event can all fetch the same conversation. An old response could
arrive after the new reply and replace the conversation with an earlier
transcript. In a working conversation, overlapping responses could also
schedule separate polling loops.

## Decision

Number reads when they begin. A response may update the one visible chat
only if it still belongs to this viewer and conversation and no later
read has already updated the chat. A later failed request does not make an
earlier successful response unusable. Apply the same checks before marking
messages read or scheduling the next poll. Keep one timer for the visible
conversation. Existing activity and streaming updates still apply during
the fetch.

Both Home screens already have a generation guard for their question lists.
Use a new generation after an answer, including when the original screen
learns the question was already answered. A read started before the send
cannot verify the result.

The counter is local to one app instance. It requires no new wire fields,
message count assumptions, server clock ordering or stored message bodies.
See contract 32.
