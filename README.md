# NAS Discord Bot

Discord bot and authenticated web dashboard for Nick's Ubuntu NAS.

The bot reads secrets from `/etc/nas-discord-bot.env`. Do not commit tokens or private credentials.

## Features

- Discord slash commands for NAS health and service checks
- Authenticated web dashboard with Discord OAuth
- Live system status card
- NAS folder browser
- File uploads to allowed NAS roots
- Direct file downloads with size-based fallback links
- Battery status and access controls
- Critical low-battery alert and safe shutdown guard

## Commands

- `/ping`
- `/help`
- `/server_status`
- `/docker_status`
- `/site_status`
- `/contact_count`
- `/battery_status`
- `/access`

## Low Battery Shutdown

The bot can safely power off the Ubuntu NAS when the battery is critically low. By default it triggers when the battery is at or below `10%` and the server is not plugged in.

Relevant environment variables:

- `DISCORD_BATTERY_ALERT_CHANNEL_ID=1506567792772780142`
- `NASBOT_LOW_BATTERY_SHUTDOWN_PERCENT=10`
- `NASBOT_SAFE_SHUTDOWN_SCRIPT=/usr/local/sbin/nasbot-safe-shutdown`

Install `scripts/nasbot-safe-shutdown` to `/usr/local/sbin/` and allow the bot user to run only that script with passwordless sudo.

## Runtime notes

All server inspection commands run fixed root-owned wrapper scripts through limited sudo.
The web dashboard runs on port `3020`.
