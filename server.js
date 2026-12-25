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

// Set DATA_DIR=/var/data only when a Render persistent disk is mounted there.
// Without a disk, ./data is writable but may be erased during a redeploy/restart.
const DATA_DIR = process.env.DATA_DIR || './data';
const AUTH_DIR = process.env.AUTH_DIR || path.join(DATA_DIR, 'auth');
const STORE_FILE = process.env.STORE_FILE || path.join(DATA_DIR, 'moderation.json');

const GROUP_JID = (process.env.GROUP_JID || '').trim();
const QR_PAGE_PASSWORD = process.env.QR_PAGE_PASSWORD || '';

const MEDIA_SPAM_COUNT = Math.max(2, Number(process.env.MEDIA_SPAM_COUNT || 3));
const MEDIA_WINDOW_MS = Math.max(5000, Number(process.env.MEDIA_WINDOW_MS || 20000));

const MEDIA_TYPES = [
  'imageMessage',
  'videoMessage',
  'audioMessage',
  'documentMessage',
  'stickerMessage'
];

// Detect URLs, bare domains, WhatsApp invites, social links and common short links.
const LINK_REGEX =
  /(?:https?:\/\/|www\.|wa\.me\/|chat\.whatsapp\.com\/|bit\.ly\/|tinyurl\.com\/|t\.me\/|(?:[a-z0-9-]+\.)+(?:com|in|org|net|co|io|me|tv|ly|gg|app|info|biz|xyz|uk|us|ca|au|de|fr|jp|site|online|store|tech|ai)\b)/i;

const app = express();
let qrImageDataUrl = null;
let connectionState = 'starting';
let reconnectTimer = null;
let connecting = false;
let store = { violations: {}, logs: [] };

const metadataCache = new Map();
const mediaActivity = new Map();
const recentTexts = new Map();
const processedMessages = new Set();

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
  await fs.mkdir(AUTH_DIR, { recursive: true });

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

let saveQueue = Promise.resolve();

function saveStore() {
  saveQueue = saveQueue.then(async () => {
    await fs.mkdir(path.dirname(STORE_FILE), { recursive: true });
    const temporaryFile = STORE_FILE + '.tmp';
    await fs.writeFile(temporaryFile, JSON.stringify(store, null, 2), 'utf8');
    await fs.rename(temporaryFile, STORE_FILE);
  }).catch((error) => {
    console.error('Could not save moderation data:', error);
  });
  return saveQueue;
}

async function addLog(entry) {
  store.logs.push({ at: new Date().toISOString(), ...entry });
  store.logs = store.logs.slice(-500);
  await saveStore();
}

async function getMetadata(sock, jid) {
  const cached = metadataCache.get(jid);
  if (cached && Date.now() - cached.at < 60000) return cached.value;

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
    node?.buttonsResponseMessage?.selectedDisplayText ||
    node?.listResponseMessage?.title ||
    ''
  );
}

function getMediaType(node) {
  return MEDIA_TYPES.find((type) => Boolean(node?.[type])) || null;
}

function getContextInfo(node, mediaType) {
  return (
    (mediaType && node?.[mediaType]?.contextInfo) ||
    node?.extendedTextMessage?.contextInfo ||
    {}
  );
}

function detectLink(text) {
  return LINK_REGEX.test(String(text || ''));
}

