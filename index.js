const express = require('express');
const fs = require('fs');
const path = require('path');
const QRCode = require('qrcode');
const pino = require('pino');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
} = require('@whiskeysockets/baileys');

const app = express();
app.use(express.json());

// CORS for Netlify send-tool
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// ── State ──
const AUTH_DIR = path.join(__dirname, 'auth_state');
const PDF_PATH = path.join(__dirname, 'assets', 'Alpha-Profile.pdf');
const FORM_LINK = 'https://docs.google.com/forms/d/e/1FAIpQLScngxlRz2y4gb2Bx_EtcFL3Pz9a1GeChy8HEXJVfbb_B9jmWQ/viewform?usp=sharing';

let sock = null;
let qrDataUrl = null;
let connected = false;
let lastQrTime = 0;

const logger = pino({ level: 'warn' });

// ── WhatsApp Connection ──
async function connectWhatsApp() {
  if (!fs.existsSync(AUTH_DIR)) fs.mkdirSync(AUTH_DIR, { recursive: true });

  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();

  sock = makeWASocket({
    version,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger),
    },
    logger,
    printQRInTerminal: true,
    generateHighQualityLinkPreview: false,
    markOnlineOnConnect: false,
  });

  // Save credentials on update
  sock.ev.on('creds.update', saveCreds);

  // Connection updates
  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      console.log('[WA] QR code received — scan it to connect');
      qrDataUrl = await QRCode.toDataURL(qr);
      lastQrTime = Date.now();
      connected = false;
    }

    if (connection === 'open') {
      console.log('[WA] Connected!');
      connected = true;
      qrDataUrl = null;
    }

    if (connection === 'close') {
      connected = false;
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      console.log(`[WA] Disconnected. Status: ${statusCode}. Reconnecting: ${shouldReconnect}`);
      if (shouldReconnect) {
        setTimeout(connectWhatsApp, 3000);
      } else {
        console.log('[WA] Logged out — clearing auth and restarting');
        fs.rmSync(AUTH_DIR, { recursive: true, force: true });
        setTimeout(connectWhatsApp, 3000);
      }
    }
  });
}

// ── Message Builder ──
function buildMessage(clientName, staffName, role) {
  if (role && role.trim()) {
    return `Hello ${clientName},\n\nThis is Immanuel from *Alpha*. You have spoken to ${staffName} regarding a *${role}*.\n\nKindly fill up our form so we can understand your requirements better:\n\n${FORM_LINK}\n\nWe have also attached our company profile for your reference. Please feel free to reach out at any time.\n\nThank you.`;
  }
  return `Hello ${clientName},\n\nThank you for reaching out to *Alpha*. ${staffName} has passed on your details and we are glad to connect with you.\n\nTo help us serve you better, kindly fill up our form at your earliest convenience:\n\n${FORM_LINK}\n\nWe have also attached our company profile for your reference. Please feel free to call or message us at any time.\n\nThank you.`;
}

// ── Routes ──

// Health check
app.get('/', (req, res) => {
  if (!connected && qrDataUrl) {
    // Show QR page
    return res.send(`<!DOCTYPE html>
<html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Alpha Sender - Scan QR</title>
<style>body{background:#0b141a;color:#e9edef;font-family:-apple-system,sans-serif;display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:100vh;margin:0}
h1{color:#00a884;margin-bottom:8px}p{color:#8696a0;margin-bottom:24px}img{border-radius:12px;background:#fff;padding:16px}
.refresh{color:#00a884;text-decoration:none;margin-top:16px;font-size:14px}</style>
<meta http-equiv="refresh" content="10"></head>
<body><h1>Alpha Sender</h1><p>Scan this QR code with your WhatsApp</p>
<img src="${qrDataUrl}" width="280"><a class="refresh" href="/">Page refreshes automatically...</a></body></html>`);
  }
  res.json({ alive: true, connected, uptime: Math.floor(process.uptime()) });
});

// Status endpoint for Netlify tool
app.get('/api/status', (req, res) => {
  res.json({ online: true, connected, uptime: Math.floor(process.uptime()) });
});

// Send message endpoint
app.post('/api/send', async (req, res) => {
  if (!connected || !sock) {
    return res.status(503).json({ error: 'WhatsApp not connected. Scan QR first.' });
  }

  const { phone, clientName, role, staffName } = req.body;
  if (!phone || !clientName) {
    return res.status(400).json({ error: 'phone and clientName are required' });
  }

  // Normalize phone: remove spaces, dashes, parens, ensure no leading +
  const cleanPhone = phone.replace(/[\s\-()+ ]/g, '');
  const jid = cleanPhone + '@s.whatsapp.net';

  try {
    const message = buildMessage(clientName, staffName || 'the team', role || '');

    // Send text message
    await sock.sendMessage(jid, { text: message });
    console.log(`[SEND] Text sent to ${clientName} (${cleanPhone})`);

    // Send PDF if it exists
    if (fs.existsSync(PDF_PATH)) {
      const pdfBuffer = fs.readFileSync(PDF_PATH);
      await sock.sendMessage(jid, {
        document: pdfBuffer,
        mimetype: 'application/pdf',
        fileName: 'Alpha-Profile.pdf',
      });
      console.log(`[SEND] PDF sent to ${clientName}`);
    }

    res.json({ ok: true, message: `Sent to ${clientName}` });
  } catch (err) {
    console.error(`[SEND] Failed for ${clientName}:`, err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── Also support the old /api/scan-backlog format for compatibility ──
app.post('/api/scan-backlog', async (req, res) => {
  if (!connected || !sock) {
    return res.status(503).json({ error: 'WhatsApp not connected.' });
  }

  if (req.body?.single) {
    const { phone, clientName, role, roleAbbrev } = req.body.single;
    try {
      const cleanPhone = phone.replace(/[\s\-()+ ]/g, '');
      const jid = cleanPhone + '@s.whatsapp.net';
      const message = buildMessage(clientName, 'the team', role || '');

      await sock.sendMessage(jid, { text: message });
      if (fs.existsSync(PDF_PATH)) {
        const pdfBuffer = fs.readFileSync(PDF_PATH);
        await sock.sendMessage(jid, {
          document: pdfBuffer,
          mimetype: 'application/pdf',
          fileName: 'Alpha-Profile.pdf',
        });
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  } else {
    res.status(400).json({ error: 'Missing single field' });
  }
});

// ── Start ──
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`[SERVER] Alpha Sender running on port ${PORT}`);
  connectWhatsApp();
});
