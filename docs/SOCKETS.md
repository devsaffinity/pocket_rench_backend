# Realtime (Socket.IO)

Connect to the API host with the access token:

```js
import { io } from 'socket.io-client';
const socket = io(API_URL, { auth: { token: accessToken }, transports: ['websocket'] });
```

When the access token is refreshed, reconnect with the new token. A connection with an invalid or expired token is rejected with `connect_error` → `UNAUTHORIZED`.

Every connected device of a user receives that user's events, so the app doesn't need to join rooms.

## Server → client

| Event | Payload | When |
|---|---|---|
| `message:new` | message (same shape as `GET /conversations/:id/messages` items) | New message or system line in any of my conversations, including messages I sent from another device |
| `conversation:read` | `{ conversationId, readerId, readAt }` | The other person read the conversation |
| `typing` | `{ conversationId, userId, isTyping }` | The other person is typing |
| `notification:new` | notification (same shape as `GET /notifications` items) | New alert, for the bell badge / Alerts list |
| `payment:updated` | `{ paymentId, status: 'paid' \| 'failed' }` | Checkout result arrived from Stripe |

## Client → server

All accept an optional acknowledgement callback: `{ ok: true, data } | { ok: false, error: { code, message } }`.

| Event | Payload |
|---|---|
| `message:send` | `{ conversationId, type: 'text'\|'image'\|'video'\|'audio'\|'document', text?, mediaId?, clientId? }` |
| `typing` | `{ conversationId, isTyping }` |
| `conversation:read` | `{ conversationId }` |

`message:send` is equivalent to `POST /conversations/:id/messages`. Use either. Always pass a unique `clientId` so a retried send never creates a duplicate.

Push notifications (FCM) are sent for new messages too, so a user who is offline still gets them.
