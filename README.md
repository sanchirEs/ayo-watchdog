# ayo-watchdog

Checks ayo.mn from outside Railway every 10 minutes and sends a Telegram message when something is broken, when it recovers, and once a day while a certificate or domain is close to expiring.

Checks: storefront, one real product page, old-domain redirect, till, dashboard, owner app, API `/health` (database), product API returns products, certificates on seven hosts, expiry of both `.mn` domains.

## Turn it on

1. Create a **public** GitHub repo (scheduled Actions are free on public repos; a private one would use about 4,300 minutes a month) and push this folder. There are no secrets in the code.
2. Repo → Settings → Secrets → Actions: `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`.
3. Actions tab → "Watch ayo.mn" → Run workflow once.

Run by hand: `node check.mjs` (prints instead of sending when the two secrets are absent).

## Limits

- GitHub pauses scheduled workflows after 60 days without a commit to the repo. Push something every month or two.
- GitHub can delay a run by several minutes; worst case you hear about an outage about 15 minutes in.
- It cannot see a broken checkout or a failing payment provider. That needs the backend canary (see `docs/guardian/STATE.md`).
