import express from 'express';
import fs from 'node:fs/promises';
import path from 'node:path';
import pino from 'pino';
import QRCode from 'qrcode';
import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState
} from '@whiskeysockets/baileys';

const PORT = Number(process.env.PORT || 10000);
const GROUP_JID = (process.env.GROUP_JID || '').trim();
const AUTH_DIR = process.env.AUTH_DIR || '/var/data/auth';
const STORE_FILE = process.env.STORE_FILE || '/var/data/moderation.json';
const QR_PAGE_PASSWORD = process.env.QR_PAGE_PASSWORD || '';
let qrImageDataUrl = null;

const LINK_REGEX =
  /\b(?:https?:\/\/|www\.)[^\s<]+|\b(?:[a-z0-9-]+\.)+[a-z]{2,24}\b(?:\/[^\s<]*)?/i;

const MEDIA_TYPES = [
  'imageMessage',
  'videoMessage',
  'audioMessage',
  'documentMessage',
  'stickerMessage'
];

const recentTexts = new Map();
const metadataCache = new Map();

let connectionState = 'starting';
let reconnectTimer = null;
let connecting = false;
let store = { violations: {}, logs: [] };

const app = express();
app.get('/healthz', (_req, res) => {
  res.json({
    ok: true,
    whatsapp: connectionState,
    targetGroupConfigured: Boolean(GROUP_JID)
  });
});
app.get('/', (_req, res) => {
  res.type('text').send('WhatsApp Group Guard is running. Open /qr to pair WhatsApp.');
});

app.get('/qr', async (req, res) => {
  if (!QR_PAGE_PASSWORD) {
    return res.status(503).type('text').send('Set QR_PAGE_PASSWORD in Render Environment before using this page.');
  }

  const auth = req.headers.authorization || '';
  const [scheme, encoded] = auth.split(' ');
  let credentials = '';
  try {
    if (scheme === 'Basic' && encoded) credentials = Buffer.from(encoded, 'base64').toString('utf8');
  } catch {}
  const password = credentials.includes(':') ? credentials.slice(credentials.indexOf(':') + 1) : '';
  if (scheme !== 'Basic' || password !== QR_PAGE_PASSWORD) {
    res.set('WWW-Authenticate', 'Basic realm="WhatsApp QR pairing"');
    return res.status(401).type('text').send('Authentication required.');
  }

  res.type('html').send(`<!doctype html>
<html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>WhatsApp Pairing QR</title>
<style>body{font-family:Arial,sans-serif;background:#f5f7f8;color:#18212b;display:grid;place-items:center;min-height:100vh;margin:0}.card{background:white;padding:28px;border-radius:16px;box-shadow:0 8px 32px #0001;text-align:center;max-width:420px;width:calc(100% - 40px)}img{width:min(300px,80vw);height:auto}.muted{color:#596575;line-height:1.5}</style></head>
<body><main class="card"><h2>WhatsApp Group Guard</h2>${qrImageDataUrl ? '<img alt="WhatsApp linking QR code" src="' + qrImageDataUrl + '">' : '<p class="muted">QR code is not ready yet. Refresh this page in a few seconds.</p>'}<p class="muted">On your phone: WhatsApp → Linked devices → Link a device. Keep this page private and do not share the QR code.</p><button onclick="location.reload()">Refresh QR</button></main></body></html>`);
});
app.listen(PORT, '0.0.0.0', () => {
  console.log(`Health server listening on ${PORT}`);
});

function normalizeJid(jid = '') {
  return String(jid).replace(/:\d+(?=@)/, '');
}

function sameJid(a, b) {
  return normalizeJid(a) === normalizeJid(b);
}

function isAdmin(metadata, jid) {
  if (!jid) return false;
  const participant = (metadata?.participants || []).find((p) =>
    sameJid(p.id || p.jid || p.phoneNumber, jid)
  );
  return Boolean(
    participant &&
    (participant.admin === 'admin' ||
      participant.admin === 'superadmin' ||
      participant.isAdmin === true)
  );
}

