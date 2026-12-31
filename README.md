# Aslame Bot — Telegram Mini App

HTML/CSS/JavaScript frontend with a Vercel serverless API and Firebase Admin SDK.

## Vercel deployment
1. Import `b22546690-oss/Aslame-bot` into Vercel.
2. Select Framework Preset: Other. Leave Build Command empty and set Output Directory to `.`.
3. Add these Environment Variables in Vercel:
   - `BOT_TOKEN`: Telegram bot token.
   - `ADMIN_KEY`: long random admin secret.
   - `FIREBASE_SERVICE_ACCOUNT_JSON`: complete Firebase service-account JSON as one-line JSON.
   - `APP_ORIGIN`: deployed origin, e.g. `https://your-project.vercel.app`.
4. Create a Firestore database in Firebase.
5. Set the deployed URL as the Mini App URL in BotFather.
6. Make the bot an administrator in every channel it must verify.

## Pages
- `/` — Telegram Mini App
- `/admin.html` — Admin settings and task creation
- `/api?action=health` — API health check

## Security and readiness notes
- Never commit Firebase service-account JSON or bot tokens. Keep them in Vercel server-side Environment Variables, not browser-visible variables.
- The Mini App must be opened inside Telegram; direct browser access cannot authenticate a Telegram user.
- Channel checks require the bot to be an administrator in each channel.
- Set the real bot username and configure its Mini App in BotFather before sharing referral links.
- This is an initial deployable foundation, not a production-ready earning platform. Referral crediting, withdrawal approval/rejection controls, hardened admin sessions, rate limiting, and end-to-end tests remain to be completed before real users or money are involved.
