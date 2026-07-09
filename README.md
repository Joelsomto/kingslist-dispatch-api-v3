# kingslist-dispatch-api-v3

Background dispatch engine for Kingslist v2 campaigns using the Espees Kingslist notification endpoint.

## What This Worker Does

Kingslist already handles campaign creation and queueing:

1. `v2/dispatch.php` creates a `dispatch_msg` campaign.
2. `v2/dispatchMessage.php` expands the campaign into `dispatch_queue` rows.
3. This worker polls `dispatch_queue`.
4. Each recipient is submitted to Espees with `refreshToken`, `message`, and `kcID`.
5. Results are written back through the existing Kingslist API endpoints so `history.php` and `recipients-report.php` continue to work.

## Status Meaning

This worker can confirm whether Espees accepted or rejected each request. It cannot confirm final KingsChat device/chat delivery unless Espees provides a delivery webhook or status endpoint.

`message_dispatch_log.status = success` means "submitted/accepted by Espees".

## Environment

Copy `.env.example` to `.env` locally or set these values in Render:

```env
API_BASE_URL=https://kingslist.pro/app/default/api
DISPATCH_BRIDGE_URL=https://kingslist.pro/kingslist_api/api/espeessend/dispatch-bridge.php
DISPATCH_BRIDGE_TOKEN=replace-with-worker-bridge-token
ESPEES_ENDPOINT=https://web.espees.org/api/notifications/send/kingslist
ESPEES_API_TOKEN=replace-with-espees-api-token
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

When `DISPATCH_BRIDGE_URL` is set, the worker sends notifications through the Kingslist PHP bridge. This is the preferred Render setup because Espees accepts requests from the Kingslist server.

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

Set `DISPATCH_BRIDGE_URL` and `DISPATCH_BRIDGE_TOKEN` in Render secrets/environment variables. Do not commit real tokens. `ESPEES_API_TOKEN` is only required if the worker calls Espees directly without the bridge.
