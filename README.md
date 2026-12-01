# MV Dashboard

Private operational page (secret link, not a public app). Live sales, gross profit and fuel for Mountain View, Bannon's and FCG.

Access is gated by a PIN that Travis sets in the page itself. The PIN is never stored in this repo, in the page, or in the database — only a salted hash is kept server-side. After unlock, the page holds a 30-day session token in localStorage (never the PIN).

- Today: `sales_live_*` tables (written by the SalesLiveCache / SalesLivePoller till tasks and the FCG Square path through `sales-live-upsert`). The page reads them through the `sales-dash` Edge Function after a valid session.
- History: aggregate views `sales_app_*` over the nightly warehouse, also served only by `sales-dash`.
- No secrets in this repo. The anon key cannot read sales data.

If the PIN is forgotten, reset it in the SQL editor with `select sales_live_private.reset_dash_pin();` and then create a new PIN on the page.
