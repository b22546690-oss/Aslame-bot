# 𝗕𝗞𝗔𝗦𝗛 𝗜𝗡𝗖𝗢𝗠𝗘 — Telegram Mini App

A mobile-first Telegram Mini App with required-channel verification, paid channel tasks, referrals, wallet balance, withdrawals and an admin dashboard.

## Pages

- `/` — Telegram Mini App
- `/admin.html` — Admin dashboard
- `/api?action=health` — API configuration health check

## Deploy on Vercel

Import `b22546690-oss/Aslame-bot` into Vercel. Use the **Other** framework preset, leave the build command empty, and use `.` as the output directory.

Add these server-side Environment Variables in the Vercel project:

| Variable | Purpose |
| --- | --- |
| `BOT_TOKEN` | Telegram bot token. Keep private. |
| `BOT_USERNAME` | Bot username without the @ sign, for referral links. |
| `ADMIN_KEY` | A long, unique admin password. |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | Full Firebase service-account JSON on one line. |\n| `FIREBASE_DATABASE_URL` | Exact Firebase Realtime Database URL from Firebase Console → Realtime Database. |
| `APP_ORIGIN` | Production origin, e.g. `https://aslame-bot.vercel.app`. |

Create or use a Firebase Realtime Database, copy its exact database URL from Firebase Console → Realtime Database, add it as `FIREBASE_DATABASE_URL`, set the Mini App URL in BotFather, and redeploy after adding or changing environment variables.

## Telegram channel permissions

Make the bot an **administrator** in every required channel and every task channel. The bot uses Telegram's `getChatMember` API to verify membership. A channel must be configured with its title, chat ID (such as `@channelname` or a numeric ID), and a `https://t.me/...` join URL.

## Admin setup

Open `/admin.html` and sign in using `ADMIN_KEY`. Configure the bot username, mandatory channels, referral bonus and minimum withdrawal. Create tasks with a reward and completion cap. The dashboard supports task editing, pausing, deletion, withdrawal approval/rejection, and user listing.

The admin key is held in the page's memory for the current session; it is not written to local storage. Bot tokens and Firebase credentials are never displayed in the admin page.

## How rewards work

- A user must verify all mandatory channels before using the app.
- With device protection on, the first account used on a device owns it. Any other account opened on that device is banned at once. Unblocking a user in the admin panel exempts them from this check. Detection relies on browser data and can be evaded, so keep manual withdrawal review.
- Each task checks membership with Telegram and credits its reward once per user. The task completion cap is enforced transactionally.
- A referral is attached when a new user opens the Mini App through a `startapp` referral link. The referrer receives the configured bonus, with a Telegram notification, once the new user has verified all mandatory channels and completed every available task (screenshot tasks count after approval).
- A withdrawal request reserves the requested amount from the user's balance. Approval completes the request; rejection refunds the reserved amount.

## Important deployment notes

- Firebase and Telegram credentials are intentionally not committed to this repository.
- The earning features require the Vercel environment variables and a working Firebase Realtime Database. Data is stored under `settings/main`, `users`, `tasks`, and `withdrawals`. Until those are configured, the app will show a setup error.
- Keep the bot token, Firebase service account and admin key private. Do not paste them into public chat or commit them to GitHub.
- Before handling real money, run end-to-end tests with test accounts and small test rewards. The app is an implementation baseline, not a substitute for a security review or payment-provider integration.
