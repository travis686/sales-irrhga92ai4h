# MV Dashboard

Private operational page (secret link, not a public app). Live sales, gross profit and fuel for Mountain View, Bannon's and FCG.

- Today: `sales_live_*` tables (written by the SalesLiveCache till task and the FCG Square loop through the `sales-live-upsert` Edge Function).
- History: read-only aggregate views `sales_app_*` over the nightly warehouse.
- No secrets in this repo. The anon key only reads aggregate views.
