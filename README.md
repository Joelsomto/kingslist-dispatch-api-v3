# kingslist-dispatch-api-v3

Background dispatch engine for Kingslist v2 campaigns using the KingsChat developer Messages API.

## What This Worker Does

Kingslist already handles campaign creation and queueing:

1. `v2/dispatch.php` creates a `dispatch_msg` campaign.
2. `v2/dispatchMessage.php` expands the campaign into `dispatch_queue` rows.
3. This worker polls `dispatch_queue` through the existing Kingslist API.
4. Each recipient is submitted to `POST /developer/api/messages` with the project `api-key`, the campaign owner's `sender_id`, `recipient_id`, and a text message body.
5. Queue status and recipient logs continue to be written through the existing Kingslist API endpoints so `history.php` and `recipients-report.php` continue to work.

## Status Meaning

The worker marks a recipient successful only when KingsChat returns `status: "ok"` and a `message.id`. That confirms the message was sent into the KingsChat conversation; it does not confirm that the recipient read it or that it was displayed on a device. The KingsChat response message ID is written to the Render worker log.

`message_dispatch_log.status = success` means the KingsChat Messages API returned a successful send response.

## KingsChat Project Requirements

The API key must belong to a developer project with the approved `messages_on_behalf_of_users` scope. Both the sender and recipient must have completed OAuth authorization for that same project. KingsChat returns `403 sender_not_authorized` or `403 recipient_not_authorized` when either authorization is missing.

`getDispatchQueue.php` supplies `sender_kc_id` from the campaign owner's record in `users`, after verifying that the queue row belongs to that campaign owner. The worker includes it as `sender_id` for every recipient. A missing or invalid sender ID fails the job; it never falls back to the developer/project account. `kc_id` remains the recipient's KingsChat `profile.id`, not a username. No new database column is required.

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

By default the worker processes pending jobs and retryable failed jobs. HTTP 408, HTTP 429, server errors, and network failures remain retryable. Other HTTP 4xx responses and invalid local message data are permanent failures: their existing queue `error` field stores a `[permanent]` prefix, and later polls exclude them even after a worker restart. Deploy `getDispatchQueue.php` (returns `error`) and `setDispatchStatus.php` (persists `error`) alongside this worker. Failed rows remain visible in reports; explicitly resetting a corrected job to `pending` makes it eligible again. No database migration is needed. Older failed rows without saved error details must be attempted once to classify them.

Set `RUN_ONCE=true`, `TARGET_DMSG_ID`, and/or `MAX_JOBS_PER_RUN` only for local testing.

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

