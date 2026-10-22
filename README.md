# kingslist-dispatch-api-v3

Background dispatch engine for Kingslist v2 campaigns using the KingsChat developer Messages API.

## What This Worker Does

Kingslist already handles campaign creation and queueing:

1. `v2/dispatch.php` creates a `dispatch_msg` campaign.
2. `v2/dispatchMessage.php` expands the campaign into `dispatch_queue` rows.
3. This worker polls `dispatch_queue` through the existing Kingslist API.
4. Each recipient is submitted to `POST /developer/api/messages` with the project `api-key`, `recipient_id`, and a text message body.
5. Queue status and recipient logs continue to be written through the existing Kingslist API endpoints so `history.php` and `recipients-report.php` continue to work.

## Status Meaning

The worker marks a recipient successful only when KingsChat returns `status: "ok"` and a `message.id`. That confirms the message was sent into the KingsChat conversation; it does not confirm that the recipient read it or that it was displayed on a device. The KingsChat response message ID is written to the Render worker log.

`message_dispatch_log.status = success` means the KingsChat Messages API returned a successful send response.

## KingsChat Project Requirements

The API key must belong to a developer project with an approved messages scope. By default the worker omits `sender_id` and sends on behalf of the project profile. Under that scope, each recipient must have authorized the project or have an active direct conversation with its profile; otherwise KingsChat can reject the request with `403 recipient_not_authorized`.

This worker currently implements project-profile sending only. Sending on behalf of individual users would require the `messages_on_behalf_of_users` scope, authorization by both parties, and a per-job sender ID in the queue; that mode is not implemented. `kc_id` in the queue must contain KingsChat's `profile.id`, not a username.

## Environment

Copy `.env.example` to `.env` locally or set these values in Render:

```env
API_BASE_URL=https://kingslist.pro/app/default/api
KINGSCHAT_API_ENDPOINT=https://connect.kingsch.at/developer/api/messages
KINGSCHAT_API_KEY=replace-with-project-api-key
POLL_INTERVAL_MS=60000
RATE_LIMIT_DELAY_MS=900
MAX_ATTEMPTS=3
MAX_JOBS_PER_RUN=0
REQUEST_TIMEOUT_MS=45000
LOG_LEVEL=info
DRY_RUN=false
PROCESS_FAILED_JOBS=true
RUN_ONCE=false
TARGET_DMSG_ID=
```

By default the worker processes `pending` and `failed` rows because Kingslist retries failed queue rows through the same queue endpoint. Set `RUN_ONCE=true`, `TARGET_DMSG_ID`, and/or `MAX_JOBS_PER_RUN` only for local testing.

Keep `KINGSCHAT_API_KEY` in Render's secret environment and never commit it. No user refresh token is sent to the new Messages API.

## Commands

```bash
npm install
npm start
npm test
```

## Render

Use a background worker service.

Start command:

```bash
npm start
```

Set `KINGSCHAT_API_KEY` in Render's secret environment variables. Do not commit the key. Confirm the project scope and recipient authorization requirements before deploying the new sender.

