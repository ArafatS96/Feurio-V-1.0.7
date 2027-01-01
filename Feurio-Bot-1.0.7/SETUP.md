# Feurio Bot 1.0.7 • Render update

Deploy **Feurio Bot 1.0.7** on your existing service at **https://feurio-original-alpha.onrender.com**. Then install **Feurio Control 1.0.6** over the previous app. Keep your existing environment variables.

This release leaves any rules already stored in Discord untouched. They can still run independently. Review them in Discord server settings if you want to disable them.

## 1. Protect the running bot

Before deploying, back up the current SQLite database and the working Git revision. If you have newer code on GitHub, merge the changes instead of overwriting your newer files. Keep your existing DISCORD_TOKEN, GUILD_ID and DB_PATH. Never put a token in the APK, repository or mobile pairing screen.

**Check storage before pushing to an auto-deploy branch.** A Render Free web service loses local SQLite data on redeploy, restart or spin-down. If you have no backup or export, record your current channel IDs, settings, open tickets, giveaways and pending posts before proceeding. A manual record cannot restore all entries. A Git rollback alone cannot recover lost data. If you need all current records, verify a usable backup before updating. See [Render Free service limits](https://render.com/docs/free).

Where database access is available, create a consistent SQLite backup using the SQLite backup API and store it privately outside the instance. Verify the copy with `PRAGMA integrity_check`. Copying a live main file alone can miss changes in the WAL. A persistent disk with a correctly migrated database is needed to retain tickets, giveaways, scheduled posts and the paired session across replacements. Do not change DB_PATH to an empty location and expect previous settings to appear there. Run a single bot process.

## 2. Configure Discord first

1. Visit https://discord.com/developers/applications and select the existing Feurio application.
2. Under **Bot → Privileged Gateway Intents**, enable **Server Members Intent** and **Message Content Intent**. Save changes. Leave Presence Intent off. 
3. In Discord, enable **Developer Mode** under Advanced. Open your own profile and use **Copy User ID**. This must be the human administrator who will control the phone. Do not use the server ID or the bot ID.
4. Use the existing installation with the bot and applications.commands scopes. The bot needs View Channel, Read Message History and Send Messages in the channels you want to use. Allow Attach Files and Embed Links where needed, Pin Messages for pinning, and Manage Channels and Manage Roles for the existing ticket system. Avoid granting the bot Administrator.
5. Only pair an administrator trusted to see everything the bot can read, including private ticket channels. The app follows the bot’s channel access. Keep that scope narrow.

## 3. Update your existing GitHub and Render deployment

Extract the bot ZIP into a clean folder. For the combined archive, use the **bot** subfolder. After backing up your changes, replace the entire **src** and **test** folders to clear retired files. Copy **assets**, **diagnostics**, **package.json**, **package-lock.json**, **.node-version** and the documentation into the existing bot directory. Keep private runtime files separate.

Use the current Render service, branch, root and plan. Skip the example **render.yaml**. Applying it as a new Blueprint would provision a separate paid service. Avoid starting a second bot with the same token. Keep credentials, the live database, the APK and signing files out of Git.

| Render setting | Value |
| --- | --- |
| Branch | main or your existing production branch |
| Root Directory | X bot/discord-control-bot if that is where package.json lives. If package.json is at the repo root, leave blank. |
| Build Command | npm ci --omit=dev && npm test |
| Start Command | npm start |
| Health Check Path | /healthz |
| Node version | 24.14 or newer within Node 24 |
| MOBILE_OWNER_ID | Your Discord administrator user ID, digits only |
| DISCORD_TOKEN and GUILD_ID | Keep existing values |
| DB_PATH | Keep the existing database location |

Set MOBILE_OWNER_ID in Render Environment after enabling the Discord intents. Deploy the updated commit. The mobile routes and command stay disabled without this variable. Wait for **Configured guild available** and **Server commands registered** in the logs. An OK response at /healthz alone only confirms that HTTP is running.

## 4. Pair the phone

1. Open Feurio Control 1.0.6. If the session still works, skip to step 4. Only pair again if prompted.
2. In the configured Discord server, type **/mobile pair** with the administrator account. The reply is private. Never share the code.
3. Enter the 12-character code in Feurio Control within two minutes and tap **Connect to Feurio**. There are five attempts per code. Each code works once. Pairing a new phone replaces the previous session.
4. Open **Channels**, choose a private test channel, send a short message and verify it appears under the bot’s name. Reply from Discord and check the app. No live messages have been sent as part of the build.

The session expires after seven days. On a lost device, run **/mobile revoke** in Discord. Revocation or disconnecting the phone also cancels pending scheduled posts. To turn off mobile access entirely, revoke first, remove MOBILE_OWNER_ID and redeploy.

## 5. Controls

- **Home** shows connection, server members, open tickets, active draws, uptime and memory.
- **Channels** lists visible text and announcement channels. Search, favorite, load earlier messages and search loaded history. Tap the three dots to reply, pin or unpin. Ordinary Feurio posts can be edited or deleted. The paperclip attaches one file up to 8 MB. Search only covers the messages already loaded.
- **Create** previews text, a rich embed and an optional attachment. Everyone and here mentions are suppressed unless explicitly enabled. Scheduled posts support text and embeds without attachments or mass mentions. Times use the phone’s local time zone. A sleeping or offline worker can delay posts. Jobs over an hour late expire. Check Discord before retrying an uncertain delivery.
- **Support** opens ticket chats and supports claim, release, resolve, close and reopen. Use the existing Discord setup command to configure the ticket category. A closed ticket channel is retained.
- **Control** manages presence rotation, welcome DMs, default announcement destination, giveaways and scheduled posts.

## 6. Troubleshooting

- **No /mobile command** — Confirm the updated bot is deployed, MOBILE_OWNER_ID is set, the account has Administrator, the configured guild is correct and commands registered.
- **Gateway code 4014** — Check both privileged intents before restarting. Disable mobile mode if the required intent is unavailable.
- **Mobile API unavailable** — Check the exact host, the mobile update and the Render logs. A cold start may take time. Never enter a bot token to troubleshoot.
- **No chat history** — Check Read Message History, View Channel and Message Content. Only standard text and announcement channels are listed, including accessible ticket channels.
- **Lost pairing after redeploy** — Check database persistence and pair again. A seven-day session can also expire normally.

## 7. Monitor HTTP and Discord separately

Only add the second UptimeRobot HTTP(S) monitor after 1.0.7 is running. Use GET or HEAD. Expect HTTP 200 on both. Keep the Render health check on **/healthz** to avoid restarting the process during a Discord outage.

| Monitor | Exact URL | What success means |
| --- | --- | --- |
| Feurio Web | https://feurio-original-alpha.onrender.com/healthz | HTTP responds |
| Feurio Discord | https://feurio-original-alpha.onrender.com/readyz | The gateway is online and the configured guild is available |

- Both unavailable — inspect Render Events, Logs and memory metrics for the same minute. Check restart, deployment, sleep, resource limit and network events. A timeout alone cannot identify the cause.
- Web 200 and Discord 503 — check for gateway reconnects, login rejection, missing intents or a missing guild. Short reconnects can clear automatically.
- Both 200 and app unavailable — check pairing expiry, connectivity, administrator status, permissions and the API response. A successful gateway check does not test message delivery.
- HTTP 404 at /readyz — confirm the deployment version and hostname. Version 1.0.3 has no readiness endpoint.

## 8. Automatic maintenance

A 30-second task expires stale in-memory entries and requests SQLite cache release under pressure. There is no periodic reboot. SQL statement reuse is capped per connection. Live event streams close on disconnect. A single large mobile post can run at a time. Regular mobile requests are limited to 12 in flight. At 72% of the effective memory budget, the bot defers large attachments and sends welcome DMs without the GIF. The welcome queue skips excess arrivals beyond 256 waiting. A busy upload can return 429. Check Discord before retrying uncertain sends.

The default budget is the smaller of 512 MiB and any lower detected process constraint. An optional MEMORY_BUDGET_MB override changes the default. This is a threshold for reducing work. Total instance memory also covers other processes and can still reach the host limit.

Search runtime logs for **FeurioRuntime** at startup, every five minutes and when pressure changes. Times use UTC. Add six hours for Bangladesh time. Look for rssMiB (current process memory), peakSampleMiB (highest sampled value in this window), processPeakMiB (highest RSS since startup), heapUsedMiB, pressure, streams, pendingMobile, discord, delayMaxMs and uptimeSec. Sudden termination may prevent the last log from being written. Confirm suspected out-of-memory events with the host logs.

## 9. Verify or roll back

Run `npm ci --omit=dev && npm test` locally using Node 24.14 or later within 24.x. See VERIFICATION.txt for the offline test scope. After updating, check the 1.0.7 runtime log, HTTP and Discord monitors, and an authorized private test channel. Confirm your existing setup before resuming scheduled work.

For a rollback, restore the previous known working commit and use the same service and data path. Avoid concurrent writers. Restore a verified database backup only if needed, with the bot stopped and after safeguarding any newer records. Recheck pending jobs against Discord to avoid duplicate delivery.
