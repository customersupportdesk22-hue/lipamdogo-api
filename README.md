# lipamdogo-api
Backend API for Lipa Mdogo Mdogo - products, orders, auth

---
## Deposit payments, live chat and AI (new)

Set these in Render -> Environment (never in the code):

| Variable | Purpose |
|---|---|
| `HASHPAY_API_KEY`, `HASHPAY_API_KEY_2`, `_3`, `_4` | API key of each HashPay account (HP139328, HP798023, HP601174, HP608532) |
| `HASHPAY_WEBHOOK_SECRET` (and `_2`..`_4` if they differ) | webhook signing secret |
| `GEMINI_API_KEY` | AI assistant, product descriptions, specs, image backup |
| `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` | product image generator (optional) |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | alerts |
| `APP_URL` | this site's URL, so Telegram alerts carry a link to /admin-chat |
| `ADMIN_TOKEN_SECRET` | any long random text (signs admin logins) |
| `AI_ASSISTANT=off` | optional: switch the chat AI off completely |

Webhook: HashPay sends to ENA Coach. Add this site's URL to ENA's `HASHPAY_FORWARD_URL` (comma separated):
`https://<this-site>/api/hashpay/webhook`

Admin chat: `/admin-chat` (duty switch, payment settings, order buttons).
