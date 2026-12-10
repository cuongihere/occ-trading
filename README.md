# OCC Trading — Unified USDT Perpetual Futures (Windows)

Live Binance USDⓈ-M Futures trading, OCC crossover signals, LIMIT/MARKET entries,
exchange-confirmed STOP and TP1/TP2/TP3, and optional Binance Square chart posts.

**Windows PC only.** One trading dashboard switches between BTCUSDT and up to 12 additional Binance USDⓈ-M USDT perpetual symbols. The same causal OCC H4/M15 engine, verified exchange-side STOP, TP1/TP2/TP3, LIMIT/MARKET entry and reversal logic are reused for every configured symbol. The Windows portable build is the release target.

**Paper Trading is not available in the application or Windows build.** Historical
paper fixtures remain only as development/regression tests and are never executed.

The **So sánh vào lệnh** tab records the first live price that satisfies the intrabar OCC crossover and the confirmed M15 close for each opportunity. It runs with AUTO off, includes withdrawn signals, and compares reference prices and lead times without submitting orders. Its confirmation fraction counts only fully observed, settled early signals; it is not a trading win rate. Price advantage is shown as a percentage, with averages limited to fully observed confirmed pairs. Withdrawn signals are not labeled losses, and interrupted observations remain excluded even if both prices are present. Observations persist in `data/entry-comparison.sqlite`.

## Run on Windows

1. Open [Windows Portable Actions](https://github.com/cuongihere/occ-trading/actions/workflows/windows-portable.yml) and select a successful run.
2. Download the `OCC_Portable_Windows_x64` artifact, extract its inner ZIP, and double-click `START_WINDOWS.vbs`. The server runs in the background and the dashboard opens in your default Windows browser.
3. Dashboard: `http://127.0.0.1:8080/binance`. Live AUTO stays OFF until explicitly enabled.
4. Preserve `data/` when upgrading. It holds encrypted credentials and live order checkpoints. After copying new application code into the running install, choose **Hệ thống → Khởi động lại server** to reload the same tab. Use **Hệ thống → Tắt app** to stop the server. If the browser keeps the OCC tab open, close it with the tab’s × button. Stop the old version first when replacing the Windows runtime or launcher.

## Taking over existing exchange orders

After restart, enable AUTO on the chosen symbol to manage its existing USDⓈ-M One-way position and working entry orders, including manual trades. OCC uses the verified net position and actual entry price. It retains valid exchange protection, adjusts mismatched exits and follows partial fills. A previously managed position resumes its documented take profits and stepped stop. The UI displays the reason while the request is waiting for exchange data. Fresh entries still require a synchronized market feed.

For a FLAT symbol with no working orders, enabling AUTO verifies the signed exchange state, sets Isolated margin and the symbol's saved leverage if needed, then reads Binance back before arming. The selected-symbol card and settings show the actual Binance margin mode and leverage alongside the app configuration. A clean reconciliation confirms positions and orders; AUTO also needs valid exchange settings, sizing and live market data, then waits for a new OCC signal. Existing positions and orders follow the takeover flow without this settings change.

## Manual position exits

The selected symbol's **Chốt TP MARKET** and **Đóng toàn bộ** controls use the current position-analysis response, including verified checkpoints restored after restart. A TP that has already filled is unavailable. Each symbol allows one manual-exit request at a time and displays progress and the server result beside the controls. The server revalidates the entry identity and remaining quantity before a reduce-only MARKET close, then verifies the remaining position and cleans up owned exits when FLAT.

## Binance Square (optional)

Binance Square provides a separate posting-only OpenAPI key. Create it in
[Square Creator Center](https://www.binance.com/square/creator-center/home).
Open **Cài đặt → Binance Square**, save that key (Windows DPAPI), then explicitly
enable the specific BTC, watchlist, or ALL publishing toggle. This does not use the Binance Futures API key.

A **verified BTCUSDT trade** Square post is created only after **a new live Binance Entry has FILLED and all
exchange STOP/TP orders have been verified**. It includes a fresh PNG candlestick
chart and public Entry / SL / TP1 / TP2 / TP3 levels and LONG/SHORT direction.
No strategy name, indicator formula, position size, margin, order ID, account
balance, PnL, or API secret is printed on the chart or caption.

Failures in Square publishing do not affect Futures execution. Each Entry ID
is reserved before uploading and **never blindly retried** after an uncertain
network or publish acknowledgement. Inspect the Square Creator Center before
manually attempting to resend any failed post.

Square media support/API permissions depend on your Creator account and region.
We cannot validate an actual Square post without your posting-only key.
Posts are public and cryptocurrency futures trading is high risk.

## Unified one-screen trading

- Add symbols using the **+ Coin** field on the same dashboard; Binance `exchangeInfo` must verify the symbol is TRADING, USDT-quoted and USDT-margined perpetual.
- Click a coin tab to switch the single chart and selected-coin position/SL/TP readback. The position summary below remains multi-coin.
- Each symbol has independent margin, leverage, side filter, Entry mode, STOP, TP settings and reversal toggle. Copy from BTC and adjust; when AUTO is enabled on a verified FLAT symbol with no working orders, OCC synchronizes Isolated margin and the saved leverage on Binance.
- BTC's existing `data/futures-*` state and `binance-live-stats.sqlite` are preserved. Additional symbols use `data/futures-SYMBOL-*.json` and `data/binance-SYMBOL-live-stats.sqlite`, never shared across symbols.
- AUTO defaults OFF for every symbol after startup. Individual coin AUTO and the explicit **AUTO TẤT CẢ** action are opt-in; selecting a coin for AUTO does not arm it. OFF does not remove exchange-side STOP/TP.
- A per-account serial trade queue checks a fresh signed Binance balance before each Entry; unrelated exchange positions/unknown orders block trading. Previously managed positions must be verified using their exact Entry and Algo IDs.
- Square has three independent opt-in channels: **BTC** (confirmed live Entry only, separate daily cap), **List 1** (comma-separated user-defined USDT Perpetual symbols, separate per-scan and daily caps), and **ALL** (read-only public-market USDT Perpetual OCC scanner, separate per-scan and daily caps). The watchlist has priority over ALL, preventing duplicate symbol posts; BTC is reserved for the confirmed-trade channel.
- Scanner posts are explicitly labeled **technical analysis signals, NOT filled positions**, use public Binance closed M15 candles, and never call Futures order endpoints. New scanner modes default OFF. Each batch is limited to 1–3 posts and each group to 1–20 posts/day; account-wide Square limits still apply.
- This is live-money Futures software; keep `data/`, check all existing positions and exchange-side conditional orders directly on Binance before upgrading, and do not run two copies of the same account.

## Development

Node.js >=24; no npm packages: `node --test`, `node server.mjs`.
Paper UI and simulation journal are not served or bundled.
See [Vietnamese documentation](README_VI.md).
