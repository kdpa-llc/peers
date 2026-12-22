import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { test } from "node:test";
import type { Duplex } from "node:stream";
import { T3Client } from "../src/vault/t3/client.ts";

test("#12: T3 checks dispatch before sending and preserves the supplied message IDs", { timeout: 5_000 }, async () => {
  const port = Number(process.env.PEERS_BRIEF_TRANSPORT_TEST_PORT ?? 10895);
  const events: string[] = [];
  let socket: Duplex | undefined;
  const runtime = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ticket: "fixture" }));
  });
  runtime.on("upgrade", (req, connection, head) => {
    socket = connection;
    const accept = createHash("sha1")
      .update(String(req.headers["sec-websocket-key"]) + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    connection.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n");
    let buffered = head;
    connection.on("data", (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.length >= 6) {
        if (buffered[0] !== 0x81) return; // The fixture serves text requests only.
        let size = buffered[1]! & 0x7f;
        const maskAt = size === 126 ? 4 : 2;
        if (size === 126) size = buffered.readUInt16BE(2);
        const textAt = maskAt + 4;
        if (buffered.length < textAt + size) return;
        const bytes = Buffer.alloc(size);
        for (let i = 0; i < size; i++) bytes[i] = buffered[textAt + i]! ^ buffered[maskAt + (i % 4)]!;
        buffered = buffered.subarray(textAt + size);
        const { id, tag, payload } = JSON.parse(bytes.toString("utf8"));
        events.push(`${tag}:${payload.initialMessage?.messageId ?? payload.messageId}`);
        const reply = Buffer.from(JSON.stringify({
          _tag: "Exit", requestId: id, exit: { _tag: "Success", value: { threadId: "brief-thread" } },
        }));
        connection.write(Buffer.concat([Buffer.from([0x81, reply.length]), reply]));
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    runtime.once("error", reject);
    runtime.listen(port, "127.0.0.1", resolve);
  });

  const client = new T3Client({ baseUrl: `http://127.0.0.1:${port}`, token: async () => "test" });
  try {
    const args = { projectId: "project", threadId: "brief-thread", title: "Morning brief",
      modelSelection: { instanceId: "claudeAgent", model: "fixture" }, text: "Facts" };
    let claims = 0;
    const cancel = () => { throw new Error("dispatch cancelled"); };
    await assert.rejects(client.launchThread({ ...args, messageId: "cancelled-launch", beforeDispatch: cancel }), /dispatch cancelled/);
    await assert.rejects(client.sendMessage(args.threadId, "Facts", { messageId: "cancelled-send", beforeDispatch: cancel }), /dispatch cancelled/);
    assert.equal(claims, 0);
    assert.equal(events.length, 0);
    const claim = () => { claims++; events.push("claimed"); };
    assert.equal(await client.launchThread({ ...args, messageId: "first", beforeDispatch: claim }), args.threadId);
    await client.sendMessage(args.threadId, "New facts", { messageId: "second", beforeDispatch: claim });
    assert.equal(claims, 2);
    assert.deepEqual(events, ["claimed", "orchestration.launchThread:first", "claimed", "orchestration.dispatchCommand:second"]);
  } finally {
    client.close();
    socket?.destroy();
    runtime.closeAllConnections();
    await new Promise<void>((resolve) => runtime.close(() => resolve()));
  }
});