function detectRepeatedText(groupJid, sender, text) {
  const normalized = String(text || '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (!normalized || normalized.length < 5) return false;

  const key = groupJid + '|' + sender + '|' + normalized;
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

function detectMediaSpam(groupJid, sender) {
  const key = groupJid + '|' + sender;
  const now = Date.now();
  const recent = (mediaActivity.get(key) || []).filter(
    (timestamp) => now - timestamp <= MEDIA_WINDOW_MS
  );
  recent.push(now);

  if (recent.length >= MEDIA_SPAM_COUNT) {
    mediaActivity.delete(key);
    return true;
  }

  mediaActivity.set(key, recent);
  return false;
}

function detectViolation(node, groupJid, sender) {
  const text = String(extractText(node) || '');
  const mediaType = getMediaType(node);
  const contextInfo = getContextInfo(node, mediaType);
  const forwarded =
    contextInfo.isForwarded === true ||
    Number(contextInfo.forwardingScore || 0) > 0;

  if (detectLink(text)) {
    return { reason: 'Sharing links is not allowed' };
  }

  if (mediaType && detectMediaSpam(groupJid, sender)) {
    return {
      reason:
        'Sending ' + MEDIA_SPAM_COUNT + ' or more media messages within ' +
        Math.round(MEDIA_WINDOW_MS / 1000) + ' seconds is not allowed'
    };
  }

  if (mediaType && forwarded) {
    return { reason: 'Forwarded media is not allowed' };
  }

  if (text && detectRepeatedText(groupJid, sender, text)) {
    return { reason: 'Repeated messages are not allowed' };
  }

  return null;
}

async function sendGroupId(sock, jid) {
  await sock.sendMessage(jid, {
    text:
      'Group ID:\n' + jid +
      '\n\nCopy this value into the Render environment variable GROUP_JID.'
  });
  console.log('Target group ID discovered: ' + jid);
}

async function applyViolation(sock, jid, sender, messageKey, reason) {
  try {
    await sock.sendMessage(jid, { delete: messageKey });
  } catch (error) {
    console.error('Message deletion failed; strike was not recorded:', error.message);
    return;
  }

  const strikeKey = jid + '|' + sender;
  const previousCount = Number(store.violations[strikeKey]?.count || 0);
  const count = previousCount + 1;

  store.violations[strikeKey] = {
    count,
    lastViolationAt: new Date().toISOString(),
    lastReason: reason
  };

  await addLog({
    group: jid,
    member: sender,
    action: count === 1 ? 'warning' : 'removal_attempt',
    reason,
    strike: count
  });

  const mention = '@' + sender.split('@')[0];

  if (count === 1) {
    await sock.sendMessage(jid, {
      text:
        '⚠️ ' + mention + ', your message was deleted: ' + reason +
        '. This is your first warning. One more violation will result in removal from this group.',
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
      reason,
      strike: count
    });
    await sock.sendMessage(jid, {
      text: '🚫 ' + mention + ' has been removed after a second moderation violation.',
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
      text:
        '⚠️ The second violation was recorded, but I could not remove ' + mention +
        '. Please check that I am a group admin with permission to remove members.',
      mentions: [sender]
    });
  }
}

async function handleMessage(sock, message) {
  const jid = message.key?.remoteJid;
  if (!jid || !jid.endsWith('@g.us') || message.key?.fromMe) return;

  const messageId = message.key?.id;
  if (messageId && processedMessages.has(messageId)) return;
  if (messageId) {
    processedMessages.add(messageId);
    if (processedMessages.size > 2000) {
      const first = processedMessages.values().next().value;
      processedMessages.delete(first);
    }
  }

  const sender = message.key?.participant || message.key?.participantAlt;
  if (!sender) return;

  // When GROUP_JID is not set, only the admin setup command is handled.
  if (GROUP_JID && jid !== GROUP_JID) return;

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

  if (command === '!groupid') {
    if (senderIsAdmin) await sendGroupId(sock, jid);
    return;
  }

  if (!GROUP_JID) return;

  if (command === '!status') {
    if (senderIsAdmin) {
      const count = Object.entries(store.violations)
        .filter(([key]) => key.startsWith(jid + '|')).length;
      await sock.sendMessage(jid, {
        text:
          'Group Guard is active.\nTracked members with violation records: ' + count +
          '\nPolicy: links deleted; media spam detected; first violation warns; second violation removes.'
      });
    }
    return;
  }

  if (senderIsAdmin || !message.message) return;

  // Do not moderate unless the bot itself is a group admin.
  if (!isAdmin(metadata, sock.user?.id)) {
    console.warn('Bot is not a group admin in ' + jid + '; moderation skipped.');
    return;
  }

  const violation = detectViolation(node, jid, sender);
  if (!violation) return;

  await applyViolation(sock, jid, sender, message.key, violation.reason);
}

function isAuthorized(req) {
  if (!QR_PAGE_PASSWORD) return false;

  const auth = req.headers.authorization || '';
  const parts = auth.split(' ');
  if (parts[0] !== 'Basic' || !parts[1]) return false;

  try {
    const credentials = Buffer.from(parts[1], 'base64').toString('utf8');
    const separator = credentials.indexOf(':');
    const password = separator >= 0 ? credentials.slice(separator + 1) : '';
    return password === QR_PAGE_PASSWORD;
  } catch {
    return false;
  }
}

app.get('/healthz', (_req, res) => {
  res.json({
    ok: true,
    whatsapp: connectionState,
    targetGroupConfigured: Boolean(GROUP_JID)
  });
});

app.get('/', (_req, res) => {
  res.type('html').send(
    '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>WhatsApp Group Guard</title></head><body style="font-family:Arial,sans-serif;padding:32px">' +
    '<h2>WhatsApp Group Guard</h2><p>Service status: ' + connectionState +
    '</p><p>Open <a href="/qr">/qr</a> to pair WhatsApp. The QR page is password protected.</p>' +
    '<p>Health check: <a href="/healthz">/healthz</a></p></body></html>'
  );
});

app.get('/qr', (req, res) => {
  if (!QR_PAGE_PASSWORD) {
    return res.status(503).type('text').send(
      'Set QR_PAGE_PASSWORD in Render Environment before using this page.'
    );
  }

  if (!isAuthorized(req)) {
    res.set('WWW-Authenticate', 'Basic realm="WhatsApp QR pairing"');
    return res.status(401).type('text').send('Authentication required.');
  }

  const qrContent = qrImageDataUrl
    ? '<img alt="WhatsApp linking QR code" src="' + qrImageDataUrl +
      '" style="width:min(300px,80vw);height:auto">'
    : '<p>QR code is not ready yet. This page refreshes automatically.</p>';

  res.type('html').send(
    '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta http-equiv="refresh" content="5"><title>WhatsApp Pairing QR</title>' +
    '<style>body{font-family:Arial,sans-serif;background:#f5f7f8;color:#18212b;display:grid;place-items:center;min-height:100vh;margin:0}' +
    '.card{background:white;padding:28px;border-radius:16px;box-shadow:0 8px 32px #0001;text-align:center;max-width:420px;width:calc(100% - 40px)}' +
    '.muted{color:#596575;line-height:1.5}</style></head><body><main class="card">' +
    '<h2>WhatsApp Group Guard</h2>' + qrContent +
    '<p class="muted">WhatsApp → Linked devices → Link a device. Do not share this QR code or the QR page password.</p>' +
    '<p class="muted">Connection: ' + connectionState + '</p></main></body></html>'
  );
});

app.listen(PORT, '0.0.0.0', () => {
  console.log('Health server listening on ' + PORT);
  console.log('Data directory: ' + path.resolve(DATA_DIR));
  console.log(GROUP_JID ? 'Target group: ' + GROUP_JID : 'Setup required: send !groupid in the target group as an admin.');
});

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
      syncFullHistory: false,
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000
    });

    sock.ev.on('creds.update', saveCreds);

    // IMPORTANT: async is required because QRCode.toDataURL uses await below.
    sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
      if (qr) {
        try {
          qrImageDataUrl = await QRCode.toDataURL(qr, {
            width: 360,
            margin: 2
          });
          console.log('WhatsApp QR is ready at the protected /qr page.');
        } catch (error) {
          console.error('Could not generate QR code:', error);
        }
      }

      if (connection === 'open') {
        qrImageDataUrl = null;
        connectionState = 'connected';
        connecting = false;
        console.log('WhatsApp connected.');
        if (!GROUP_JID) {
          console.log('Send !groupid in the target group as a group admin to get its ID.');
        } else {
          console.log('Moderation enabled for ' + GROUP_JID);
        }
      }

      if (connection === 'close') {
        connectionState = 'disconnected';
        connecting = false;
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const loggedOut = statusCode === DisconnectReason.loggedOut;
        console.error('WhatsApp connection closed. Status: ' + statusCode);

        if (loggedOut) {
          console.error('WhatsApp session logged out. Re-pair using the protected /qr page.');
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
      for (const message of messages || []) {
        try {
          await handleMessage(sock, message);
        } catch (error) {
          console.error('Message moderation error:', error);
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
      }, 10000);
    }
  }
}

try {
  await loadStore();
  startWhatsApp();
} catch (error) {
  console.error('Could not initialize data storage:', error);
  process.exit(1);
}