async function loadStore() {
  await fs.mkdir(path.dirname(STORE_FILE), { recursive: true });
  try {
    const raw = await fs.readFile(STORE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    store = {
      violations: parsed.violations || {},
      logs: Array.isArray(parsed.logs) ? parsed.logs : []
    };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await saveStore();
  }
}

async function saveStore() {
  const temporaryFile = `${STORE_FILE}.tmp`;
  await fs.writeFile(temporaryFile, JSON.stringify(store, null, 2), 'utf8');
  await fs.rename(temporaryFile, STORE_FILE);
}

async function addLog(entry) {
  store.logs.push({ at: new Date().toISOString(), ...entry });
  store.logs = store.logs.slice(-500);
  await saveStore();
}

async function getMetadata(sock, jid) {
  const cached = metadataCache.get(jid);
  if (cached && Date.now() - cached.at < 60_000) return cached.value;

  const value = await sock.groupMetadata(jid);
  metadataCache.set(jid, { at: Date.now(), value });
  return value;
}

function unwrapMessage(message) {
  let node = message || {};
  for (let i = 0; i < 8; i += 1) {
    const wrapped =
      node.ephemeralMessage?.message ||
      node.viewOnceMessage?.message ||
      node.viewOnceMessageV2?.message ||
      node.documentWithCaptionMessage?.message;
    if (!wrapped) break;
    node = wrapped;
  }
  return node;
}

function extractText(node) {
  return (
    node?.conversation ||
    node?.extendedTextMessage?.text ||
    node?.imageMessage?.caption ||
    node?.videoMessage?.caption ||
    node?.documentMessage?.caption ||
    ''
  );
}

function getMediaType(node) {
  return MEDIA_TYPES.find((type) => Boolean(node?.[type])) || null;
}

function getContextInfo(node, mediaType) {
  return (
    node?.[mediaType]?.contextInfo ||
    node?.extendedTextMessage?.contextInfo ||
    {}
  );
}

function isRepeatedText(groupJid, sender, text) {
  const normalized = text.toLowerCase().replace(/\s+/g, ' ').trim();
  if (!normalized || normalized.length < 5) return false;

  const key = `${groupJid}|${sender}|${normalized}`;
  const now = Date.now();
  const previous = recentTexts.get(key);
  recentTexts.set(key, now);

  if (recentTexts.size > 2000) {
    for (const [entryKey, timestamp] of recentTexts) {
      if (now - timestamp > 10 * 60 * 1000) recentTexts.delete(entryKey);
    }
  }

  return Boolean(previous && now - previous <= 5 * 60 * 1000);
}

function detectViolation(node, groupJid, sender) {
  const text = String(extractText(node) || '');
  const mediaType = getMediaType(node);
  const contextInfo = getContextInfo(node, mediaType);
  const forwarded =
    contextInfo.isForwarded === true ||
    Number(contextInfo.forwardingScore || 0) > 0;

  if (LINK_REGEX.test(text)) {
    return { reason: 'Link detected', text };
  }

  if (mediaType && forwarded) {
    return { reason: `Forwarded ${mediaType.replace('Message', '')} media`, text };
  }

  if (text && isRepeatedText(groupJid, sender, text)) {
    return { reason: 'Repeated message', text };
  }

  return null;
}

async function sendGroupId(sock, jid) {
  await sock.sendMessage(jid, {
    text: `Group ID:\n${jid}\n\nCopy this value into the Render environment variable GROUP_JID.`
  });
  console.log(`GROUP_JID discovered: ${jid}`);
}

async function handleMessage(sock, message) {
  const jid = message.key?.remoteJid;
  if (!jid || !jid.endsWith('@g.us')) return;
  if (message.key?.fromMe) return;
  if (GROUP_JID && jid !== GROUP_JID) return;

  const sender = message.key?.participant || message.key?.participantAlt;
  if (!sender) return;

  const node = unwrapMessage(message.message);
  const text = String(extractText(node) || '').trim();
  const command = text.toLowerCase();

  let metadata;
  try {
    metadata = await getMetadata(sock, jid);
  } catch (error) {
    console.error('Could not read group metadata:', error.message);
    return;
  }

  const senderIsAdmin = isAdmin(metadata, sender);

  // Setup command works before GROUP_JID is configured.
  if (command === '!groupid') {
    if (senderIsAdmin) await sendGroupId(sock, jid);
    return;
  }

  if (!GROUP_JID) return;
  if (jid !== GROUP_JID) return;

  if (command === '!status') {
    if (senderIsAdmin) {
      const count = Object.entries(store.violations)
        .filter(([key]) => key.startsWith(`${jid}|`))
        .length;
      await sock.sendMessage(jid, {
        text: `Group Guard is active.\nTracked members with violation records: ${count}\nPolicy: links removed; forwarded media and repeated text flagged; second violation triggers removal.`
      });
    }
    return;
  }

  if (senderIsAdmin) return;
  if (!message.message) return;

  // Fail closed: the bot must itself be a group admin before it moderates.
  if (!isAdmin(metadata, sock.user?.id)) {
    console.warn(`Bot is not an admin in target group ${jid}; moderation skipped.`);
    return;
  }

  const violation = detectViolation(node, jid, sender);
  if (!violation) return;

  try {
    // Delete the offending post for everyone before recording the strike.
    await sock.sendMessage(jid, { delete: message.key });
  } catch (error) {
    console.error('Message deletion failed; no strike recorded:', error.message);
    return;
  }

  const strikeKey = `${jid}|${sender}`;
  const previousCount = Number(store.violations[strikeKey]?.count || 0);
  const count = previousCount + 1;

  store.violations[strikeKey] = {
    count,
    lastViolationAt: new Date().toISOString(),
    lastReason: violation.reason
  };

  await addLog({
    group: jid,
    member: sender,
    action: count === 1 ? 'warning' : 'removal_attempt',
    reason: violation.reason,
    strike: count
  });

  if (count === 1) {
    await sock.sendMessage(jid, {
      text: `⚠️ @${sender.split('@')[0]}, your post was removed: ${violation.reason}.\nThis is your first warning. A second violation will result in removal from this group.`,
      mentions: [sender]
    });
    return;
  }

  try {
    await sock.groupParticipantsUpdate(jid, [sender], 'remove');
    await addLog({
      group: jid,
      member: sender,
      action: 'removed',
      reason: violation.reason,
      strike: count
    });
    await sock.sendMessage(jid, {
      text: `🚫 @${sender.split('@')[0]} has been removed after a second moderation violation.`,
      mentions: [sender]
    });
  } catch (error) {
    console.error('Member removal failed:', error.message);
    await addLog({
      group: jid,
      member: sender,
      action: 'removal_failed',
      reason: error.message,
      strike: count
    });
    await sock.sendMessage(jid, {
      text: `⚠️ The second violation was recorded, but I could not remove @${sender.split('@')[0]}. Please check that I am a group admin with permission to remove members.`,
      mentions: [sender]
    });
  }
}

async function startWhatsApp() {
  if (connecting) return;
  connecting = true;
  connectionState = 'connecting';

  try {
    await fs.mkdir(AUTH_DIR, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

    const sock = makeWASocket({
      auth: state,
      logger: pino({ level: 'silent' }),
      markOnlineOnConnect: false,
      syncFullHistory: false
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
      if (qr) {
        try {
          qrImageDataUrl = await QRCode.toDataURL(qr, { width: 360, margin: 2 });
          console.log('WhatsApp pairing QR is ready at the protected /qr page.');
        } catch (error) {
          console.error('Could not render pairing QR:', error);
        }
      }

      if (connection === 'open') {
        qrImageDataUrl = null;
        connectionState = 'connected';
        connecting = false;
        console.log('WhatsApp connected.');
        if (!GROUP_JID) {
          console.log('Setup pending: send !groupid in the target group as a group admin.');
        } else {
          console.log(`Moderation enabled for ${GROUP_JID}`);
        }
      }

      if (connection === 'close') {
        connectionState = 'disconnected';
        connecting = false;
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const loggedOut = statusCode === DisconnectReason.loggedOut;

        console.error('WhatsApp connection closed. Status:', statusCode);

        if (loggedOut) {
          console.error('Session logged out. Remove the saved auth directory and pair again only if you choose to reconnect.');
          return;
        }

        if (!reconnectTimer) {
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            startWhatsApp();
          }, 5000);
        }
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;
      for (const message of messages) {
        try {
          await handleMessage(sock, message);
        } catch (error) {
          console.error('Message handler error:', error);
        }
      }
    });
  } catch (error) {
    connecting = false;
    connectionState = 'error';
    console.error('WhatsApp startup error:', error);
    if (!reconnectTimer) {
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        startWhatsApp();
      }, 10_000);
    }
  }
}

await loadStore();
startWhatsApp();
