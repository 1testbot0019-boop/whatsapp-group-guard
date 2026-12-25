# WhatsApp Group Guard

A Node.js group moderation prototype using Baileys. It is unofficial and is not affiliated with WhatsApp.

## Moderation policy

- Deletes messages containing URLs.
- Deletes forwarded media (images, videos, audio, documents and stickers).
- Deletes repeated identical text from the same member within five minutes.
- First violation: warning.
- Second and later violations: attempts to remove the member.
- Group admins are exempt.
- The bot must be a group admin to delete other members' messages and remove members.

This does not use AI to understand the visual contents of images or videos. It detects forwarded media and media captions containing links. Ordinary non-forwarded media without links is allowed.

## Requirements

- Node.js 20+
- A Render paid web service with a persistent disk mounted at `/var/data`
- A dedicated WhatsApp account, added to the group and promoted to admin
- A GitHub repository

## Environment variables

| Key | Value |
|---|---|
| `AUTH_DIR` | `/var/data/auth` |
| `STORE_FILE` | `/var/data/moderation.json` |
| `GROUP_JID` | Leave unset during first pairing; set it after running `!groupid` |

## Local run

```bash
npm install
AUTH_DIR=./auth STORE_FILE=./data/moderation.json npm start
```

On Windows PowerShell:

```powershell
$env:AUTH_DIR="./auth"
$env:STORE_FILE="./data/moderation.json"
npm start
```

Scan the QR in the terminal with WhatsApp > Linked devices > Link a device.

## Render setup

Create a Web Service connected to this repository:

- Runtime: Node
- Build command: `npm install`
- Start command: `npm start`
- Plan: paid Starter or higher
- Health check path: `/healthz`
- Persistent disk mount path: `/var/data`

Set:
- `AUTH_DIR=/var/data/auth`
- `STORE_FILE=/var/data/moderation.json`

Deploy. Open Render Logs and scan the QR code with the dedicated WhatsApp account.

In the target group, send `!groupid` as a group admin. Copy the returned group ID into Render as `GROUP_JID`, then redeploy. Promote the connected WhatsApp account to group admin.

Admin command:
- `!groupid` — show the group ID
- `!status` — show basic moderation status

## Important

Do not commit the authentication folder, QR code, pairing code, or session credentials to GitHub or share them. Anyone with the session credentials may be able to access the linked WhatsApp account.

Render Free web services sleep and have ephemeral filesystems; they are not suitable for keeping this WhatsApp session continuously connected. A persistent disk requires a paid service.

WhatsApp says unofficial clients violate its Terms of Service and may lead to account restrictions or bans. Use at your own risk.
