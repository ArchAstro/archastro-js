---
title: Live chat
group: Guides
---

# Live chat

`ApiChatChannel` joins a thread over a `Socket`. The join reply holds the recent
messages, and the channel then delivers new ones.

## Payload shapes

| Where | Shape |
| --- | --- |
| `chat.joinResponse` | `{ thread_id, thread, data: { chunk: { messages, before_cursor, after_cursor, has_more }, metadata } }` |
| `onMessageAdded`, `onMessageUpdated` | `{ thread_id, message }` |
| `onTyping` | `{ thread_id, actor, is_typing }` |
| `apiChatPostMessage` reply | `{ status: "ok", response: { message } }` |

Messages are ordered oldest first. A message has `id`, `content`, `created_at`
(UTC), `user` or `agent` for the sender, one entry in `actors`, and the
`idempotency_key` its sender supplied. `onMessageUpdated` with
`is_deleted: true` means the message was deleted.

The SDK types these payloads as `unknown`, so read them defensively.

## Join, load and listen

Add the listeners before you render the history. If rendering throws, new
messages still arrive.

```ts
import { ApiChatChannel } from "@archastro/sdk";

interface ChatMessage {
  id: string;
  content: string | null;
  created_at: string;
  idempotency_key: string | null;
}
interface ChatJoin {
  data?: { chunk?: { messages?: ChatMessage[] } };
}

const chat = await ApiChatChannel.joinUserThread(socket, threadId, {
  limit: 40,
});
chat.onMessageAdded((p) => upsert((p as { message: ChatMessage }).message));
chat.onMessageUpdated((p) => upsert((p as { message: ChatMessage }).message));

const history = (chat.joinResponse as ChatJoin).data?.chunk?.messages;
if (history) history.forEach(upsert);
else console.warn("Chat history is missing from the join reply");
```

`upsert` must key on `id`: the same message can arrive in the history and as an
event.

## Show a message while it sends

Put the message on screen before the server has it, and mark it. The
`idempotency_key` lets you match the server's copy to yours, and makes a retry
safe.

```ts
const key = crypto.randomUUID();
showPending(key, text);
try {
  await chat.apiChatPostMessage({ content: text, idempotency_key: key });
  markSent(key);
} catch {
  markFailed(key); // keep the text so the person can send it again
}
```

## Recover after a disconnect

A `Socket` reconnects and rejoins by default, but it does not give you the
messages posted while it was away. Own the loop to get them: each new join
returns the recent history.

```ts
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function stayJoined(onChat: (chat: ApiChatChannel | null) => void) {
  for (let tries = 0; ; tries++) {
    try {
      const socket = client.createSocket({ autoReconnect: false });
      const closed = new Promise<void>((done) => {
        socket.onEvent((event) => {
          if (event.type !== "open") done();
        });
      });
      await socket.connect();
      onChat(await ApiChatChannel.joinUserThread(socket, threadId, { limit: 40 }));
      tries = 0;
      await closed;
    } catch {
      await client.users.me().catch(() => {}); // renews an expired sign-in
    }
    onChat(null);
    await sleep(Math.min(10_000, 400 * 2 ** Math.min(tries, 5)));
  }
}
```

Disable the send button while there is no chat, and say so on the page.

## Check it signed in

A local stand-in only proves your own guess about these shapes. Before you call
a page done, sign in on the deployed site and check that:

1. earlier messages appear after a reload;
2. a message you send appears once, and the agent's reply follows;
3. the browser console is clean after a minute of moving the pointer.
