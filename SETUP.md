# Telegram contact form setup

The portfolio is a static HTML site with a Vercel Node.js function at `api/contact.js`. The bot token and recipient chat ID are only read by that server-side function; they are never sent to the browser. The form reports success only after Telegram's `sendMessage` response contains `ok: true`.

## 1. Create a private Telegram bot

1. In Telegram, open the verified **@BotFather** account and send `/newbot`.
2. Follow the prompts to set a display name and a unique bot username.
3. Copy the bot token BotFather returns. Keep it private; anyone with it can control the bot.
4. Open your new bot using its username and press **Start**. Send it a short message so Telegram creates an update for your account.
5. Retrieve your personal chat ID using the official Bot API `getUpdates` method from PowerShell in the project directory. This reads the token from `.env.local` and prints only private chat IDs and chat types; it does not put the token into browser history or console output:

   ```powershell
   $token = (Get-Content .env.local | Where-Object { $_ -match '^TELEGRAM_BOT_TOKEN=' } | Select-Object -First 1) -replace '^TELEGRAM_BOT_TOKEN=', ''
   try {
     $updates = Invoke-RestMethod -Uri "https://api.telegram.org/bot$token/getUpdates" -ErrorAction Stop
     $updates.result | ForEach-Object {
       if ($_.message.chat.type -eq 'private') {
         [pscustomobject]@{ ChatId = $_.message.chat.id; ChatType = $_.message.chat.type }
       }
     }
   } catch {
     Write-Error "Telegram getUpdates failed. Verify the bot token and whether a webhook is configured."
   }
   Remove-Variable token, updates -ErrorAction SilentlyContinue
   ```

   Find the private chat ID for the message you sent to the bot and use that value. If there are no results, open the bot, press **Start**, send another message, and try again. A bot with a configured webhook cannot use `getUpdates` until that webhook is removed.
6. Use that numeric private chat ID as `TELEGRAM_CHAT_ID`. Do not use a group or channel ID.

If `getUpdates` has no results, send another message to your bot and try again. A bot with a configured webhook cannot use `getUpdates` until that webhook is removed.

## 2. Configure local development

1. Copy `.env.example` to `.env.local` and replace the placeholders (the existing local file still needs a real bot token):
   - `TELEGRAM_BOT_TOKEN`: token from BotFather.
   - `TELEGRAM_CHAT_ID`: your private numeric chat ID.
   - `PORTFOLIO_URL`: the public URL you want included in notifications.
   - `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`: create a Redis database at [Upstash](https://upstash.com/) and use its HTTPS REST URL and token. These are needed for shared rate limiting on hosted deployments.
2. Keep `.env.local` out of source control. `.gitignore` excludes local `.env*` files other than the safe template.
3. Install or run the Vercel CLI, then launch the project from this directory:

   ```powershell
   npx vercel dev
   ```

   Use the local URL printed by the CLI. A static file server alone will not provide the `/api/contact` route. Local development uses a per-process rate limit when Upstash is not configured or its example placeholders remain; hosted Preview and Production deployments fail closed unless the shared Upstash store is configured with valid values.

## 3. Deploy to Vercel

1. Import this project into Vercel (or link the directory with `npx vercel`); select the **Other** framework preset. The root directory must contain both `index.html` and `api/contact.js`.
2. In **Project Settings → Environment Variables**, add `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `PORTFOLIO_URL`, `UPSTASH_REDIS_REST_URL`, and `UPSTASH_REDIS_REST_TOKEN` for Preview and Production as needed. Do not put credentials in HTML, source control, or build-time `NEXT_PUBLIC_*` variables.
3. Redeploy after adding or changing environment variables.
4. Confirm the deployment uses HTTPS. Vercel provides HTTPS for its deployment domains and custom domains.

The API permits five submissions per IP per 15-minute fixed window. Hosted environments use an atomic Upstash Redis counter and store only a SHA-256 hash of the IP in the key; Redis/API failures fail closed. Local mode uses a process-local fallback for development only.

## 4. Verify delivery

1. Visit the deployed HTTPS portfolio, navigate to **Contact**, and send a message using an email address you control.
2. Confirm the message arrives in the personal Telegram account associated with the configured private chat ID, including the subject, website, and UTC timestamp.
3. Confirm the exact success message appears only after Telegram confirms delivery.
4. Submit invalid or empty fields to verify client/server validation. Requests exceeding field or request limits are rejected; the sixth valid submission from the same IP in the active rate window receives HTTP 429.
5. If Telegram is unavailable or rejects a message, the visitor sees a delivery failure and no success is reported. The API returns a safe error code and message without exposing submitted content, tokens, chat IDs, or Telegram's raw response.

For a basic server-side validation check against local Vercel development, send a JSON POST to `/api/contact` with an invalid email; it should return HTTP 400 without contacting Telegram. Do not test by placing real bot tokens in shared logs, screenshots, issue trackers, or chat messages.

## API contract

`POST /api/contact` accepts JSON fields `name`, `email`, `subject`, and `message`. It also accepts an optional `website` honeypot field, which must remain empty. Name, email, subject, and message limits are 100, 254, 150, and 3,000 characters, respectively; the whole request is limited to 16 KiB. Telegram HTML formatting is applied only to fixed markup, and all visitor-supplied values are escaped.

Successful requests return `{ "success": true }` only after Telegram responds with `ok: true`. Failures return `{ "success": false, "code": "...", "message": "..." }`; invalid input uses HTTP 400, missing Telegram configuration uses 503, and Telegram delivery failures use 502. These responses never include credentials or Telegram's raw response.
