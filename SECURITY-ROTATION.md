# Security rotation checklist (do before/at deploy)

Old hardcoded values are in public git history. Removing them from code does
not un-leak them. Rotate every one:

1. **Admin password** — reset via Forgot Password (or Supabase Auth), then log
   in normally. Admin access now requires DB `role = 'admin'`; there is no
   hardcoded login. Confirm your user row still has role `admin` in Supabase
   Table Editor before deploying, or you will lock yourself out of admin.
2. **JWT_SECRET** (Render env) — set a new long random value. This logs out
   every existing session (intended).
3. **Telegram bot token** — revoke/regenerate with BotFather, set
   `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, and a new random
   `TELEGRAM_WEBHOOK_SECRET` in Render, then re-register the webhook with
   Telegram `setWebhook` passing the same `secret_token`. Webhook fails
   closed (401) until this is done.
4. Confirm `ADMIN_EMAIL` and `PAYSTACK_SECRET_KEY` are set in Render.
5. After deploy: test admin login, a non-admin hitting `/api/admin/users`
   (expect 403), Pro page with an expired test user (expect 403), and a
   Paystack test payment verify twice (second = alreadyProcessed).
