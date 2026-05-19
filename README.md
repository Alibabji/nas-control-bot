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

## Commands

- `/ping`
- `/help`
- `/server_status`
- `/docker_status`
- `/site_status`
- `/contact_count`
- `/battery_status`
- `/access`

## Runtime notes

All server inspection commands run fixed root-owned wrapper scripts through limited sudo.
The web dashboard runs on port `3020`.
