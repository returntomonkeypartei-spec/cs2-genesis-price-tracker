# CS2 Genesis Terminal — Live Price Tracker

A single-file, static webpage that displays **live prices** for all 17 skins in the
**Sealed Genesis Terminal** (Genesis Collection, CS2 — September 2025 update).

Styled like a late-90s GeoCities / Windows 95 page.

## Features

- **Live data only** — no hardcoded prices; every displayed value comes from
  [CSFloat's public market API](https://csfloat.com/api/v1) (`/market/items`, no auth key).
- **Auto-refresh every 60 seconds** with a live countdown and a connected/disconnected status.
- **Wear filter** — lowest ask across any wear, or a specific wear tier
  (Factory New, Minimal Wear, Field-Tested, Well-Worn, Battle-Scarred).
- **Δ 60s column** — up/down arrows computed purely from consecutive fetches.
- **Scrolling ticker** of current lowest asks.

## Run it

No build step, no dependencies — just open it:

```
open index.html            # macOS
xdg-open index.html        # Linux
```

…or serve it locally:

```
python3 -m http.server 8000
# then visit http://localhost:8000
```

> Note: prices come from a third-party API; if your network blocks it the page
> shows a "CONNECTION LOST" status with a retry link.

## Not affiliated with Valve or CSFloat.
