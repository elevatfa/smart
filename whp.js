// Pentru rulare, redenumeste acest fisier whp.js (extensia .js(2) nu este o extensie Node valida).
// Revizie: ~, categorii main.py, comenzi proprii selective, blockcall, media si stabilitate.
// Nu poate garanta uptime infinit sau zero sonerie pe telefon; depinde de WhatsApp si host.
// ===== QUIET SIGNAL NOISE: ascunde erorile de decriptare WhatsApp (Bad MAC / MessageCounterError) =====
(() => {
  const NOISE = /Bad MAC|Failed to decrypt message|Session error|No matching sessions|MessageCounterError|Key used already|Closing open session|Closing session|Decrypted message with closed session|SessionEntry|session_cipher|queue_job/i;
  for (const m of ['log', 'error', 'warn', 'info']) {
    const orig = console[m].bind(console);
    console[m] = (...a) => {
      try { if (a.some(x => NOISE.test(typeof x === 'string' ? x : (x && (x.stack || x.message)) || ''))) return; } catch {}
      orig(...a);
    };
  }
})();
// v28 NONSTOP: fara blocaje dupa zile (timeouts pe pornire/trimitere, fara leak de memorie), watchdog silentios,
//      cooldown-uri anti rate-limit, .vv reparat (poza/video/vocal view-once), erorile nu mai ajung in chat.
// v27 stability: o singura conexiune activa, watchdog fara ping-uri suprapuse si uptime persistent la reconectare.
// v26 loc: rezolva JID-uri @lid la numar real (altfel WA inghit mesajul); live pe 2 metode, pin la esec.
// v22 KNULL NONSTOP — comenzi rapide, watchdog pe socket mort, reconectare instant.
// v21 KNULL ULTRA-STABLE — never dies, watchdog + soft 401 handling.
// v20 KNULL STABLE — no-prefix commands, quiet logs, reconnect-safe loops.
// ===== v28: aceeasi eroare nu mai umple terminalul (max o data la 60s) =====
(() => {
  const seen = new Map();
  for (const m of ['error', 'warn']) {
    const orig = console[m].bind(console);
    console[m] = (...a) => {
      try {
        const key = a.map(x => typeof x === 'string' ? x : (x && x.message) || '').join(' ').slice(0, 200);
        const now = Date.now();
        const last = seen.get(key) || 0;
        if (now - last < 60000) return;
        seen.set(key, now);
        if (seen.size > 500) for (const k of seen.keys()) { seen.delete(k); if (seen.size <= 300) break; }
      } catch {}
      orig(...a);
    };
  }
})();
// Supraveghetorul extern poate detecta inclusiv blocarea completa a procesului.
// Nu trimitem ping-uri suplimentare catre WhatsApp.
if (typeof process.send === 'function' && process.env.WHP_SUPERVISED === '1') {
    const reportHealth = () => {
        if (!process.connected) return;
        try { process.send({ type: 'whp-heartbeat' }, () => {}); } catch {}
    };
    reportHealth();
    setInterval(reportHealth, 5000);
}

// Node 18 compatibility: Baileys uses the Web Crypto global during startup.
if (!globalThis.crypto) {
    globalThis.crypto = require('node:crypto').webcrypto;
}


// [v6] Patch-ul care rescria node_modules a fost eliminat: el corupea Baileys
// si producea 'Waiting for this message' la destinatari.




const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, downloadMediaMessage, jidDecode, jidEncode, jidNormalizedUser, fetchLatestBaileysVersion, generateWAMessageFromContent, proto } = require('@whiskeysockets/baileys');
const { Boom } = require('@hapi/boom');
const P = require('pino');
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const readline = require('readline');
const qrcode = require('qrcode-terminal');
const { spawn } = require('child_process');
const os = require('os');

// ===================== CONFIG =====================
// Numarul tau de telefon (format international, fara + sau spatii)
const PHONE_NUMBER = String(process.env.PHONE_NUMBER || '40743370530').replace(/[^0-9]/g, '');

const PREFIXES = ['~'];
const { AsyncLocalStorage } = require('node:async_hooks');
const commandContext = new AsyncLocalStorage();
// Sterge comanda numai dupa ce un raspuns a fost trimis cu succes in acelasi chat.
const AUTO_DELETE_COMMANDS = true;
const AUTO_DELETE_DELAY_MS = 0;
const ALLOW_GROUP_COMMANDS = process.env.ALLOW_GROUP_COMMANDS === '1'; // implicit oprit: altii nu-ti pot folosi botul
const BOT_TITLE = 'knull';
const DEBUG_ERRORS = process.env.DEBUG_BOT === '1';
// [v17] log brut pentru fiecare mesaj primit (ca sa vezi daca WhatsApp iti mai livreaza evenimente)
const DEBUG_RAW = process.env.DEBUG_RAW === '1';
// [v17] filtrul de timp poate fi oprit complet (LIVE_FILTER=0) daca ceasul sistemului e decalat
const LIVE_FILTER = process.env.LIVE_FILTER !== '0';
const GROUP_DEBUG = process.env.DEBUG_GROUP === '1';
const QUIET_TERMINAL = process.env.QUIET_TERMINAL !== '0';
const PREFIXLESS_COMMANDS = false; // Numai ~comanda; .vv este exceptia.
const SCRIPT_NAME = 'KNULL WhatsApp Selfbot';
const DATA_DIR = path.join(__dirname, 'data');
const ARHIVA_DIR = path.join(__dirname, 'arhiva');

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(ARHIVA_DIR)) fs.mkdirSync(ARHIVA_DIR, { recursive: true });

const SPAM_NOTES_FILE = path.join(DATA_DIR, 'spam_notepad.txt');
const REPLY_NOTES_FILE = path.join(DATA_DIR, 'reply_notepad.txt');
const BEEF_NOTES_FILE = path.join(DATA_DIR, 'beef_notepad.txt');
const GROUP_NOTES_FILE = path.join(DATA_DIR, 'group_notepad.txt');

// Lista locala de apeluri respinse; nu blocheaza mesajele utilizatorului.
const BLOCK_CALL_FILE = path.join(DATA_DIR, 'block_calls.json');
const blockedCalls = new Set();
try {
    const values = JSON.parse(fs.readFileSync(BLOCK_CALL_FILE, 'utf8'));
    if (Array.isArray(values)) for (const value of values) {
        if (typeof value === 'string' && /^\d+@(s\.whatsapp\.net|lid)$/.test(value)) blockedCalls.add(value);
    }
} catch (error) { if (error.code !== 'ENOENT') console.error('[blockcall] Lista nu a putut fi citita:', error.message); }
function saveBlockedCalls() {
    const temp = BLOCK_CALL_FILE + '.tmp';
    fs.writeFileSync(temp, JSON.stringify([...blockedCalls], null, 2), { mode: 0o600 });
    fs.renameSync(temp, BLOCK_CALL_FILE);
}
function isCallBlocked(jid) {
    return [...blockedCalls].some(target => jidsMatch(target, jid));
}


// ===================== UTILS =====================
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
// v28: orice operatie care poate atarna (retea/WhatsApp) primeste o limita de timp,
// altfel o singura promisiune blocata oprea toata coada de mesaje / repornirea.
function withTimeout(promise, ms, label = 'operatie') {
    let timer = null;
    return Promise.race([
        Promise.resolve(promise),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label}: timeout dupa ${Math.round(ms / 1000)}s`)), ms); })
    ]).finally(() => { if (timer) clearTimeout(timer); });
}
function cleanLog(...args) { if (!QUIET_TERMINAL) console.log(...args); }

// Momentul pornirii scriptului: tot ce e mai vechi e considerat istoric si ignorat.
const PROCESS_STARTED_AT = Date.now();
const BOT_START_TS = Math.floor(PROCESS_STARTED_AT / 1000);
const LIVE_GRACE_SECONDS = Number(process.env.LIVE_GRACE_SECONDS || 900);

// Uptime-ul apartine procesului, nu conexiunii WhatsApp: nu se reseteaza la reconnect.
function uptime() {
    const s = Math.max(0, Math.floor((Date.now() - PROCESS_STARTED_AT) / 1000));
    const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    return `${d}z ${h}h ${m}m ${sec}s`;
}

function getMessageTimestamp(msg) {
    const raw = msg?.messageTimestamp;
    if (raw == null) return null;
    if (typeof raw === 'number') return raw;
    if (typeof raw === 'string') { const n = Number(raw); return Number.isFinite(n) ? n : null; }
    if (typeof raw.toNumber === 'function') { try { return raw.toNumber(); } catch { return null; } }
    if (typeof raw.low === 'number') return raw.low;
    return null;
}

// true doar pentru mesajele primite/trimise dupa ce scriptul a pornit.
// NU mai filtram dupa tipul upsert-ului: mesajele proprii (comenzile tale)
// vin adesea ca 'append', nu 'notify' -> asa se pierdeau =help / !help.
// Filtram doar dupa timp: orice mesaj mai vechi decat pornirea e istoric.
function isLiveMessage(msg, _upsertType) {
    if (!LIVE_FILTER) return true;
    // [v17] comenzile TALE nu se filtreaza niciodata dupa timp (ceas decalat / ts lipsa
    //       la mesajele proprii facea sa para ca botul e mort).
    if (msg?.key?.fromMe) return true;
    const ts = getMessageTimestamp(msg);
    if (ts == null) return true;
    return ts >= (BOT_START_TS - LIVE_GRACE_SECONDS);
}

// anti-dublura: acelasi mesaj poate veni de mai multe ori (notify + append)
const processedMsgIds = new Set();
// [v8] ID-urile mesajelor trimise de BOT (raspunsuri/usage). Nu trebuie
// procesate niciodata ca si comenzi, altfel un text de tip "=delay [secunde]"
// se auto-declanseaza la infinit.
const botSentMsgIds = new Set();
function rememberBotSent(id) {
    if (!id) return;
    botSentMsgIds.add(id);
    if (botSentMsgIds.size > 3000) {
        for (const k of botSentMsgIds) { botSentMsgIds.delete(k); if (botSentMsgIds.size <= 2000) break; }
    }
}
function alreadyProcessed(id) {
    if (!id) return false;
    if (processedMsgIds.has(id)) return true;
    processedMsgIds.add(id);
    if (processedMsgIds.size > 3000) {
        for (const k of processedMsgIds) { processedMsgIds.delete(k); if (processedMsgIds.size <= 2000) break; }
    }
    return false;
}

// Sterge (pentru toata lumea) mesajul propriu care contine comanda.
async function deleteCommandMessage(sock, msg) {
    if (!AUTO_DELETE_COMMANDS) return;
    if (!msg?.key?.fromMe) return; // putem sterge pentru toti doar mesajele noastre
    try {
        if (AUTO_DELETE_DELAY_MS > 0) await sleep(AUTO_DELETE_DELAY_MS);
        await sock.sendMessage(msg.key.remoteJid, { delete: msg.key });
    } catch (err) {
        if (typeof DEBUG_ERRORS !== 'undefined' && DEBUG_ERRORS) {
            console.error('[autodelete]', err?.message || err);
        }
    }
}


function unwrapMessageContent(message) {
    let current = message;
    for (let depth = 0; depth < 6 && current; depth++) {
        if (current.deviceSentMessage?.message) { current = current.deviceSentMessage.message; continue; }
        if (current.ephemeralMessage?.message) { current = current.ephemeralMessage.message; continue; }
        if (current.viewOnceMessage?.message) { current = current.viewOnceMessage.message; continue; }
        if (current.viewOnceMessageV2?.message) { current = current.viewOnceMessageV2.message; continue; }
        if (current.viewOnceMessageV2Extension?.message) { current = current.viewOnceMessageV2Extension.message; continue; }
        if (current.documentWithCaptionMessage?.message) { current = current.documentWithCaptionMessage.message; continue; }
        break;
    }
    return current || {};
}

function extractMediaMessage(message) {
    let current = message;
    let isViewOnce = false;

    for (let depth = 0; depth < 7 && current; depth++) {
        if (current.deviceSentMessage?.message) {
            current = current.deviceSentMessage.message;
            continue;
        }
        if (current.ephemeralMessage?.message) {
            current = current.ephemeralMessage.message;
            continue;
        }
        if (current.documentWithCaptionMessage?.message) {
            current = current.documentWithCaptionMessage.message;
            continue;
        }
        const viewOnceWrapper =
            current.viewOnceMessage ||
            current.viewOnceMessageV2 ||
            current.viewOnceMessageV2Extension;
        if (viewOnceWrapper?.message) {
            isViewOnce = true;
            current = viewOnceWrapper.message;
            continue;
        }
        break;
    }

    const type = current?.imageMessage
        ? 'image'
        : current?.videoMessage
            ? 'video'
            : current?.audioMessage
                ? 'audio'
                : null;
    if (!type) return null;
    if (current[type + 'Message']?.viewOnce) isViewOnce = true;
    // pastram doar campul media (fara contextInfo etc.)
    current = { [type + 'Message']: current[type + 'Message'] };

    return { message: current, type, isViewOnce };
}

function getQuotedMessageId(message) {
    const content = unwrapMessageContent(message);
    return (
        content.extendedTextMessage?.contextInfo?.stanzaId ||
        content.imageMessage?.contextInfo?.stanzaId ||
        content.videoMessage?.contextInfo?.stanzaId ||
        content.documentMessage?.contextInfo?.stanzaId ||
        null
    );
}

function getQuotedContext(message) {
    const content = unwrapMessageContent(message);
    for (const key of Object.keys(content)) {
        const ctx = content[key]?.contextInfo;
        if (ctx?.quotedMessage) return ctx;
    }
    return null;
}

function getMessageText(msg) {
    const message = unwrapMessageContent(msg?.message);
    return (
        message.conversation ||
        message.extendedTextMessage?.text ||
        message.imageMessage?.caption ||
        message.videoMessage?.caption ||
        message.documentMessage?.caption ||
        message.buttonsResponseMessage?.selectedDisplayText ||
        message.buttonsResponseMessage?.selectedButtonId ||
        message.listResponseMessage?.singleSelectReply?.selectedRowId ||
        message.templateButtonReplyMessage?.selectedDisplayText ||
        message.templateButtonReplyMessage?.selectedId ||
        ''
    ).trim();
}

function getVoiceSource(message) {
    const content = unwrapMessageContent(message);
    if (content.audioMessage) {
        return {
            message: { audioMessage: content.audioMessage },
            mimetype: content.audioMessage.mimetype || '',
            fileName: 'voice.ogg',
            ptt: Boolean(content.audioMessage.ptt),
            seconds: Number(content.audioMessage.seconds) || 0
        };
    }
    const document = content.documentMessage;
    const fileName = document?.fileName || '';
    const mimetype = document?.mimetype || '';
    if (document && (mimetype.startsWith('audio/') || /\.(mp3|wav|ogg|oga|opus|m4a|aac|flac|wma|webm)$/i.test(fileName))) {
        return {
            message: { documentMessage: document },
            mimetype,
            fileName,
            ptt: false,
            seconds: 0
        };
    }
    return null;
}

function getFfmpegBinary() {
    if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
    try {
        const bundled = require('ffmpeg-static');
        if (bundled && fs.existsSync(bundled)) return bundled;
    } catch {}
    return 'ffmpeg';
}

function runFfmpeg(args) {
    return new Promise((resolve, reject) => {
        const child = spawn(getFfmpegBinary(), args, { windowsHide: true });
        let stderr = '';
        const timeout = setTimeout(() => {
            child.kill('SIGKILL');
            reject(new Error('Audio conversion timed out'));
        }, 120000);
        child.stderr.on('data', chunk => {
            if (stderr.length < 4000) stderr += chunk.toString();
        });
        child.once('error', error => {
            clearTimeout(timeout);
            if (error.code === 'ENOENT') reject(new Error('FFmpeg is missing. Install FFmpeg or add ffmpeg-static to dependencies.'));
            else reject(error);
        });
        child.once('close', code => {
            clearTimeout(timeout);
            if (code === 0) resolve();
            else reject(new Error(stderr.trim().split('\n').slice(-3).join(' ') || `FFmpeg exited with code ${code}`));
        });
    });
}

async function prepareVoiceNote(buffer, reuseExisting = false) {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'knull-voice-'));
    const inputPath = path.join(tempDir, 'input.audio');
    const outputPath = path.join(tempDir, 'output.ogg');
    const pcmPath = path.join(tempDir, 'output.pcm');
    try {
        await fs.promises.writeFile(inputPath, buffer);
        if (reuseExisting) {
            await fs.promises.copyFile(inputPath, outputPath);
        } else {
            await runFfmpeg([
                '-hide_banner', '-loglevel', 'error', '-y',
                '-i', inputPath, '-vn', '-ac', '1', '-ar', '48000',
                '-c:a', 'libopus', '-b:a', '64k', '-application', 'voip',
                '-f', 'ogg', outputPath
            ]);
        }
        await runFfmpeg([
            '-hide_banner', '-loglevel', 'error', '-y',
            '-i', outputPath, '-vn', '-ac', '1', '-ar', '48000',
            '-c:a', 'pcm_f32le', '-f', 'f32le', pcmPath
        ]);
        const [audio, pcm] = await Promise.all([
            fs.promises.readFile(outputPath),
            fs.promises.readFile(pcmPath)
        ]);
        if (!audio.length || pcm.length < 4) throw new Error('The converted voice note is empty');
        const sampleCount = Math.floor(pcm.length / 4);
        const samples = new Float32Array(sampleCount);
        for (let i = 0; i < sampleCount; i++) samples[i] = pcm.readFloatLE(i * 4);
        const waveform = new Uint8Array(64);
        const averages = new Array(64);
        for (let i = 0; i < 64; i++) {
            const start = Math.floor(i * sampleCount / 64);
            const end = Math.min(sampleCount, Math.max(start + 1, Math.floor((i + 1) * sampleCount / 64)));
            let sum = 0;
            for (let j = start; j < end; j++) sum += Math.abs(samples[j]);
            averages[i] = sum / Math.max(1, end - start);
        }
        const peak = Math.max(...averages) || 1;
        for (let i = 0; i < 64; i++) waveform[i] = Math.max(1, Math.min(100, Math.round(averages[i] / peak * 100)));
        return {
            audio,
            seconds: Math.max(1, Math.round(sampleCount / 48000)),
            waveform
        };
    } finally {
        await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
}

function getQuotedVoiceMessage(sock, msg, ctx) {
    if (!ctx?.stanzaId || !ctx?.quotedMessage) return null;
    const participant = ctx.participant || undefined;
    return {
        key: {
            remoteJid: msg.key.remoteJid,
            id: ctx.stanzaId,
            fromMe: participant ? isSelfJid(sock, participant) : false,
            participant: isGroupJid(msg.key.remoteJid) ? participant : undefined
        },
        message: ctx.quotedMessage
    };
}

async function resolveVoiceDestination(query, msg, sock, fallback) {
    const raw = String(query || '').trim();
    if (!raw) return fallback;
    if (/@g\.us$/i.test(raw)) return raw;
    let entries = [];
    try {
        entries = Object.values(await sock.groupFetchAllParticipating() || {});
    } catch (error) {
        logError('voice:groups', error);
    }
    if (/^\d+$/.test(raw)) {
        const index = Number(raw);
        if (index >= 1 && index <= entries.length) return entries[index - 1].id;
        const group = entries.find(item => item.id === `${raw}@g.us`);
        if (group) return group.id;
    }
    const normalized = raw.toLowerCase();
    const exact = entries.find(item => String(item.subject || '').trim().toLowerCase() === normalized);
    if (exact) return exact.id;
    const partial = entries.filter(item => String(item.subject || '').toLowerCase().includes(normalized));
    if (partial.length) return partial[0].id;
    return resolveTargetStrict(raw, msg, sock);
}

function getSenderJid(msg) {
    const chatId = msg?.key?.remoteJid || '';
    if (chatId.endsWith('@g.us')) {
        return (
            msg?.key?.participant ||
            msg?.participant ||
            msg?.key?.participantAlt ||
            msg?.key?.participantPn ||
            ''
        );
    }
    return chatId;
}

function normalizeJid(jid) {
    return String(jid || '').toLowerCase().replace(/:\d+(?=@)/, '');
}

function isOwnerMessage(msg, sock) {
    if (msg?.key?.fromMe) return true;
    const senderRaw = getSenderJid(msg);
    const sender = normalizeJid(senderRaw);
    const senderNumber = String(senderRaw || '').replace(/[^0-9]/g, '');
    const owners = [
        normalizeJid(`${PHONE_NUMBER}@s.whatsapp.net`),
        normalizeJid(sock?.user?.id),
        normalizeJid(sock?.user?.lid)
    ].filter(Boolean);
    if (sender && owners.includes(sender)) return true;
    // fallback pe numar (utile pentru jid-uri @lid din grupuri)
    return Boolean(senderNumber && senderNumber === PHONE_NUMBER.replace(/[^0-9]/g, ''));
}

// ===== IDENTITATI (LID <-> numar) =====
// WhatsApp nou foloseste @lid in grupuri, iar mentiunile din text sunt nume,
// nu numere. Fara maparea asta, targetii nu se potriveau si comenzile pareau moarte.
const idLinks = new Map();
function digitsOf(jid) {
    const m = String(jid || '').match(/^(\d+)/);
    return m ? m[1] : '';
}
function linkIds(a, b) {
    const A = digitsOf(a), B = digitsOf(b);
    if (!A || !B || A === B) return;
    if (!idLinks.has(A)) idLinks.set(A, new Set());
    if (!idLinks.has(B)) idLinks.set(B, new Set());
    idLinks.get(A).add(B);
    idLinks.get(B).add(A);
}
function idKeys(jid) {
    const d = digitsOf(jid);
    if (!d) return [];
    const out = new Set([d]);
    for (const x of (idLinks.get(d) || [])) out.add(x);
    return [...out];
}
function toPhoneJid(jid) {
    const value = normalizeJid(jid);
    if (!value || !value.endsWith('@lid')) return value;
    const sourceDigits = digitsOf(value);

    // Metadata grupului pastreaza deseori ambele forme: @lid si @s.whatsapp.net.
    for (const meta of groupMetaCache.values()) {
        for (const participant of (meta?.participants || [])) {
            const candidates = [participant?.id, participant?.jid, participant?.phoneNumber, participant?.lid]
                .filter(Boolean)
                .map(normalizeJid);
            if (!candidates.some(candidate => candidate === value || digitsOf(candidate) === sourceDigits)) continue;
            const phoneJid = candidates.find(candidate => candidate.endsWith('@s.whatsapp.net'));
            if (phoneJid) return phoneJid;
            const phoneNumber = candidates.find(candidate => /^\d+$/.test(candidate));
            if (phoneNumber) return `${phoneNumber}@s.whatsapp.net`;
        }
    }

    const linkedPhone = idKeys(value).find(number => number !== sourceDigits);
    return linkedPhone ? `${linkedPhone}@s.whatsapp.net` : value;
}
function senderKeys(msg) {
    const chatId = msg?.key?.remoteJid || '';
    const candidates = [
        msg?.key?.participant,
        msg?.key?.participantAlt,
        msg?.key?.participantPn,
        msg?.participant,
        chatId.endsWith('@g.us') ? null : chatId,
        chatId.endsWith('@g.us') ? null : msg?.key?.remoteJidAlt
    ];
    const out = new Set();
    for (const c of candidates) for (const k of idKeys(c)) out.add(k);
    return [...out];
}
function learnIdentities(msg) {
    const a = msg?.key?.participant || msg?.participant;
    const b = msg?.key?.participantAlt || msg?.key?.participantPn;
    if (a && b) linkIds(a, b);
    const chat = msg?.key?.remoteJid;
    const alt = msg?.key?.remoteJidAlt;
    if (chat && alt && !isGroupJid(chat)) linkIds(chat, alt);
}
function allSenderKeys(msg) {
    const keys = new Set(senderKeys(msg));
    for (const candidate of [msg?.key?.participant, msg?.participant, msg?.key?.remoteJid]) {
        for (const k of idKeys(toPhoneJid(candidate))) keys.add(k);
    }
    return [...keys].filter(Boolean);
}
function targetMatches(target, msg) {
    const keys = allSenderKeys(msg);
    for (const k of idKeys(target)) if (keys.includes(k)) return true;
    return keys.includes(digitsOf(toPhoneJid(target)));
}
function findStoreKey(store, msg) {
    for (const k of Object.keys(store)) if (targetMatches(k, msg)) return k;
    return null;
}
function jidsMatch(a, b) {
    if (!a || !b) return false;
    if (normalizeJid(a) === normalizeJid(b)) return true;
    const ka = idKeys(a), kb = idKeys(b);
    if (ka.some(k => kb.includes(k))) return true;
    const pa = digitsOf(toPhoneJid(a)), pb = digitsOf(toPhoneJid(b));
    if (pa && pb && pa === pb) return true;
    const da = digitsOf(a), db = digitsOf(b);
    return !!da && !!db && da === db && !isGroupJid(a) && !isGroupJid(b);
}
function findListIndexByJid(list, jid) {
    return (list || []).findIndex(t => jidsMatch(t, jid));
}
function findStoreKeyByJid(store, jid) {
    return Object.keys(store || {}).find(k => jidsMatch(k, jid)) || null;
}
function findListEntry(list, msg) {
    return (list || []).find(j => targetMatches(j, msg)) || null;
}
// leaga identitatile @lid <-> numar din metadata grupului (fix mock/react/reply in grupuri)
function learnFromGroupMeta(meta) {
    for (const participant of (meta?.participants || [])) {
        const ids = [participant?.id, participant?.jid, participant?.lid, participant?.phoneNumber].filter(Boolean);
        for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) linkIds(ids[i], ids[j]);
    }
}
function getMentionedJids(msg) {
    const content = unwrapMessageContent(msg?.message);
    const out = [];
    for (const key of Object.keys(content)) {
        const arr = content[key]?.contextInfo?.mentionedJid;
        if (Array.isArray(arr)) out.push(...arr);
    }
    return out;
}

function isGroupJid(jid) {
    return typeof jid === 'string' && jid.endsWith('@g.us');
}

function loadNotepad(file) {
    try {
        const data = fs.readFileSync(file, 'utf8');
        return data.split(/\n\s*\n/).map(p => p.trim()).filter(p => p.length > 0);
    } catch { return []; }
}

function loadLines(file) {
    try {
        const data = fs.readFileSync(file, 'utf8');
        return data.split(/\n/).map(l => l.trim()).filter(l => l.length > 0);
    } catch { return []; }
}

function logError(scope, error) {
    if (!DEBUG_ERRORS) return;
    const detail = error?.stack || error?.message || String(error);
    console.error(`[${scope}] ${detail}`);
}

// ===================== STATE =====================
const DEFAULT_GROUP_NAME = 'ragalia malefica';
const existingGroupNames = loadLines(GROUP_NOTES_FILE);
if (!existingGroupNames.some(name => name.toLowerCase() === DEFAULT_GROUP_NAME)) {
    try {
        fs.appendFileSync(
            GROUP_NOTES_FILE,
            `${existingGroupNames.length ? '\n' : ''}${DEFAULT_GROUP_NAME}\n`,
            'utf8'
        );
    } catch (error) {
        logError('group-notepad', error);
    }
}
let spamPhrases = loadNotepad(SPAM_NOTES_FILE);
let replyWords = loadNotepad(REPLY_NOTES_FILE);
let beefPhrases = loadNotepad(BEEF_NOTES_FILE);
let groupNames = loadLines(GROUP_NOTES_FILE);

const spamState = { running: false, type: null, target: null, chatId: null, phraseIndex: 0, interval: null, delay: 3 };
const replyState = { running: false, targets: [], lastReplyTime: {}, replyDelays: {}, lineIndex: 0, cycle: 1 };
const aiState = { running: false, targets: [], lastReplyTime: {}, history: {}, cycle: 1 };
const customReplyState = {};
const mockTargets = {};
const mockLastTime = {};
const copyTargets = {};
const copyLastTime = {};
const autoreactActive = {};
const reverseTargets = {};
const reverseLastTime = {};
const reverseChats = {};
// mesajele proprii per chat (pentru =p [nr])
const ownMessages = {};
// grup tinta setat din privat: comenzile se aplica acolo (=setgroup)
let commandGroupOverride = null;
function rememberOwnMessage(chatId, key) {
    if (!chatId || !key?.id) return;
    if (!ownMessages[chatId]) ownMessages[chatId] = [];
    const list = ownMessages[chatId];
    if (list.some(k => k.id === key.id)) return;
    list.push(key);
    if (list.length > 200) list.shift();
}
const typingFakeIntervals = new Map();
let reverseMode = false;
let mentionTarget = null;
let afkMode = false, afkReason = '';
let afkCheckMode = false, afkCheckInterval = null, afkCheckIndex = 0;
const afkCheckPhrases = ['sup, im here pussy', 'deplasa ma iei', 'atatea suge mt?', '1,2,3 deplasa ma iei', 'ai venit sa-mi sugi?', 'stai ca vin eu la tine'];
const beeferState = { running: false, target: null, chatId: null, phrases: [], index: 0, interval: null, delay: 3 };
const repeatState = { running: false, target: null, chatId: null, text: '', interval: null };
let groupNameInterval = null, groupNameIndex = 0, groupNameTargetJid = null;

// Delay-uri mari pentru a evita ban-ul de la WhatsApp
// MINIM RECOMANDAT: spam 15s, reply 10s, beef 10s
let globalDelay = 15;   // delay repeat (secunde)
let replyDelay = 10;    // delay reply automat
let spamDelay = 25;     // delay spam - NU scade sub 10s risc ban
let channelDelay = 10;

// Delay minim absolut - sub aceste valori WhatsApp poate bana numarul
// v28: minime sigure (sub ele WhatsApp raspunde rate-overlimit si pica conexiunea dupa cateva ore/zile)
const envNum = (name, def) => { const v = Number(process.env[name]); return Number.isFinite(v) && v >= 0 ? v : def; };
const MIN_SPAM_DELAY = envNum('MIN_SPAM_DELAY', 3);
const MIN_REPLY_DELAY = envNum('MIN_REPLY_DELAY', 1);
const MIN_BEEF_DELAY = envNum('MIN_BEEF_DELAY', 3);
const MIN_REPEAT_DELAY = envNum('MIN_REPEAT_DELAY', 3);
const MIN_LOOP_MS = 2000;                                         // nicio bucla nu trimite mai des de 2s
const REPLY_COOLDOWN_MS = envNum('REPLY_COOLDOWN_MS', 2500);      // reply automat catre acelasi target
const AI_COOLDOWN_MS = envNum('AI_COOLDOWN_MS', 6000);            // reai catre acelasi target
const ECHO_COOLDOWN_MS = envNum('ECHO_COOLDOWN_MS', 1500);        // mock / copymsg / reverse / customreply
const AFK_COOLDOWN_MS = envNum('AFK_COOLDOWN_MS', 60000);         // raspuns AFK in acelasi chat
const AFKCHECK_INTERVAL_MS = 5000;
const GROUPNAME_INTERVAL_MS = envNum('GROUPNAME_INTERVAL_MS', 10000); // schimbarea numelui de grup e foarte limitata de WA
const GC_CREATE_GAP_MS = 5000;
const CMD_COOLDOWN_MS = envNum('CMD_COOLDOWN_MS', 1500);          // aceeasi comanda de doua ori
const HEAVY_CMD_COOLDOWN_MS = envNum('HEAVY_CMD_COOLDOWN_MS', 5000);
const HEAVY_CMDS = new Set(['pic', 'tts', 'voice', 'avatar', 'av', 'weather', 'loc', 'location', 'loclive', 'gc', 'groups', 'setgroup', 'whois', 'check', 'snipe', 'vv']);
const commandLastRun = new Map();
function commandOnCooldown(cmd) {
    const now = Date.now();
    const wait = HEAVY_CMDS.has(cmd) ? HEAVY_CMD_COOLDOWN_MS : CMD_COOLDOWN_MS;
    const last = commandLastRun.get(cmd) || 0;
    if (now - last < wait) return true;
    commandLastRun.set(cmd, now);
    return false;
}
const afkLastReply = new Map();

let viewOnceCache = {};
const lastMediaByChat = {};
// cache simplu pentru metadata grupurilor (fix comenzi in grupuri)
const groupMetaCache = new Map();
// Sesiuni scurte pentru importul notepad-urilor prin fisier .txt trimis in privat.
const notepadUploadSessions = new Map();
const NOTEPAD_UPLOAD_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_NOTEPAD_FILE_BYTES = 2 * 1024 * 1024;
const NOTEPAD_TARGETS = {
    group: { file: GROUP_NOTES_FILE, mode: 'lines' },
    spam: { file: SPAM_NOTES_FILE, mode: 'blocks' },
    reply: { file: REPLY_NOTES_FILE, mode: 'blocks' },
    beef: { file: BEEF_NOTES_FILE, mode: 'blocks' },
};

function getDocumentInfo(msg) {
    const content = unwrapMessageContent(msg?.message);
    const document = content.documentMessage;
    if (!document) return null;
    return {
        document,
        fileName: String(document.fileName || '').trim(),
        mimetype: String(document.mimetype || '').toLowerCase(),
        fileLength: Number(document.fileLength || 0),
    };
}

function refreshNotepads() {
    spamPhrases = loadNotepad(SPAM_NOTES_FILE);
    replyWords = loadNotepad(REPLY_NOTES_FILE);
    beefPhrases = loadNotepad(BEEF_NOTES_FILE);
    groupNames = loadLines(GROUP_NOTES_FILE);
}

function normalizeNotepadText(text, mode) {
    const normalized = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
    if (!normalized) return '';
    if (mode === 'lines') {
        return normalized.split(/\n/).map(line => line.trim()).filter(Boolean).join('\n') + '\n';
    }
    return normalized.split(/\n\s*\n/).map(block => block.trim()).filter(Boolean).join('\n\n') + '\n';
}
// invatam maparea lid <-> numar din participantii grupului
const _gmSet = groupMetaCache.set.bind(groupMetaCache);
groupMetaCache.set = (jid, meta) => {
    try {
        for (const p of (meta?.participants || [])) {
            const ids = [p?.id, p?.jid, p?.phoneNumber, p?.lid].filter(Boolean);
            for (let i = 0; i < ids.length; i++) {
                for (let j = i + 1; j < ids.length; j++) linkIds(ids[i], ids[j]);
            }
        }
    } catch {}
    return _gmSet(jid, meta);
};
// store de mesaje (id -> content) necesar pentru retry-ul de decriptare.
// Fara el, telefonul ramane blocat pe "Waiting for this message".
const msgStore = new Map();
function rememberMessage(key, message) {
    if (!key?.id || !message) return;
    msgStore.set(key.id, message);
    if (msgStore.size > 800) msgStore.delete(msgStore.keys().next().value);
}

// ===================== [v9] SNIPE + LOGGING (grouplog / dmslog) =====================
const SNIPE_MAX_PER_CHAT = 8;
const SNIPE_MEDIA_MAX_BYTES = 12 * 1024 * 1024;
const snipeCache = new Map();      // chatId -> [entry, ...] (cele mai noi primele)
const trackedMessages = new Map(); // msgId -> entry (mesaje recente, pentru snipe)
const TRACK_MAX = 1500;
const logState = { group: false, dms: false, chat: null, media: true };

// [v11] loguri in terminal/fisier; nu mai sunt trimise in chat
const LOGS_DIR = path.join(__dirname, 'logs');
const TEXT_LOG_FILE = path.join(LOGS_DIR, 'all.log');
if (!fs.existsSync(LOGS_DIR)) fs.mkdirSync(LOGS_DIR, { recursive: true });

function appendTextLog(line) {
    try {
        const stamp = new Date().toLocaleString('ro-RO', { timeZone: 'Europe/Bucharest' });
        try {
            const st = fs.statSync(TEXT_LOG_FILE);
            if (st.size > 20 * 1024 * 1024) fs.renameSync(TEXT_LOG_FILE, TEXT_LOG_FILE + '.1');
        } catch {}
        fs.appendFileSync(TEXT_LOG_FILE, `[${stamp}] ${line}\n`, 'utf8');
    } catch (err) { logError('log-file', err); }
}

function sanitizeFileName(str) {
    return String(str || '').replace(/[^a-z0-9\u00C0-\u017F_.-]/gi, '_').slice(0, 80);
}

function saveLogMedia({ isGroup, where, mi, buf }) {
    try {
        const date = new Date().toISOString().slice(0, 10);
        const dir = path.join(LOGS_DIR, date, isGroup ? sanitizeFileName(where).slice(0, 40) : 'DM');
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        let ext = 'bin';
        if (mi.mimetype) {
            const mime = String(mi.mimetype).toLowerCase();
            if (mime.includes('jpeg') || mime.includes('jpg')) ext = 'jpg';
            else if (mime.includes('png')) ext = 'png';
            else if (mime.includes('webp')) ext = 'webp';
            else if (mime.includes('mp4')) ext = 'mp4';
            else if (mime.includes('gif')) ext = 'gif';
            else if (mime.includes('opus') || mime.includes('ogg')) ext = 'ogg';
            else if (mime.includes('pdf')) ext = 'pdf';
            else ext = mime.split('/')[1]?.replace(/[^a-z0-9]/gi, '') || 'bin';
        }
        const fileName = mi.fileName || `${mi.field}_${Date.now()}.${ext}`;
        const filePath = path.join(dir, sanitizeFileName(fileName));
        fs.writeFileSync(filePath, buf);
        return filePath;
    } catch (err) { logError('log-media', err); return null; }
}


function describeMessage(msg) {
    const m = unwrapMessageContent(msg?.message) || {};
    const text = getMessageText(msg);
    if (m.audioMessage) return { kind: m.audioMessage.ptt ? 'Vocal' : 'Audio', text };
    if (m.imageMessage) return { kind: 'Image', text };
    if (m.videoMessage) return { kind: m.videoMessage.gifPlayback ? 'GIF' : 'Video', text };
    if (m.stickerMessage) return { kind: 'Sticker', text };
    if (m.documentMessage) return { kind: 'Document', text };
    if (m.contactMessage || m.contactsArrayMessage) return { kind: 'Contact', text };
    if (m.locationMessage || m.liveLocationMessage) return { kind: 'Locatie', text };
    return { kind: 'Text', text };
}

function mediaInfoOf(msg) {
    const m = unwrapMessageContent(msg?.message) || {};
    if (m.imageMessage) return { field: 'image', mimetype: m.imageMessage.mimetype || 'image/jpeg' };
    if (m.videoMessage) return { field: 'video', mimetype: m.videoMessage.mimetype || 'video/mp4' };
    if (m.audioMessage) return { field: 'audio', mimetype: m.audioMessage.mimetype || 'audio/ogg; codecs=opus', ptt: !!m.audioMessage.ptt };
    if (m.stickerMessage) return { field: 'sticker', mimetype: 'image/webp' };
    if (m.documentMessage) return { field: 'document', mimetype: m.documentMessage.mimetype || 'application/octet-stream', fileName: m.documentMessage.fileName || 'fisier' };
    return null;
}

function formatHour(tsSeconds) {
    const ms = tsSeconds ? tsSeconds * 1000 : Date.now();
    try {
        return new Date(ms).toLocaleTimeString('ro-RO', { hour12: false, timeZone: 'Europe/Bucharest' });
    } catch { return new Date(ms).toISOString().slice(11, 19); }
}

function displayNameOf(msg) {
    const jid = getSenderJid(msg);
    const num = digitsOf(jid) || String(jid || '').split('@')[0];
    const name = String(msg?.pushName || '').trim();
    if (name && num) return `${name} / ${num}`;
    return name || num || 'necunoscut';
}

// descarcam media in buffer (o data), ca sa o putem retrimite si dupa stergere
async function bufferMediaOf(sock, msg) {
    try {
        const info = mediaInfoOf(msg);
        if (!info) return null;
        const declared = Number(unwrapMessageContent(msg?.message)?.[info.field + 'Message']?.fileLength || 0);
        if (declared && declared > SNIPE_MEDIA_MAX_BYTES) return null;
        const buf = await withTimeout(downloadMediaMessage(msg, 'buffer', {}, { reuploadRequest: sock.updateMediaMessage.bind(sock) }), 45000, 'download media');
        if (!buf?.length || buf.length > SNIPE_MEDIA_MAX_BYTES) return null;
        return buf;
    } catch { return null; }
}

function trackForSnipe(sock, msg) {
    const id = msg?.key?.id;
    const chatId = msg?.key?.remoteJid;
    if (!id || !chatId) return;
    const info = describeMessage(msg);
    const entry = {
        id,
        chatId,
        fromMe: !!msg.key.fromMe,
        name: displayNameOf(msg),
        jid: getSenderJid(msg),
        kind: info.kind,
        text: info.text,
        ts: getMessageTimestamp(msg) || Math.floor(Date.now() / 1000),
        msg,
        media: null,
        mediaInfo: mediaInfoOf(msg),
    };
    trackedMessages.set(id, entry);
    while (trackedMessages.size > TRACK_MAX) {
        const oldKey = trackedMessages.keys().next().value;
        releaseMedia(trackedMessages.get(oldKey));
        trackedMessages.delete(oldKey);
    }
    // media se descarca imediat, altfel dupa stergere nu mai poate fi luata.
    // v28: maxim 3 descarcari simultan si un buget total de memorie (inainte se tineau
    // pana la 1500 de fisiere in RAM -> procesul murea dupa cateva zile).
    if (entry.mediaInfo && !entry.fromMe && snipeDownloadsActive < 3) {
        snipeDownloadsActive++;
        bufferMediaOf(sock, msg)
            .then(buf => { if (buf && trackedMessages.get(id) === entry) holdMedia(entry, buf); })
            .catch(() => {})
            .finally(() => { snipeDownloadsActive--; });
    }
}

// ---- v28: buget de memorie pentru media din snipe ----
const SNIPE_MEDIA_BUDGET = 120 * 1024 * 1024;
let snipeMediaBytes = 0;
let snipeDownloadsActive = 0;
const mediaHolders = [];
function releaseMedia(entry) {
    if (!entry || !entry.media || !entry._counted) return;
    snipeMediaBytes -= entry.media.length;
    entry.media = null;
    entry._counted = false;
}
function holdMedia(entry, buf) {
    entry.media = buf;
    entry._counted = true;
    snipeMediaBytes += buf.length;
    mediaHolders.push(entry);
    while ((snipeMediaBytes > SNIPE_MEDIA_BUDGET || mediaHolders.length > 400) && mediaHolders.length) {
        releaseMedia(mediaHolders.shift());
    }
    if (mediaHolders.length > 800) {
        const alive = mediaHolders.filter(e => e.media);
        mediaHolders.length = 0;
        mediaHolders.push(...alive);
    }
}

function pushSnipe(entry) {
    if (!entry) return;
    if (entry.fromMe) return; // [v10] mesajele sterse de mine nu intra in snipe
    const list = snipeCache.get(entry.chatId) || [];
    list.unshift({ ...entry, _counted: false, deletedAt: Date.now() });
    snipeCache.delete(entry.chatId);
    snipeCache.set(entry.chatId, list.slice(0, SNIPE_MAX_PER_CHAT));
    // v28: tinem snipe doar pentru ultimele 60 de chaturi
    while (snipeCache.size > 60) snipeCache.delete(snipeCache.keys().next().value);
    let total = 0;
    const lists = [...snipeCache.values()].reverse(); // cele mai noi chaturi primele
    for (const l of lists) for (const e of l) {
        if (!e.media) continue;
        total += e.media.length;
        if (total > 80 * 1024 * 1024) e.media = null;
    }
}

function handleRevoke(chatId, msgId) {
    if (!msgId) return;
    const entry = trackedMessages.get(msgId);
    if (!entry) return;
    trackedMessages.delete(msgId);
    const copy = { ...entry, chatId: chatId || entry.chatId };
    if (entry._counted) { snipeMediaBytes -= (entry.media?.length || 0); entry._counted = false; entry.media = null; }
    pushSnipe(copy);
}

function buildSnipeText(entry) {
    const line = entry.text ? entry.text : `(fara text)`;
    const body = entry.kind === 'Text' ? line : `${entry.kind}${entry.text ? ' - ' + entry.text : ''}`;
    return '```@' + entry.name + '\n\nOra: ' + formatHour(entry.ts) + '\n\n' + body + '```';
}

// ===================== RECONNECT STATE =====================
let reconnectAttempts = 0;
const MAX_RECONNECT_ATTEMPTS = 10;
const BASE_RECONNECT_DELAY_MS = 1500; // v22: reconectare rapida
let isReconnecting = false;
let streamErrorCount = 0;
let currentSock = null;          // singura conexiune valida
let startPending = false;        // evita porniri duble (cauza principala de deconectari)
let loggedOutCount = 0;          // v21: 401 fals -> nu stergem sesiunea din prima
let lastOpenAt = 0;              // v21: cand am fost conectati ultima data
let watchdogTimer = null;        // v21: repornire fortata daca stam prea mult deconectati
let watchdogBusy = false;        // v27: nu suprapunem verificarile/ping-urile
let restartTimer = null;
let botStartPromise = null;      // v27: single-flight, impiedica socket-uri duplicate
let connected = false;
let startPendingSince = 0;       // v28: detectam o pornire blocata (ex. fetch fara raspuns)
let lastStartAt = 0;             // v28: cand am pornit ultima incercare de conectare
let startGeneration = 0;         // v28: o pornire veche/blocata nu mai poate suprascrie una noua
const SOFT_RESTART_HOURS = Number(process.env.SOFT_RESTART_HOURS ?? 0);
let recoveryPaused = false;
let deferredRestart = null;
let stableConnectionTimer = null;
function recoveryDelay(attempt) {
    return Math.min(2000 * Math.pow(2, Math.min(Math.max(attempt - 1, 0), 7)), 120000);
}
function pauseRecovery(reason) {
    recoveryPaused = true;
    deferredRestart = null;
    startPending = false;
    if (restartTimer) clearTimeout(restartTimer);
    restartTimer = null;
    if (stableConnectionTimer) clearTimeout(stableConnectionTimer);
    stableConnectionTimer = null;
    console.error(reason);
}
// v22: ultima activitate reala primita de la WhatsApp (orice eveniment).
let lastEventAt = Date.now();
function markAlive() { lastEventAt = Date.now(); }
function socketIsOpen(sock) {
    try {
        if (!sock) return false;
        if (typeof sock.ws?.isOpen === 'boolean') return sock.ws.isOpen;
        const rs = sock.ws?.socket?.readyState ?? sock.ws?.readyState;
        return rs === undefined ? true : rs === 1;
    } catch { return true; }
}
const AUTH_DIR = path.join(__dirname, 'auth_info');

// Reporneste botul o singura data, indiferent de cate evenimente 'close' vin.
// startPending ramane activ pe tot timpul initializarii, nu doar pana la setTimeout.
function scheduleRestart(delayMs, tag = '') {
    if (recoveryPaused) return;
    if (botStartPromise) { deferredRestart = { delayMs, tag }; return; }
    if (startPending) {
        console.log('>> Restart/conectare deja in curs' + (tag ? ' (' + tag + ')' : ''));
        return;
    }
    startPending = true;
    startPendingSince = Date.now();
    if (restartTimer) clearTimeout(restartTimer);
    restartTimer = setTimeout(async () => {
        restartTimer = null;
        try {
            await startBot();
            // startBot owns pending state, including a deferred close.
        } catch (e) {
            startPending = false;
            console.error('[restart]', e?.stack || e?.message || e);
            scheduleRestart(10000, 'retry');
        }
    }, Math.max(0, Number(delayMs) || 0));
}

// Watchdog serial, silentios: nu mai scrie "Niciun eveniment de 150s" in continuu.
// Logheaza doar cand chiar trebuie sa reporneasca ceva.
function startWatchdog() {
    if (watchdogTimer) clearInterval(watchdogTimer);
    watchdogTimer = setInterval(async () => {
        if (recoveryPaused) return;
        // pornire blocata (> 2 min) -> deblocam si incercam din nou
        if ((startPending || botStartPromise) && startPendingSince && Date.now() - startPendingSince > 120000) {
            console.log('[watchdog] Pornirea conexiunii s-a blocat -> o reiau.');
            startGeneration++;
            try { currentSock?.end(new Error("Startup timeout")); } catch {}
            botStartPromise = null;
            startPending = false;
            if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
            scheduleRestart(1000, 'stuck-start');
            return;
        }
        if (watchdogBusy || startPending || botStartPromise) return;
        watchdogBusy = true;
        try {
            if (!connected) {
                // asteptam sa se termine incercarea curenta (connectTimeout 60s) inainte de alta
                const since = Date.now() - Math.max(lastOpenAt || PROCESS_STARTED_AT, lastStartAt || 0);
                if (since > 75000) {
                    console.log('[watchdog] Deconectat de ' + Math.round((Date.now() - (lastOpenAt || PROCESS_STARTED_AT)) / 1000) + 's -> repornesc conexiunea.');
                    scheduleRestart(1000, 'watchdog');
                }
                return;
            }
            if (!socketIsOpen(currentSock)) {
                console.log('[watchdog] Socket inchis -> repornesc.');
                connected = false;
                scheduleRestart(1000, 'dead-socket');
                return;
            }
            // reconectare preventiva (WhatsApp uneori nu mai livreaza mesaje pe sesiuni foarte lungi)
            if (SOFT_RESTART_HOURS > 0 && lastOpenAt && Date.now() - lastOpenAt > SOFT_RESTART_HOURS * 3600000) {
                console.log(`[watchdog] Reconectare preventiva dupa ${SOFT_RESTART_HOURS}h (sesiunea ramane).`);
                connected = false;
                scheduleRestart(1000, 'soft-restart');
                return;
            }
            // Baileys owns keep-alive. No extra protocol queries on idle chats.

        } catch (e) {
            console.error('[watchdog]', e?.message || e);
        } finally {
            watchdogBusy = false;
        }
    }, 15000);
    if (watchdogTimer.unref) watchdogTimer.unref();
}

// v28: curatenie periodica - hartile mici care altfel cresc la nesfarsit
function pruneMap(obj, max) {
    const keys = Object.keys(obj);
    if (keys.length <= max) return;
    for (const k of keys.slice(0, keys.length - max)) delete obj[k];
}
setInterval(() => {
    try {
        pruneMap(lastMediaByChat, 300);
        for (const [id, media] of Object.entries(viewOnceCache)) if (Date.now() - media.timestamp > 3600000) delete viewOnceCache[id];
        for (const [chat, id] of Object.entries(lastMediaByChat)) if (!viewOnceCache[id]) delete lastMediaByChat[chat];
        pruneMap(ownMessages, 300);
        pruneMap(mockLastTime, 300);
        pruneMap(copyLastTime, 300);
        pruneMap(reverseLastTime, 300);
        pruneMap(replyState.lastReplyTime, 300);
        pruneMap(aiState.lastReplyTime, 300);
        for (const k of Object.keys(aiState.history)) if (aiState.history[k].length > 20) aiState.history[k] = aiState.history[k].slice(-20);
        if (afkLastReply.size > 300) afkLastReply.clear();
        if (commandLastRun.size > 300) commandLastRun.clear();
        for (const [k, v] of notepadUploadSessions) if (Date.now() - v.createdAt > NOTEPAD_UPLOAD_TIMEOUT_MS) notepadUploadSessions.delete(k);
        if (idLinks.size > 20000) idLinks.clear();
        if (groupMetaCache.size > 500) groupMetaCache.clear();
        // memorie mare -> eliberam media din snipe (restul ramane functional)
        const heap = process.memoryUsage().heapUsed;
        if (heap > 700 * 1024 * 1024) {
            for (const e of mediaHolders) releaseMedia(e);
            mediaHolders.length = 0;
            for (const l of snipeCache.values()) for (const e of l) e.media = null;
            for (const k of Object.keys(viewOnceCache)) if (!viewOnceCache[k]?.isViewOnce) delete viewOnceCache[k];
            console.log('[mem] Memorie mare (' + Math.round(heap / 1048576) + 'MB) -> am eliberat cache-ul media.');
        }
    } catch {}
}, 60000).unref?.();

function clearAllIntervals() {
    // v28: invalidam si bucla aflata in mijlocul unei trimiteri, ca sa fie repornita pe conexiunea noua
    spamState._loopToken = null; repeatState._loopToken = null; beeferState._loopToken = null;
    if (spamState.interval) { clearTimeout(spamState.interval); spamState.interval = null; }
    if (repeatState.interval) { clearTimeout(repeatState.interval); repeatState.interval = null; }
    if (beeferState.interval) { clearTimeout(beeferState.interval); beeferState.interval = null; }
    if (groupNameInterval) { clearInterval(groupNameInterval); groupNameInterval = null; }
    if (afkCheckInterval) { clearInterval(afkCheckInterval); afkCheckInterval = null; }
    for (const [, iv] of typingFakeIntervals) clearInterval(iv);
    typingFakeIntervals.clear();
}

function startSafeLoop(label, state, delayMs, task) {
 if(state.interval) clearTimeout(state.interval);
 const ms=Math.max(MIN_LOOP_MS,Number(delayMs)||0);
 const token={}; state._loopToken=token;
 const tick=async()=>{
  if(!state.running||state._loopToken!==token){state.interval=null;return;}
  const t0=Date.now();
  try{await task();}catch(e){logError(label,e);}
  if(!state.running||state._loopToken!==token){state.interval=null;return;}
  state.interval=setTimeout(tick,Math.max(250,ms-(Date.now()-t0)));
 };
 state.interval=setTimeout(tick,ms);
}
function startSpamLoop(sock){startSafeLoop('spam-loop',spamState,spamDelay*1000,async()=>{if(!spamPhrases.length||!spamState.target)return;if(spamState.phraseIndex>=spamPhrases.length)spamState.phraseIndex=0;const p=spamPhrases[spamState.phraseIndex++];if(p?.trim())await sock.sendMessage(spamState.target,{text:p}).catch(e=>logError('spam-send',e));});}
function isSelfJid(sock,jid){const own=new Set([...idKeys(PHONE_NUMBER+'@s.whatsapp.net'),...idKeys(sock?.user?.id||''),...idKeys(sock?.user?.lid||'')]);return idKeys(jid).some(k=>own.has(k));}
function startRepeatLoop(sock){startSafeLoop('repeat-loop',repeatState,globalDelay*1000,async()=>{if(!repeatState.text?.trim())return;const c=repeatState.chatId;
 if(repeatState.all){let meta=groupMetaCache.get(c);if(!meta){try{meta=await sock.groupMetadata(c);groupMetaCache.set(c,meta);}catch{}}
  const ids=(meta?.participants||[]).map(p=>p.id||p.jid||p.lid).filter(j=>j&&!isSelfJid(sock,j)&&!(meta.participants.find(p=>(p.id||p.jid||p.lid)===j)&&isSelfJid(sock,(meta.participants.find(p=>(p.id||p.jid||p.lid)===j)||{}).phoneNumber||'')));
  if(!ids.length)return;await sock.sendMessage(c,{text:`${ids.map(j=>'@'+j.split('@')[0]).join(' ')} ${repeatState.text}`,mentions:ids}).catch(e=>logError('repeat-send',e));return;}
 if(!repeatState.target)return;if(isGroupJid(c))await sock.sendMessage(c,{text:`@${repeatState.target.split('@')[0]} ${repeatState.text}`,mentions:[repeatState.target]}).catch(e=>logError('repeat-send',e));else await sock.sendMessage(repeatState.target,{text:repeatState.text}).catch(e=>logError('repeat-send',e));});}
function startBeeferLoop(sock){startSafeLoop('beefer-loop',beeferState,beeferState.delay*1000,async()=>{if(!beefPhrases.length||!beeferState.target)return;if(beeferState.index>=beefPhrases.length)beeferState.index=0;const p=beefPhrases[beeferState.index++];if(!p?.trim())return;const c=beeferState.chatId;if(isGroupJid(c))await sock.sendMessage(c,{text:`@${beeferState.target.split('@')[0]} ${p}`,mentions:[beeferState.target]}).catch(e=>logError('beefer-send',e));else await sock.sendMessage(beeferState.target,{text:p}).catch(e=>logError('beefer-send',e));});}
function startGroupNameLoop(sock){
 if(groupNameInterval)clearTimeout(groupNameInterval);
 const tick=async()=>{
  if(!groupNameTargetJid){groupNameInterval=null;return;}
  const a=loadLines(GROUP_NOTES_FILE);
  if(a.length){if(groupNameIndex>=a.length)groupNameIndex=0;
   try{await withTimeout(sock.groupUpdateSubject(groupNameTargetJid,a[groupNameIndex++]),30000,'groupname');}catch(e){logError('groupname',e);}}
  if(!groupNameTargetJid||sock!==currentSock){groupNameInterval=null;return;}
  groupNameInterval=setTimeout(tick,GROUPNAME_INTERVAL_MS);
 };
 groupNameInterval=setTimeout(tick,1000);
}
function resumeAutomationLoops(sock){if(spamState.running&&spamState.target&&!spamState.interval)startSpamLoop(sock);if(repeatState.running&&repeatState.target&&repeatState.text&&!repeatState.interval)startRepeatLoop(sock);if(beeferState.running&&beeferState.target&&!beeferState.interval)startBeeferLoop(sock);if(groupNameTargetJid&&!groupNameInterval)startGroupNameLoop(sock);}

// ===================== HELP =====================
// Structura din main.py, adaptata numai la comenzi disponibile pe WhatsApp.
const HELP_CATS = {
 presence: ['status <online|idle|dnd|invisible>', 'afk [motiv]', 'afkcheck', 'typingfake [chatID]', 'stoptypingfake <chatID|all>'],
 utility: ['avatar [@user|numar|nume]', 'av [@user|numar|nume]', 'info [@user|numar|nume]', 'whois <@user|numar|nume>', 'check <@user|numar|nume>', 'dms [nume]', 'ping', 'uptime', 'calc <expresie>', 'weather <oras>', 'pic <text>', 'tts <text>', 'loc', 'location', 'loclive', '.vv (reply la imagine/video/vocal)', 'p <1-100>'],
 vc: ['voice [nume grup|id|utilizator] (atasament sau reply la audio)', 'blockcall [@user|numar|nume] (implicit persoana din privat)', 'unblockcall <@user|numar|nume|all>', 'listblockcall'],
 fun: ['choose <a> | <b>', 'dice [1-100]', 'coinflip', '8ball <intrebare>', 'mock <@user|numar>', 'stopmock [@user|numar]', 'reverse [@user|numar]', 'stopreverse [@user|numar]'],
 config: ['help [categorie]', 'list [categorie]', 'cmds [categorie]', 'commands [categorie]', 'snipe [nr]', 'listtargets', 'clearall'],
 magarii: ['spam <@user|numar>', 'startspam <@user|numar>', 'start spiced <@user|numar>', 'stopspam', 'stop spiced', 'startrepeat <@user|numar> <text>', 'stoprepeat', 'autobeefer <@user|numar>', 'stopautobeefer', 'delay <secunde>', 'delayatbf <secunde>', 'delayspiced <secunde>', 'addnotepadspam [text]', 'addnotepadbeef [text]', 'copymsg <@user|numar>', 'stopcopy [@user|numar]'],
 reply: ['reply <@user|numar|nume>', 'stopreply [@user|numar]', 'replydelay [@user|numar] <secunde>', 'customreply <@user|numar> <text>', 'customspam <@user|numar> <text>', 'stopcustomreply <@user|numar>', 'stopcustomspam <@user|numar>', 'listcustomreply', 'listcustomspam', 'reai <@user|numar>', 'stopreai [@user|numar]', 'mention <@user|numar>', 'stopmention', 'addnotepadreply [text]'],
 gc: ['groups', 'setgroup <nume|id>', 'unsetgroup', 'gc <id1> <id2> <nume> [nr]', 'groupname [JID]', 'stopgroupname', 'addnotepadgroup [text]', 'listnotepadgroup', 'clearnotepadgroup'],
 react: ['autoreact <@user|numar> <emoji>', 'stopautoreact <@user|numar>'],
 logs: ['grouplog', 'grouplogs', 'stopgrouplog', 'dmslog', 'dmlog', 'dmslogs', 'stopdmslog', 'stopdmlog', 'logs', 'logstatus', 'logmedia', 'stoplogs', 'clearlogs']
};
const HELP_ALIASES = { activity: 'presence', voice: 'vc', spam: 'magarii', other: 'utility', count: 'config' };
const HELP_DELAY_MS = 0;
const COMMAND_OWNER = Object.fromEntries(Object.values(HELP_CATS).flat().filter(line => !line.startsWith('.')).map(line => [line.split(/\s/)[0], '~']));
const DATA_COMMANDS = new Set(['help', 'list', 'cmds', 'commands', 'avatar', 'av', 'info', 'whois', 'check', 'dms', 'ping', 'uptime', 'calc', 'weather', 'pic', 'tts', 'loc', 'location', 'loclive', 'snipe', 'listtargets', 'groups', 'listnotepadgroup', 'listcustomreply', 'listcustomspam', 'logs', 'logstatus', 'listblockcall', 'choose', 'dice', 'coinflip', '8ball']);
function parseOwnCommand(text, fromMe) {
    if (!fromMe) return null;
    const value = String(text || '').trim();
    if (/^(?:\.vv|~vv)$/i.test(value)) return { cmd: 'vv', args: [], prefix: value[0] };
    if (!value.startsWith('~')) return null;
    const [cmd = '', ...args] = value.slice(1).trim().split(/\s+/);
    const key = cmd.toLowerCase();
    // Trimitem si comenzile necunoscute la handler, pentru un raspuns util.
    return key ? { cmd: key, args, prefix: '~' } : null;
}
function getHelp(category) {
    const raw = String(category || '').trim().toLowerCase();
    const key = HELP_ALIASES[raw] || raw;
    const lines = ['s w a g', '', 'prefix: ~', ''];
    if (!raw || raw === 'all') {
        if (raw === 'all') for (const [name, commands] of Object.entries(HELP_CATS)) {
            lines.push('*' + name + '*', ...commands.map(c => c.startsWith('.') ? c : '~' + c), '');
        } else lines.push(...Object.keys(HELP_CATS).map(name => name));
    } else if (HELP_CATS[key]) lines.push('*' + key + '*', ...HELP_CATS[key].map(c => c.startsWith('.') ? c : '~' + c));
    else lines.push('Categorie necunoscuta: ' + raw, ...Object.keys(HELP_CATS).map(name => name));
    lines.push('', 'made by c2finesse & 81qv');
    return lines.join('\n');
}
// Parser aritmetic, fara eval sau executarea codului introdus in chat.
function calculate(expression) {
    const text = String(expression || '');
    if (text.length > 300 || /[^\d.\s+*/%()\-]/.test(text)) throw new Error('Expresie invalida');
    const tokens = text.match(/(?:\d+(?:\.\d*)?|\.\d+)|[()+*/%\-]/g) || [];
    let i = 0, depth = 0;
    function atom() {
        if (++depth > 40) throw new Error('Expresie prea adanca');
        let n;
        if (tokens[i] === '+' || tokens[i] === '-') { const sign = tokens[i++]; n = (sign === '-' ? -1 : 1) * atom(); }
        else if (tokens[i] === '(') { i++; n = sum(); if (tokens[i++] !== ')') throw new Error('Paranteze invalide'); }
        else { const t = tokens[i++]; if (!t || !/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(t)) throw new Error('Expresie invalida'); n = Number(t); }
        depth--; return n;
    }
    function product() { let n = atom(); while (['*', '/', '%'].includes(tokens[i])) { const op = tokens[i++], r = atom(); if ((op === '/' || op === '%') && r === 0) throw new Error('Impartire la zero'); n = op === '*' ? n * r : op === '/' ? n / r : n % r; } return n; }
    function sum() { let n = product(); while (['+', '-'].includes(tokens[i])) { const op = tokens[i++], r = product(); n = op === '+' ? n + r : n - r; } return n; }
    const n = sum(); if (i !== tokens.length || !Number.isFinite(n)) throw new Error('Expresie invalida'); return n;
}

// ===================== PIC (text -> imagine) =====================
// Fundal negru complet (#000000), font BOLD, textul se incadreaza mereu in poza:
// wrap automat pe mai multe linii + micsorare automata a fontului pentru texte lungi.
const PIC_WIDTH = 1080;
const PIC_HEIGHT = 1080;
const PIC_PADDING = 90;

function escapeSvg(str) {
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

function wrapPicText(text, maxChars) {
    const out = [];
    for (const rawLine of String(text).split(/\r?\n/)) {
        const words = rawLine.trim().split(/\s+/).filter(Boolean);
        if (!words.length) { out.push(''); continue; }
        let line = '';
        for (let word of words) {
            // cuvant mai lung decat o linie -> il rupem forțat, ca sa nu iasa din poza
            while (word.length > maxChars) {
                if (line) { out.push(line); line = ''; }
                out.push(word.slice(0, maxChars));
                word = word.slice(maxChars);
            }
            if (!line) line = word;
            else if ((line + ' ' + word).length <= maxChars) line += ' ' + word;
            else { out.push(line); line = word; }
        }
        if (line) out.push(line);
    }
    return out.length ? out : [''];
}

function layoutPicText(text) {
    const maxW = PIC_WIDTH - PIC_PADDING * 2;
    const maxH = PIC_HEIGHT - PIC_PADDING * 2;
    for (let fontSize = 120; fontSize >= 14; fontSize -= 2) {
        const charW = fontSize * 0.6;           // aproximare pentru sans-serif bold
        const maxChars = Math.max(4, Math.floor(maxW / charW));
        const lines = wrapPicText(text, maxChars);
        const lineHeight = Math.round(fontSize * 1.2);
        if (lines.length * lineHeight <= maxH) return { lines, fontSize, lineHeight };
    }
    const lines = wrapPicText(text, 120).slice(0, 40);
    return { lines, fontSize: 14, lineHeight: 17 };
}

function buildPicSvg(lines, fontSize, lineHeight) {
    const blockH = lines.length * lineHeight;
    const startY = Math.round((PIC_HEIGHT - blockH) / 2 + fontSize * 0.85);
    const tspans = lines.map((line, i) =>
        `<text x="${PIC_WIDTH / 2}" y="${startY + i * lineHeight}" fill="#FFFFFF" font-family="DejaVu Sans, Arial, Helvetica, sans-serif" font-size="${fontSize}" font-weight="bold" text-anchor="middle">${escapeSvg(line)}</text>`
    ).join('');
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${PIC_WIDTH}" height="${PIC_HEIGHT}" viewBox="0 0 ${PIC_WIDTH} ${PIC_HEIGHT}"><rect width="100%" height="100%" fill="#000000"/>${tspans}</svg>`;
}

async function getPicBuffer(text) {
    const clean = String(text || '').replace(/[ \t]+/g, ' ').trim().slice(0, 1500) || '.';
    const { lines, fontSize, lineHeight } = layoutPicText(clean);

    // 1) randare locala (cea mai fidela) daca exista sharp instalat
    try {
        const sharp = require('sharp');
        const svg = buildPicSvg(lines, fontSize, lineHeight);
        return await sharp(Buffer.from(svg)).png().toBuffer();
    } catch (error) {
        logError('pic:sharp', error);
    }

    // 2) fallback online: acelasi layout (fundal negru, bold, linii deja rupte)
    const url = `https://placehold.co/${PIC_WIDTH}x${PIC_HEIGHT}/000000/FFFFFF/png?font=montserrat&text=${encodeURIComponent(lines.join('\\n'))}`;
    const response = await axios.get(url, {
        responseType: 'arraybuffer',
        timeout: 20000,
        validateStatus: status => status >= 200 && status < 300,
    });
    return Buffer.from(response.data);
}

async function getTtsBuffer(text, language = 'ro') {
    const safeText = text.replace(/\s+/g, ' ').trim().slice(0, 250);
    const url = 'https://translate.google.com/translate_tts';
    const response = await axios.get(url, {
        params: { ie: 'UTF-8', client: 'tw-ob', tl: language, q: safeText },
        responseType: 'arraybuffer',
        timeout: 20000,
        headers: { 'User-Agent': 'Mozilla/5.0' },
        validateStatus: status => status >= 200 && status < 300,
    });
    return Buffer.from(response.data);
}

// ===================== GEMINI AI =====================
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';

const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
let geminiPausedUntil = 0;
// v28: la eroare returneaza null -> NU se mai trimite "eroare AI: ..." in chat
async function askGemini(prompt, history) {
    if (!GEMINI_API_KEY) { console.error('[ai] GEMINI_API_KEY lipseste'); return null; }
    if (Date.now() < geminiPausedUntil) return null;
    try {
        const historyText = history.slice(-20).map(h => `${h.role}: ${h.content}`).join('\n');
        const fullPrompt = `You are a brutally vulgar, unhinged rage machine. Rules: Respond ONLY in English, use heavy profanity, keep replies short (1-3 sentences), never be polite.\n\nConversation so far:\n${historyText}\nuser: ${prompt}\nassistent (rage):`;
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent?key=${GEMINI_API_KEY}`;
        const response = await axios.post(url, { contents: [{ parts: [{ text: fullPrompt }] }] }, { timeout: 30000 });
        return response.data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || 'shut the fuck up';
    } catch (err) {
        const status = err?.response?.status;
        if (status === 429) geminiPausedUntil = Date.now() + 60000;
        console.error('[ai] Gemini a esuat:', status || '', String(err?.message || err).slice(0, 120));
        return null;
    }
}

// ===== AVATAR ROBUST (fix "not-authorized" pe @lid) =====
// WhatsApp refuza cererea daca folosim JID-ul gresit (@lid in loc de numar) sau
// daca nu avem sesiune cu userul. Incercam toate variantele posibile.
async function fetchProfilePicture(sock, rawJid) {
    const base = normalizeJid(rawJid);
    if (!base) return null;
    const candidates = [];
    const push = (j) => { const n = normalizeJid(j); if (n && !candidates.includes(n)) candidates.push(n); };

    push(toPhoneJid(base));
    push(base);
    for (const d of idKeys(base)) { push(`${d}@s.whatsapp.net`); push(`${d}@lid`); }
    if (!base.endsWith('@g.us')) {
        try {
            const digits = digitsOf(base);
            if (digits) {
                const res = await withTimeout(sock.onWhatsApp(digits), 10000, 'cautare WhatsApp');
                for (const r of (res || [])) { push(r?.jid); push(r?.lid); }
            }
        } catch {}
    }

    for (const jid of candidates) {
        for (const type of ['image', 'preview']) {
            try {
                const url = await withTimeout(sock.profilePictureUrl(jid, type), 8000, 'poza de profil');
                if (url) return url;
            } catch (err) {
                const m = String(err?.message || err);
                if (/item-not-found|404/i.test(m)) break; // nu are poza, trecem la alt jid
            }
        }
    }
    return null;
}

// ===================== PARSE USER =====================
// [v6] Cache de nume (pushName / nume din grup) ca sa poti tinti useri
// din DM dupa username, nu doar dupa numar sau mentiune.
const nameCache = new Map(); // nume(lowercase) -> jid
function rememberName(jid, name) {
    const j = normalizeJid(jid);
    const n = String(name || '').trim().toLowerCase();
    if (!j || !n) return;
    nameCache.delete(n);
    nameCache.set(n, j);
    while (nameCache.size > 5000) nameCache.delete(nameCache.keys().next().value);
}
// chatul in care se aplica comanda curenta (grup tinta setat cu =setgroup)
function getCurrentTargetChat() { return commandContext.getStore()?.targetChat || null; }
// [v19] cand comanda e data dintr-un DM, targetul implicit e chiar
// persoana cu care vorbesti (nu mai e obligatoriu tag / numar).
function getCurrentDmPartner() { return commandContext.getStore()?.dmPartner || null; }

function collectMetas() {
    const metas = [];
    const primary = getCurrentTargetChat() ? groupMetaCache.get(getCurrentTargetChat()) : null;
    if (primary) metas.push(primary);
    for (const m of groupMetaCache.values()) if (!metas.includes(m)) metas.push(m);
    return metas;
}

function findJidByName(query) {
    const q = String(query || '').toLowerCase().replace(/^@/, '').trim();
    if (!q) return null;
    for (const meta of collectMetas()) {
        for (const p of (meta?.participants || [])) {
            const id = normalizeJid(p?.id || p?.jid || p?.lid);
            const names = [p?.name, p?.notify, p?.subject, p?.pushName, p?.verifiedName]
                .filter(Boolean).map(x => String(x).toLowerCase());
            if (names.some(n => n === q)) return id;
        }
    }
    for (const [n, j] of nameCache) if (n === q) return j;
    // potrivire partiala, doar daca e unica
    const partial = [];
    for (const meta of collectMetas()) {
        for (const p of (meta?.participants || [])) {
            const id = normalizeJid(p?.id || p?.jid || p?.lid);
            const names = [p?.name, p?.notify, p?.subject, p?.pushName]
                .filter(Boolean).map(x => String(x).toLowerCase());
            if (names.some(n => n.includes(q)) && !partial.includes(id)) partial.push(id);
        }
    }
    for (const [n, j] of nameCache) if (n.includes(q) && !partial.includes(j)) partial.push(j);
    const unique = partial.filter((j, i) => !partial.slice(0, i).some(other => jidsMatch(j, other)));
    return unique.length === 1 ? unique[0] : null;
}

// numere din orice tara: +44 7..., 0049..., (212) 555-..., 07xx local -> cod tara owner
const OWNER_CC = (() => { const ccs=['1','7','20','27','30','31','32','33','34','36','39','40','41','43','44','45','46','47','48','49','51','52','53','54','55','56','57','58','60','61','62','63','64','65','66','81','82','84','86','90','91','92','93','94','95','98','212','213','216','218','351','352','353','354','355','356','357','358','359','370','371','372','373','374','375','376','377','378','380','381','382','383','385','386','387','389','420','421','423','966','971','972','973','974','975','976','977','994','995','996','998']; const p=PHONE_NUMBER; return ccs.filter(c=>p.startsWith(c)).sort((a,b)=>b.length-a.length)[0] || '40'; })();
function normalizePhoneDigits(raw) {
    let s = String(raw || '').trim().replace(/^@/, '');
    const plus = s.startsWith('+');
    let d = s.replace(/[^0-9]/g, '');
    if (!d) return '';
    if (plus) return d;
    if (d.startsWith('00')) return d.slice(2);
    if (d.startsWith('0') && d.length >= 8 && d.length <= 11) return OWNER_CC + d.slice(1);
    return d;
}
function parseUserFromMention(text, msg) {
    const raw = String(text || '').trim();
    const mentioned = msg ? getMentionedJids(msg) : [];
    const quoted = msg ? getQuotedContext(msg.message) : null;

    // 0) JID complet lipit direct (merge si din DM): 407...@s.whatsapp.net / ...@lid
    const jidMatch = raw.match(/([\w.-]+@(?:s\.whatsapp\.net|lid|c\.us))/i);
    if (jidMatch) return normalizeJid(jidMatch[1].replace(/@c\.us$/i, '@s.whatsapp.net'));

    // 1) numar de telefon (accepta +, spatii, liniute, paranteze)
    const cleaned0 = raw.replace(/^@/, '').replace(/[\s()\-.+]/g, '');
    const cleaned = /^\d{6,}$/.test(cleaned0) ? normalizePhoneDigits(raw) : cleaned0;
    if (/^\d{6,}$/.test(cleaned)) {
        const hit = mentioned.find(j => idKeys(j).includes(cleaned)) || null;
        return hit || (cleaned + '@s.whatsapp.net');
    }
    const digitsMatch = raw.match(/(\d{6,})/);
    if (digitsMatch) {
        const d = digitsMatch[1];
        const hit = mentioned.find(j => idKeys(j).includes(d)) || null;
        return hit || (d + '@s.whatsapp.net');
    }
    // 2) mentiune reala (@nume) -> luam JID-ul din contextInfo (poate fi @lid)
    if (raw.startsWith('@') && mentioned.length) return toPhoneJid(mentioned[0]);
    // 3) username / nume din grupul tinta sau din cache-ul de pushname
    if (raw) {
        const byName = findJidByName(raw);
        if (byName) return byName;
    }
    // 4) reply la mesajul cuiva
    if (quoted?.participant) return toPhoneJid(quoted.participant);
    // 5) orice mentiune prezenta in mesaj
    if (mentioned.length) return toPhoneJid(mentioned[0]);
    return null;
}

// [v12] Rezolvare target din ORICE chat (DM sau grup), chiar daca nu ai
// conversatie cu numarul respectiv: numar / +40..., JID, @lid, mentiune, nume.
// Intrebam WhatsApp (onWhatsApp) ca sa aflam JID-ul real si sa legam @lid <-> numar,
// altfel comanda setata din DM nu se potrivea cu mesajele lui din grupuri.
// [v13] Baileys tine o mapare interna LID <-> numar. O folosim ca sa legam
// identitatile chiar daca nu avem metadata de grup, altfel un target setat
// dupa numar nu se potrivea cu mesajele lui (care vin de pe @lid).
async function learnLidMapping(sock, ...jids) {
    const lm = sock?.signalRepository?.lidMapping;
    if (!lm) return;
    for (const cand of jids) {
        const v = normalizeJid(cand);
        if (!v) continue;
        try {
            if (v.endsWith('@lid') && typeof lm.getPNForLID === 'function') {
                const pn = await lm.getPNForLID(v);
                if (pn) linkIds(v, pn);
            } else if (v.endsWith('@s.whatsapp.net') && typeof lm.getLIDForPN === 'function') {
                const lid = await lm.getLIDForPN(v);
                if (lid) linkIds(v, lid);
            }
        } catch {}
    }
}

async function resolveTarget(text, msg, sock, opts = {}) {
    let jid = parseUserFromMention(text, msg);
    const rawDigits = normalizePhoneDigits(text);
    if (!jid && rawDigits.length >= 6) jid = rawDigits + '@s.whatsapp.net';
    // [v19] fallback: din DM, fara tag/numar -> targetul e partenerul de chat
    if (!jid && !opts.noFallback && !String(text || '').trim() && getCurrentDmPartner()) jid = getCurrentDmPartner();
    if (!jid) return null;
    jid = normalizeJid(jid);
    await withTimeout(learnLidMapping(sock, jid), 8000, 'mapare utilizator').catch(() => {});
    const digits = digitsOf(jid);
    if (digits && !jid.endsWith('@lid') && typeof sock?.onWhatsApp === 'function') {
        try {
            const res = await withTimeout(sock.onWhatsApp(digits), 8000, 'verificare utilizator');
            for (const r of (res || [])) {
                const rj = normalizeJid(r?.jid);
                const rl = normalizeJid(r?.lid);
                if (rj) linkIds(jid, rj);
                if (rl) linkIds(jid, rl);
                if (rj && rl) linkIds(rj, rl);
            }
            const exists = (res || []).find(r => r?.exists !== false && r?.jid);
            if (exists?.jid) {
                const phoneJid = normalizeJid(exists.jid);
                linkIds(phoneJid, jid);
                if (jid.endsWith('@lid')) jid = phoneJid;
            }
        } catch {}
    }
    await withTimeout(learnLidMapping(sock, jid), 8000, 'mapare utilizator').catch(() => {});
    return jid;
}

// [v19] target strict (fara fallback pe DM) - folosit cand primul argument
// poate fi ori un target, ori deja textul comenzii.
async function resolveTargetStrict(text, msg, sock) {
    if (!String(text || '').trim()) return null;
    return resolveTarget(text, msg, sock, { noFallback: true });
}

// [v19] Separa "target + restul argumentelor". In DM poti scrie comanda fara
// tag: `$customreply mesajul meu` -> target = persoana din DM.
async function pickTargetAndRest(args, msg, sock, minRest = 1) {
    const list = Array.isArray(args) ? args : [];
    if (list.length > minRest) {
        const t = await resolveTargetStrict(list[0], msg, sock);
        if (t) return { jid: t, rest: list.slice(1) };
    }
    if (getCurrentDmPartner() && list.length >= minRest) {
        const t = await resolveTarget('', msg, sock);
        if (t) return { jid: t, rest: list };
    }
    const t = list.length ? await resolveTarget(list[0], msg, sock) : null;
    return { jid: t, rest: list.slice(1) };
}

async function getContactName(jid, sock) {
    try {
        const contact = await sock.getContact(jid);
        return contact.name || contact.notify || jid.split('@')[0];
    } catch { return jid.split('@')[0]; }
}

// ===================== MAIN BOT =====================
// Toate apelurile impart aceeasi initializare; un close vechi nu poate deschide doua socket-uri.
async function startBot() {
    if (recoveryPaused) return;
    if (botStartPromise) return botStartPromise;
    const pending = startBotInternal();
    botStartPromise = pending;
    try { await pending; }
    finally {
        // An obsolete initialization must not clear a newer one.
        if (botStartPromise === pending) {
            botStartPromise = null;
            startPending = false;
            const next = deferredRestart;
            deferredRestart = null;
            if (next) scheduleRestart(next.delayMs, next.tag);
        }
    }
}

async function startBotInternal() {
    const myGen = ++startGeneration;
    lastStartAt = Date.now();
    // inchidem complet conexiunea veche: doua socket-uri active = WhatsApp te da afara
    if (currentSock) {
        connected = false;
        try { clearAllIntervals(); } catch {}
        try { currentSock.ev.removeAllListeners(); } catch {}
        try { currentSock.ws?.close(); } catch {}
        try { currentSock.end(undefined); } catch {}
        currentSock = null;
    }
    const { state, saveCreds } = await withTimeout(useMultiFileAuthState(AUTH_DIR), 30000, 'auth');
    if (myGen !== startGeneration) return; // o pornire mai noua a preluat
    let version;
    try {
        // v28: fara timeout, un fetch blocat tinea botul mort pentru totdeauna
        const fetched = await withTimeout(fetchLatestBaileysVersion(), 10000, 'versiune WA');
        if (!Array.isArray(fetched?.version)) throw new Error('versiune invalida');
        version = fetched.version;
        console.log('[bot] Versiune WA obtinuta:', version.join('.'));
    } catch(e) {
        // fallback la versiune cunoscuta daca fetch-ul pica
        version = undefined; // Baileys foloseste versiunea inclusa in biblioteca instalata.
        console.log('[bot] Fetch versiune esuat; folosesc versiunea bibliotecii.');
    }
    if (myGen !== startGeneration) return;
    const usePairingCode = false; // folosim QR code
    const sock = makeWASocket({
        auth: state,
        version,
        logger: P({ level: 'silent' }),
        // ---- FIX GRUPURI ----
        // Baileys are nevoie de metadata grupului la fiecare trimitere.
        // Fara cache, apelul poate expira si comanda pare ca "nu merge".
        cachedGroupMetadata: async (jid) => groupMetaCache.get(jid),
        // necesar pentru re-trimiterea mesajelor in grup (sender key retry)
        getMessage: async (key) => {
            if (key?.id && msgStore.has(key.id)) return msgStore.get(key.id);
            const cached = viewOnceCache[key?.id];
            // Never fabricate content for a message we cannot recover.
            return cached?.message || undefined;
        },
        syncFullHistory: false,
        shouldSyncHistoryMessage: () => false, // fara history sync (spam 'sync' + blocaje la pornire)
        shouldIgnoreJid: () => false,
        browser: ['Ubuntu', 'Chrome', '126.0.6478.127'],
        // Optiuni suplimentare pentru stabilitate
        connectTimeoutMs: 60000,
        defaultQueryTimeoutMs: 25000,
        keepAliveIntervalMs: 30000,   // v28: 10s inchidea conexiunea la orice sughit de retea (reconectari in lant)
        emitOwnEvents: true,
        retryRequestDelayMs: 1500,
        // Automatic decrypt retries can trigger rejected peer-data/session queries
        // (bad-request in sendRetryRequest). Disabled until the linked session
        // and installed Baileys version have been verified. Normal sends remain enabled.
        maxMsgRetryCount: 0,
        markOnlineOnConnect: false, // nu marcam online la conectare, reduce riscul de ban
    });
    currentSock = sock;

    // pastram tot ce trimitem, ca telefonul sa poata cere re-trimiterea (fix "Waiting for this message")
    const _origSendMessage = sock.sendMessage.bind(sock);
    sock.sendMessage = async (jid, content, options) => {
        const sent = await _origSendMessage(jid, content, options);
        if (sent?.key && sent?.message) rememberMessage(sent.key, sent.message);
        if (sent?.key) rememberOwnMessage(jid, sent.key);
        if (sent?.key?.id) rememberBotSent(sent.key.id); // [v8] anti auto-comanda
        return sent;
    };

    // ===== CACHE METADATA GRUP (fix comenzi in grupuri) =====
    sock.ev.on('groups.update', async (updates) => {
        for (const u of updates || []) {
            if (!u.id) continue;
            try { groupMetaCache.set(u.id, await sock.groupMetadata(u.id)); } catch {}
        }
    });
    sock.ev.on('group-participants.update', async (ev) => {
        try { groupMetaCache.set(ev.id, await sock.groupMetadata(ev.id)); } catch {}
    });

    // ===== FIX v6: trimitere in grupuri (LID-safe) =====
    // NU mai construim manual device-uri / assertSessions: pe grupurile in mod
    // LID asta genera "not-acceptable". Baileys nou face singur usync + sesiuni.
    async function warmGroupMeta(jid) {
        try {
            if (!groupMetaCache.get(jid)) {
                groupMetaCache.set(jid, await sock.groupMetadata(jid));
            }
        } catch (e) {
            if (GROUP_DEBUG) console.error('[grup:meta:err]', e?.message || e);
        }
    }

    const rawSendMessage = sock.sendMessage.bind(sock);
    sock.sendMessage = async (jid, content, options) => {
        const isGroup = isGroupJid(jid);
        if (isGroup) await warmGroupMeta(jid);
        try {
            return await rawSendMessage(jid, content, options);
        } catch (err) {
            const m = String(err?.message || err);
            if (GROUP_DEBUG) if (GROUP_DEBUG) console.error('[send:retry]', jid, m);
            // o singura reincercare, cu metadata reimprospatata
            try {
                if (isGroup) {
                    try { groupMetaCache.set(jid, await sock.groupMetadata(jid)); } catch {}
                    // "No sessions" = lipsesc sesiunile Signal cu unii membri.
                    // Le fortam sa se creeze inainte de a reincerca trimiterea.
                    if (/No sessions/i.test(m)) {
                        try {
                            const meta = groupMetaCache.get(jid);
                            const parts = (meta?.participants || [])
                                .map(p => normalizeJid(p?.id || p?.jid))
                                .filter(Boolean);
                            if (parts.length && typeof sock.assertSessions === 'function') {
                                await sock.assertSessions(parts, true);
                            }
                        } catch (e3) {
                            if (GROUP_DEBUG) console.error('[send:assertSessions]', e3?.message || e3);
                        }
                    }
                }
                await sleep(1200);
                return await rawSendMessage(jid, content, options);
            } catch (err2) {
                const m2 = String(err2?.message || err2);
                if (DEBUG_ERRORS || GROUP_DEBUG) console.error('[send] Esuat:', jid, m2);
                if (/not-acceptable|No sessions/i.test(m2)) {
                    if (DEBUG_ERRORS || GROUP_DEBUG) console.error('[send] Sesiune expirata pentru un membru.');
                }
                throw err2;
            }
        }
    };


    // ===================== v7: ANTI RATE-LIMIT =====================
    // Coada globala: un singur mesaj pe rand, pauze cu jitter, cooldown pe chat,
    // backoff exponential cand WhatsApp raspunde "rate-overlimit".
    const _sendRaw = sock.sendMessage.bind(sock);
    let _chain = Promise.resolve();
    let _lastSendAt = 0;
    let _penaltyUntil = 0;
    let _strikes = 0;
    let _pending = 0;
    const _lastPerJid = new Map();
    const MIN_GAP_MS = envNum('MIN_GAP_MS', 400);         // v28: minim intre oricare 2 mesaje
    const MIN_JID_GAP_MS = envNum('MIN_JID_GAP_MS', 900);  // v28: minim catre acelasi chat
    const SEND_TIMEOUT_MS = envNum('SEND_TIMEOUT_MS', 60000); // un mesaj blocat nu mai blocheaza coada
    const MAX_QUEUE = Number(process.env.MAX_QUEUE || 80);           // peste asta, mesajele in plus se arunca
    const _jit = (ms) => ms > 0 ? ms + Math.floor(Math.random() * ms * 0.3) : 0;

    sock.sendMessage = (jid, content, options) => {
        const context = commandContext.getStore();
        // Confirmarile comenzilor nu se suprima: altfel reply/stopreply/afk par ignorate.
        if (content?.delete) return withTimeout(_sendRaw(jid, content, options), 15000, 'stergere comanda').catch(error => { logError('autodelete', error); });
        if (_pending >= MAX_QUEUE && !content?.delete && !content?.react) {
            console.error('[anti-limit] coada plina -> mesaj sarit (incetineste delay-ul)');
            return context?.active ? Promise.reject(new Error('Coada de trimitere este plina; comanda ramane in chat.')) : Promise.resolve(undefined);
        }
        if (sock !== currentSock) return context?.active ? Promise.reject(new Error('Conexiunea s-a schimbat; comanda ramane in chat.')) : Promise.resolve(undefined); // conexiune veche
        _pending++;
        const run = async () => {
            try {
                if (sock !== currentSock) {
                    if (context?.active) throw new Error('Conexiunea s-a schimbat in timpul asteptarii.');
                    return undefined;
                }
                let now = Date.now();
                if (_penaltyUntil > now) await sleep(_penaltyUntil - now);
                const gap = _jit(MIN_GAP_MS) - (Date.now() - _lastSendAt);
                if (gap > 0) await sleep(gap);
                const jidGap = _jit(MIN_JID_GAP_MS) - (Date.now() - (_lastPerJid.get(jid) || 0));
                if (jidGap > 0) await sleep(jidGap);
                try {
                    const res = await withTimeout(_sendRaw(jid, content, options), SEND_TIMEOUT_MS, 'trimitere');
                    if (context?.active && !res?.key?.id) throw new Error('WhatsApp nu a confirmat trimiterea raspunsului.');
                    if (context?.active && jid === context.originChat && res?.key?.id && !content?.react && !content?.delete) context.responseSent = true;
                    _strikes = Math.max(0, _strikes - 1);
                    return res;
                } catch (err) {
                    const m = String(err?.message || err);
                    if (/rate.?overlimit|overlimit|429|too many/i.test(m)) {
                        _strikes++;
                        const wait = Math.min(120 * 1000, 10000 * Math.pow(2, _strikes - 1));
                        _penaltyUntil = Date.now() + wait;
                        console.error(`[anti-limit] rate-overlimit -> pauza ${Math.round(wait / 1000)}s (strike ${_strikes})`);
                    }
                    if (DEBUG_ERRORS || GROUP_DEBUG) console.error('[send:esuat]', jid, m);
                    if (context?.active) throw err;
                    return undefined;
                } finally {
                    _lastSendAt = Date.now();
                    _lastPerJid.set(jid, _lastSendAt);
                    if (_lastPerJid.size > 500) _lastPerJid.delete(_lastPerJid.keys().next().value);
                }
            } finally {
                _pending--;
            }
        };
        const p = _chain.then(run, run);
        _chain = p.then(() => {}, () => {});
        return p;
    };

    function learnContact(contact) {
        const jid = contact?.id || contact?.jid || contact?.lid;
        if (!jid || isGroupJid(jid)) return;
        if (contact.lid && contact.id) linkIds(contact.lid, contact.id);
        for (const name of [contact.name, contact.notify, contact.verifiedName]) rememberName(jid, name);
    }
    sock.ev.on('contacts.upsert', contacts => { for (const contact of contacts || []) learnContact(contact); });
    sock.ev.on('contacts.update', contacts => { for (const contact of contacts || []) learnContact(contact); });
    sock.ev.on('messaging-history.set', history => {
        for (const contact of history?.contacts || []) learnContact(contact);
        for (const chat of history?.chats || []) if (!isGroupJid(chat.id)) rememberName(chat.id, chat.name);
    });

    // legam propriile identitati (numar <-> lid)
    try { linkIds(sock?.user?.id, sock?.user?.lid); } catch {}
    linkIds(PHONE_NUMBER + '@s.whatsapp.net', sock?.user?.lid);

    let credentialsWrite = Promise.resolve();
    sock.ev.on('creds.update', () => {
        markAlive();
        credentialsWrite = credentialsWrite.then(() => saveCreds()).catch(error => console.error('[creds-save]', error?.message || error));
    });

    // ========== PAIRING CODE (alternativa la QR) ==========
    if (usePairingCode) {
        // Asteptam ca socket-ul sa fie conectat inainte de a cere codul
        let pairingDone = false;
        const tryPairing = async () => {
            for (let attempt = 1; attempt <= 3 && !pairingDone; attempt++) {
                try {
                    await sleep(5000); // asteptam conexiunea
                    if (pairingDone) return;
                    const phone = PHONE_NUMBER.replace(/[^0-9]/g, '');
                    const code = await sock.requestPairingCode(phone);
                    pairingDone = true;
                    const formatted = code.match(/.{1,4}/g)?.join('-') || code;
                    console.log('\n------------------------------------');
                    console.log('|   COD DE ASOCIERE WHATSAPP       |');
                    console.log(`|   >>> ${formatted.padEnd(25)} <<<  |`);
                    console.log('+----------------------------------+');
                    console.log('|  1. Deschide WhatsApp             |');
                    console.log('|  2. Setari > Dispozitive conectate|');
                    console.log('|  3. Asociaza cu nr de telefon     |');
                    console.log('|  4. Introdu codul de mai sus      |');
                    console.log('|  *** Codul expira in ~60 secunde  |');
                    console.log('------------------------------------\n');
                    // Afisam codul din nou dupa 30s in caz ca nu l-au vazut
                    setTimeout(() => {
                        if (!pairingDone) return;
                        console.log(`[pairing] Reminder cod: ${formatted} (daca nu l-ai introdus inca)`);
                    }, 30000);
                } catch (err) {
                    logError('pairing', err);
                    if (attempt < 3) console.log('[pairing] Reincercam...');
                    else console.log('[pairing] Sterge auth_info si restarteaza botul.');
                }
            }
        };
        tryPairing();
    }

    // ========== HANDLER UNIC connection.update ==========
    // IMPORTANT: un singur handler, nu doua!
    sock.ev.on('connection.update', async (update) => {
        markAlive();
        if (sock !== currentSock) return; // eveniment de la o conexiune veche -> ignoram
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            console.log('\n[QR] Am primit un cod QR nou de la WhatsApp.');
            qrcode.generate(qr, { small: true });
            console.log('[WhatsApp] Dispozitive conectate > Asociaza un dispozitiv.\n');
        }

        if (connection === 'close') {
            connected = false;
            if (stableConnectionTimer) clearTimeout(stableConnectionTimer);
            stableConnectionTimer = null;
            // Curatam toate intervalele la disconnect
            clearAllIntervals();

            // FIX CRITIC: parantezele corecte pentru a extrage statusCode din eroarea Boom
            // Inainte era: (lastDisconnect?.error instanceof Boom)?.output?.statusCode
            // asta returna undefined mereu pentru ca instanceof returneaza boolean
            const statusCode = (lastDisconnect?.error)?.output?.statusCode;
            const reason = lastDisconnect?.error?.message || 'necunoscut';

            console.log(`[X] Conexiune inchisa. Cod: ${statusCode}, Motiv: ${reason}`);

            // Cazuri in care NU reconectam (ar pica definitiv numarul)
            if (statusCode === DisconnectReason.loggedOut || statusCode === 401) {
                pauseRecovery('[STOP] WhatsApp a delogat dispozitivul (401). Sesiunea a fost pastrata. Verifica Dispozitive conectate; reasociaza manual daca este necesar.');
                return;
            }

            if (statusCode === 440 || statusCode === DisconnectReason.connectionReplaced) {
                pauseRecovery('[STOP] Conexiune inlocuita (440). Opreste cealalta copie a botului, apoi reporneste aceasta copie.');
                return;
            }

            if (DisconnectReason.banned !== undefined && statusCode === DisconnectReason.banned) {
                pauseRecovery('[STOP] WhatsApp a raportat o restrictie de cont. Verifica aplicatia WhatsApp inainte de repornire.');
                return;
            }

            // 515 = restart required -> NORMAL dupa scanarea QR. Reconectam PASTRAND sesiunea!
            if (statusCode === 515 || statusCode === DisconnectReason.restartRequired) {
                console.log('[515] Restart cerut de WhatsApp (normal dupa QR). Reconectam, pastram sesiunea...');
                streamErrorCount = 0;
                reconnectAttempts = 0;
                isReconnecting = false;
                scheduleRestart(2000, '515');
                return;
            }

            // 500/503: transport failure; preserve auth and back off across brief opens.
            if (statusCode === 500 || statusCode === 503 || reason.toLowerCase().includes('stream errored')) {
                streamErrorCount++;
                console.log(`[${statusCode}] Stream error (${streamErrorCount}). Reconectam PASTRAND sesiunea.`);
                // NU stergem auth_info aici: era motivul pentru care erai delogat dupa cateva ore.
                // Doar un logout real (401) invalideaza sesiunea.
                const d = recoveryDelay(streamErrorCount);
                isReconnecting = false;
                scheduleRestart(d, 'stream');
                return;
            }

            // Reconectare nelimitata cu backoff (nu mai oprim procesul)
            if (isReconnecting && startPending) {
                console.log('>> Reconectare deja in curs...');
                return;
            }
            isReconnecting = true;
            reconnectAttempts++;
            const delay = recoveryDelay(reconnectAttempts);
            console.log(`>> Reconectare #${reconnectAttempts} in ${delay / 1000}s...`);
            isReconnecting = false;
            scheduleRestart(delay, 'generic');

        } else if (connection === 'open') {
            // Reset only after two uninterrupted minutes, not a momentary open.
            if (stableConnectionTimer) clearTimeout(stableConnectionTimer);
            stableConnectionTimer = setTimeout(() => {
                if (sock !== currentSock || !connected || !socketIsOpen(sock)) return;
                reconnectAttempts = 0;
                streamErrorCount = 0;
                loggedOutCount = 0;
            }, 120000);
            stableConnectionTimer.unref?.();
            isReconnecting = false;
            connected = true;
            lastOpenAt = Date.now();
            markAlive();
            startWatchdog();
            console.log(`[OK] ${SCRIPT_NAME} conectat`);
            if (!QUIET_TERMINAL) console.log(`Fraze spam: ${spamPhrases.length} | reply: ${replyWords.length} | beef: ${beefPhrases.length}`);
            resumeAutomationLoops(sock);
        } else if (connection === 'connecting') {
            console.log('[~] Conectare la WhatsApp...');
        }
    });

    async function handleViewOnceCommand(msg) {
        const chatId = msg.key.remoteJid;
        const ctx = getQuotedContext(msg.message);

        let target = null;

        // 1) Reply direct la mesajul cu poza/video/vocal (inclusiv view-once).
        //    Telefonul pune media completa (cu cheile ei) in mesajul citat -> asta merge mereu.
        if (ctx?.quotedMessage) {
            const info = extractMediaMessage(ctx.quotedMessage);
            if (info) {
                const participant = ctx.participant || ctx.remoteJid || undefined;
                target = {
                    key: {
                        remoteJid: chatId,
                        id: ctx.stanzaId,
                        fromMe: participant ? isSelfJid(sock, participant) : false,
                        participant: isGroupJid(chatId) ? participant : undefined
                    },
                    message: info.message,
                    type: info.type
                };
            }
        }

        // 2) Fallback: din cache (id-ul citat sau ultima media din chat)
        let cachedTarget = null;
        {
            const repliedId = (ctx?.stanzaId) || getQuotedMessageId(msg.message) || (!ctx ? lastMediaByChat[chatId] : null);
            const cached = repliedId ? viewOnceCache[repliedId] : null;
            if (cached && cached.key.remoteJid === chatId) cachedTarget = { key: cached.key, message: cached.message, type: cached.type };
            const tracked = repliedId ? trackedMessages.get(repliedId) : null;
            if (tracked?.chatId === chatId && tracked.media?.length && tracked.mediaInfo) {
                cachedTarget = { key: tracked.msg.key, message: extractMediaMessage(tracked.msg.message)?.message, type: tracked.mediaInfo.field, buffer: tracked.media };
            }
        }
        if (cachedTarget?.buffer?.length) target = cachedTarget;
        else if (!target || !target.message?.[target.type + 'Message']?.mediaKey) target = cachedTarget;

        if (!target) {
            await sock.sendMessage(chatId, { text: '[!] Dă reply cu .vv la poza / video / vocalul view-once.' });
            return;
        }

        const tryDownload = async (t) => withTimeout(downloadMediaMessage(
            { key: t.key, message: t.message },
            'buffer',
            {},
            { reuploadRequest: sock.updateMediaMessage.bind(sock), logger: P({ level: 'silent' }) }
        ), 60000, 'download view-once');

        let media = target.buffer || null;
        try { if (!media?.length) media = await tryDownload(target); } catch (error) { logError('view-once', error); }
        if ((!media || !media.length) && cachedTarget && cachedTarget !== target) {
            try { media = await tryDownload(cachedTarget); target = cachedTarget; } catch (error) { logError('view-once:cache', error); }
        }

        if (!media || !media.length) {
            await sock.sendMessage(chatId, { text: '[!] Nu am putut descărca media (a expirat sau a fost deja deschisă). Încearcă imediat după ce o primești.' }).catch(() => {});
            return;
        }

        const src = target.message?.[target.type + 'Message'] || {};
        let output;
        if (target.type === 'video') output = { video: media, mimetype: src.mimetype || 'video/mp4' };
        else if (target.type === 'audio') output = { audio: media, mimetype: src.mimetype || 'audio/ogg; codecs=opus', ptt: src.ptt !== false };
        else output = { image: media, mimetype: src.mimetype || 'image/jpeg' };
        const sent = await sock.sendMessage(chatId, output);
        if (!sent) await sock.sendMessage(chatId, { text: '[!] Media descărcată, dar WhatsApp nu a acceptat retrimiterea. Mai încearcă o dată.' }).catch(() => {});
        // Comanda a fost stearsa inaintea descarcarii.
    }

    // ========== PROCESARE MESAJE ==========
    // Istoricul mesajelor nu executa comenzi; contactele sunt invatate separat.

    sock.ev.on('messages.upsert', (m) => {
        markAlive();
        // fiecare mesaj se proceseaza independent: un delay (reply/spam) nu mai
        // intarzie autoreact-ul sau mock-ul de pe alte mesaje.
        for (const msg of (m.messages || [])) {
            if (DEBUG_RAW) {
                try {
                    console.log(`[raw] type=${m.type} chat=${msg?.key?.remoteJid} fromMe=${!!msg?.key?.fromMe} ts=${getMessageTimestamp(msg)} text="${getMessageText(msg)}"`);
                } catch {}
            }
            if (!msg?.message) continue;
            if (!isLiveMessage(msg, m.type)) { if (DEBUG_RAW) console.log('[raw] ignorat: mesaj vechi (filtru timp)'); continue; } // ignoram mesajele vechi (sync la conectare)
            if (msg.key?.id && botSentMsgIds.has(msg.key.id)) { if (DEBUG_RAW) console.log('[raw] ignorat: mesaj trimis de bot'); continue; } // [v8] mesajele botului nu sunt comenzi
            if (alreadyProcessed(msg.key?.id)) { if (DEBUG_RAW) console.log('[raw] ignorat: duplicat'); continue; }
            Promise.resolve()
                .then(() => processIncomingMessage(msg))
                .catch(err => logError('mesaj', err));
        }
    });

    // [v9] stergerile de mesaje -> cache pentru $snipe
    sock.ev.on('messages.update', (updates) => {
        markAlive();
        for (const u of (updates || [])) {
            const upd = u?.update || {};
            const revoked = upd.message === null || upd.messageStubType === 1 || upd.messageStubType === 'REVOKE';
            if (revoked) handleRevoke(u?.key?.remoteJid, u?.key?.id);
        }
    });
    sock.ev.on('messages.delete', (item) => {
        try {
            if (item?.keys) for (const k of item.keys) handleRevoke(k?.remoteJid, k?.id);
        } catch {}
    });

    // [v16] APELURI: daca targetul suna (voce sau video), raspundem la fel ca la mesaj.
    const lastCallReply = {};
    sock.ev.on('call', (calls) => {
        for (const c of (calls || [])) {
            Promise.resolve().then(async () => {
            try {
                if (!c || c.status === 'terminate') return;
                if (c.status && !['offer', 'ringing'].includes(String(c.status))) return;
                const from = c.from || c.chatId || c.peerJid;
                if (!from) return;
                const chatId = c.isGroup ? (c.chatId || c.groupJid || from) : from;
                if (!isCallBlocked(from) && from.endsWith('@lid') && blockedCalls.size) {
                    await withTimeout(learnLidMapping(sock, from), 2000, 'identitate apel').catch(error => logError('call:identity', error));
                }
                if (isCallBlocked(from)) {
                    if (c.id && typeof sock.rejectCall === 'function') {
                        await withTimeout(sock.rejectCall(c.id, from), 10000, 'respingere apel');
                    } else console.error('[blockcall] Versiunea Baileys nu ofera rejectCall sau lipseste ID-ul apelului.');
                    return;
                }
                const key = normalizeJid(from);
                if (Date.now() - (lastCallReply[key] || 0) < 15000) return;
                if (Object.keys(lastCallReply).length > 300) for (const k of Object.keys(lastCallReply)) delete lastCallReply[k];
                lastCallReply[key] = Date.now();
                const kind = c.isVideo ? 'apel video' : 'apel';
                console.log(`[call] ${from} -> ${kind}`);

                // AUTOREACT nu se aplica la apeluri (nu exista mesaj de reactionat)

                // CUSTOM REPLY
                const cKey = findStoreKeyByJid(customReplyState, from);
                if (cKey && customReplyState[cKey]?.text) {
                    await sock.sendMessage(chatId, { text: customReplyState[cKey].text, mentions: [from] }).catch(() => {});
                    return;
                }

                // REPLY
                if (replyState.running && findListIndexByJid(replyState.targets, from) !== -1) {
                    const entry = replyState.targets[findListIndexByJid(replyState.targets, from)];
                    const effDelay = replyState.replyDelays[entry] !== undefined ? replyState.replyDelays[entry] : replyDelay;
                    if (effDelay > 0) await sleep(effDelay * 1000);
                    if (!replyState.running) return;
                    if (!replyWords.length) return;
                    if (replyState.lineIndex >= replyWords.length) replyState.lineIndex = 0;
                    const line = replyWords[replyState.lineIndex++];
                    if (line) await sock.sendMessage(chatId, { text: line, mentions: [from] }).catch(() => {});
                    return;
                }

                // AI REPLY
                if (aiState.running && findListIndexByJid(aiState.targets, from) !== -1) {
                    const aKey = aiState.targets[findListIndexByJid(aiState.targets, from)];
                    if (!aiState.history[aKey]) aiState.history[aKey] = [];
                    const prompt = `[${kind} primit]`;
                    aiState.history[aKey].push({ role: 'user', content: prompt });
                    const reply = await askGemini(prompt, aiState.history[aKey]);
                    if (reply) {
                        aiState.history[aKey].push({ role: 'assistant', content: reply });
                        await sock.sendMessage(chatId, { text: reply, mentions: [from] }).catch(() => {});
                    }
                }
            } catch (err) { logError('call', err); }
            }).catch(error => logError('call', error));
        }
    });

    // [v11] loguri in terminal / fisier; nu mai trimite nimic in chat
    async function sendToLog(msg) {
        try {
            const chatId = msg?.key?.remoteJid;
            if (!chatId) return;
            if (msg.key.fromMe) return;
            const isGroup = isGroupJid(chatId);
            if (isGroup && !logState.group) return;
            if (!isGroup && !logState.dms) return;

            const info = describeMessage(msg);
            const where = isGroup ? (groupMetaCache.get(chatId)?.subject || chatId) : 'DM';
            const ts = formatHour(getMessageTimestamp(msg));
            const body = info.kind === 'Text'
                ? (info.text || '(fara text)')
                : info.kind + (info.text ? ' - ' + info.text : '');
            const logLine = `@${displayNameOf(msg)} | ${isGroup ? where : 'DM'} | ${ts} | ${body}`;

            console.log('[LOG] ' + logLine);
            appendTextLog(logLine);

            const mi = mediaInfoOf(msg);
            if (mi && logState.media) {
                const buf = await bufferMediaOf(sock, msg);
                if (buf) {
                    const savedPath = saveLogMedia({ isGroup, where, mi, buf });
                    if (savedPath) console.log('[LOG] Media salvata: ' + savedPath);
                }
            }
        } catch (err) { logError('log', err); }
    }

    async function processIncomingMessage(msg) {
        if (!msg?.message || !msg?.key?.remoteJid) return;
        // [v9] mesaj sters de cineva -> il salvam pentru $snipe
        const proto = unwrapMessageContent(msg.message)?.protocolMessage;
        if (proto && (proto.type === 0 || proto.type === 'REVOKE')) {
            handleRevoke(proto.key?.remoteJid || msg.key.remoteJid, proto.key?.id);
            return;
        }
        if (Object.keys(autoreactActive).length && !(msg.key.fromMe && msg.key.id && botSentMsgIds.has(msg.key.id))) {
            learnIdentities(msg);
            let fastKey = findStoreKey(autoreactActive, msg);
            if (!fastKey && msg.key.fromMe) fastKey = Object.keys(autoreactActive).find(k => isSelfJid(sock, k));
            if (fastKey) _sendRaw(msg.key.remoteJid, { react: { text: autoreactActive[fastKey], key: msg.key } }).catch(err => logError('autoreact', err));
        }
        rememberMessage(msg.key, msg.message);
        try { trackForSnipe(sock, msg); } catch (err) { logError('snipe-track', err); }
        sendToLog(msg).catch(() => {});
        learnIdentities(msg);
        // [v6] retinem pushName-ul ca sa poti tinti userii dupa username din DM
        try { if (!msg.key.fromMe) rememberName(getSenderJid(msg), msg?.pushName); } catch {}
        if (msg.key.fromMe) rememberOwnMessage(msg.key.remoteJid, msg.key);

        // ====== AUTOREACT: instant, inainte de orice alta procesare ======


        const messageText = getMessageText(msg);
        const parsedCommand = parseOwnCommand(messageText, msg.key.fromMe);
        const isVvCommand = parsedCommand?.cmd === 'vv';

        // Dupa !addnotepad..., urmatorul document .txt trimis in privat este importat.
        const senderSessionKey = senderKeys(msg)[0] || digitsOf(getSenderJid(msg)) || normalizeJid(msg.key.remoteJid);
        const uploadSession = notepadUploadSessions.get(senderSessionKey);
        const documentInfo = getDocumentInfo(msg);
        if (uploadSession && documentInfo && msg.key.fromMe) {
            const expired = Date.now() - uploadSession.createdAt > NOTEPAD_UPLOAD_TIMEOUT_MS;
            if (expired) {
                notepadUploadSessions.delete(senderSessionKey);
                await sock.sendMessage(msg.key.remoteJid, { text: '[X] Sesiunea de upload a expirat. Da din nou comanda addnotepad.' });
                return;
            }
            if (isGroupJid(msg.key.remoteJid)) {
                await sock.sendMessage(msg.key.remoteJid, { text: '[X] Trimite fisierul .txt in privat, nu in grup.' });
                return;
            }
            const isTxt = /\.txt$/i.test(documentInfo.fileName) || documentInfo.mimetype.startsWith('text/plain');
            if (!isTxt) {
                await sock.sendMessage(msg.key.remoteJid, { text: '[X] Fisier invalid. Trimite un fisier .txt.' });
                return;
            }
            if (documentInfo.fileLength > MAX_NOTEPAD_FILE_BYTES) {
                await sock.sendMessage(msg.key.remoteJid, { text: '[X] Fisierul este prea mare. Maxim 2 MB.' });
                return;
            }
            const target = NOTEPAD_TARGETS[uploadSession.type];
            if (!target) {
                notepadUploadSessions.delete(senderSessionKey);
                return;
            }
            try {
                const media = await downloadMediaMessage(msg, 'buffer', {}, { reuploadRequest: sock.updateMediaMessage.bind(sock) });
                if (!media?.length || media.length > MAX_NOTEPAD_FILE_BYTES) throw new Error('Fisier gol sau prea mare');
                const clean = normalizeNotepadText(media.toString('utf8'), target.mode);
                if (!clean) throw new Error('Fisierul nu contine text valid');
                fs.writeFileSync(target.file, clean, 'utf8');
                refreshNotepads();
                notepadUploadSessions.delete(senderSessionKey);
                const count = uploadSession.type === 'group' ? groupNames.length : loadNotepad(target.file).length;
                await sock.sendMessage(msg.key.remoteJid, { text: `[OK] Notepad ${uploadSession.type} importat: ${count} intrari.` });
            } catch (error) {
                logError(`notepad-upload:${uploadSession.type}`, error);
                    await sock.sendMessage(msg.key.remoteJid, { text: '[X] Nu am putut importa fisierul. Verifica sa fie .txt (UTF-8) si trimite-l din nou.' }).catch(() => {});
            }
            return;
        }

        // ====== SALVARE POZE ȘI VIEW-ONCE ======
        // Nu înlocuim ultima poză cu un mesaj care are doar caption-ul ".vv".
        const mediaInfo = extractMediaMessage(msg.message);
        if (mediaInfo && msg.key.id && !isVvCommand) {
            const key = msg.key.id;
            viewOnceCache[key] = {
                key: { ...msg.key },
                message: mediaInfo.message,
                type: mediaInfo.type,
                isViewOnce: mediaInfo.isViewOnce,
                timestamp: Date.now()
            };
            lastMediaByChat[msg.key.remoteJid] = key;

            // retinem doar ultimele 50
            const keys = Object.keys(viewOnceCache);
            if (keys.length > 50) {
                const sorted = keys.sort((a, b) => viewOnceCache[a].timestamp - viewOnceCache[b].timestamp);
                delete viewOnceCache[sorted[0]];
            }
        }

        // ====== COMENZI: EXCLUSIV mesajele trimise de contul conectat ======
        const isOwner = isOwnerMessage(msg, sock);
        const isGroup = isGroupJid(msg.key.remoteJid);
        // [v23] DOAR mesajele tale declanseaza comenzi; mesajele altora sunt ignorate chiar daca au prefix.
        const canRunCommands = Boolean(msg.key.fromMe);
        if (GROUP_DEBUG && isGroup) {
            console.log(`[grup] ${msg.key.remoteJid} fromMe=${!!msg.key.fromMe} sender=${getSenderJid(msg)} text="${messageText}" canRun=${canRunCommands}`);
        }
        if (isGroup && !parsedCommand && !groupMetaCache.get(msg.key.remoteJid)) {
            try {
                const meta = await withTimeout(sock.groupMetadata(msg.key.remoteJid), 15000, 'metadata grup');
                groupMetaCache.set(msg.key.remoteJid, meta);
                learnFromGroupMeta(meta);
            } catch {}
        }
        if (canRunCommands && parsedCommand) {
            const { cmd, args, prefix } = parsedCommand;
            // Nu stergem comenzile ignorate in cooldown sau raspunsurile esuate.
            if (!cmd.startsWith('stop') && commandOnCooldown(cmd)) {
                await sock.sendMessage(msg.key.remoteJid, { text: '[!] Comanda este in cooldown. Asteapta cateva secunde si incearca din nou.' });
                return;
            }
            const context = { active: true, originChat: msg.key.remoteJid, responseSent: false };
            let commandFailed = false;
            try {
                await commandContext.run(context, async () => {
                    if (cmd === 'vv') await handleViewOnceCommand(msg);
                    else await handleCommand(sock, msg, cmd, args, prefix);
                });
            } catch (error) {
                commandFailed = true;
                console.error('[cmd:' + cmd + '] Raspuns esuat; comanda nu a fost stearsa:', error?.message || error);
            } finally {
                context.active = false;
                if (!commandFailed && context.responseSent) await deleteCommandMessage(sock, msg);
            }
            return;
        }

        // ====== AUTO-RESPONSES LA MESAJELE ALTORA ======
        if (!isOwner && (messageText || msg.message)) {
            const chatId = msg.key.remoteJid;
            const sender = getSenderJid(msg);
            // [v16] raspundem la ORICE trimite targetul: text, vocal, poza, video,
            // sticker, document, locatie etc. Pentru comenzile care au nevoie de
            // text (mock/reverse/copy) folosim textContent (gol la media pura).
            const textContent = messageText;
            const mediaKind = describeMessage(msg)?.kind || 'Text';
            const content = messageText || (mediaKind === 'Text' ? '' : `[${mediaKind.toLowerCase()}]`);
            if (!sender) return;
            const now = Date.now();
            // [v13] legam identitatea celui care scrie (lid <-> numar) inainte de a
            // compara cu targetii setati din alt chat.
            await learnLidMapping(sock, sender, chatId, msg?.key?.participantAlt, msg?.key?.participantPn);

            // autoreact este tratat instant, la intrarea mesajului (vezi mai sus)

            // AFK
            if (afkMode && textContent.includes('@' + sock.user?.id?.split('@')[0]) && now - (afkLastReply.get(chatId) || 0) >= AFK_COOLDOWN_MS) {
                afkLastReply.set(chatId, now);
                const replies = [`sefu doarme iti scrie el mai tarziu (${afkReason || 'AFK'})`, `sefu e in vacanta iti raspunde el mai tarziu (${afkReason || 'AFK'})`];
                await sock.sendMessage(chatId, { text: replies[Math.floor(Math.random() * replies.length)] }).catch(() => {});
            }

            // AFK check
            if (afkCheckMode && textContent.toLowerCase().includes('afkcheck') && content.includes('@' + sock.user?.id?.split('@')[0])) {
                if (afkCheckInterval) clearInterval(afkCheckInterval);
                afkCheckIndex = 0;
                afkCheckInterval = setInterval(async () => {
                    if (!afkCheckMode) { clearInterval(afkCheckInterval); afkCheckInterval = null; return; }
                    const phrase = afkCheckPhrases[afkCheckIndex++ % afkCheckPhrases.length];
                    await sock.sendMessage(chatId, { text: phrase }).catch(() => {});
                }, AFKCHECK_INTERVAL_MS);
            }

            // CUSTOM REPLY
            const customKey = findStoreKey(customReplyState, msg);
            if (customKey) {
                const state = customReplyState[customKey];
                const text = state.text;
                if (!text) return;
                if (now - (state.lastAt || 0) < ECHO_COOLDOWN_MS) return;
                state.lastAt = now;
                const cycle = state.cycle || 1;
                try {
                    if (cycle === 1) {
                        await sock.sendMessage(chatId, { text: text, mentions: [sender] }, { quoted: msg });
                    } else if (cycle === 2) {
                        await sock.sendMessage(chatId, { text: text, mentions: [sender] });
                    } else if (cycle === 3) {
                        await sock.sendMessage(chatId, { text: `@${sender.split('@')[0]} ${text}`, mentions: [sender] });
                    } else {
                        await sock.sendMessage(chatId, { text: text });
                    }
                } catch {}
                state.cycle = (cycle % 4) + 1;
                return;
            }

            // MOCK
            // REVERSE (global pe chat sau pe user)
            const reverseKey = findStoreKey(reverseTargets, msg);
            if (textContent.trim() && (reverseKey || reverseMode || reverseChats[chatId])) {
                const rKey = reverseKey || chatId;
                const lastRev = reverseLastTime[rKey] || 0;
                if (now - lastRev >= ECHO_COOLDOWN_MS) {
                    reverseLastTime[rKey] = now;
                    const reversed = [...textContent].reverse().join('');
                    await sock.sendMessage(chatId, { text: reversed, mentions: [sender] }).catch(err => logError('reverse', err));
                }
            }

            const mockKey = findStoreKey(mockTargets, msg);
            if (mockKey && textContent.trim()) {
                const last = mockLastTime[mockKey] || 0;
                if (now - last >= ECHO_COOLDOWN_MS) {
                    mockLastTime[mockKey] = now;
                    const mocked = textContent.split('').map((c, i) => i % 2 === 0 ? c.toLowerCase() : c.toUpperCase()).join('');
                    await sock.sendMessage(chatId, { text: mocked, mentions: [sender] }).catch(() => {});
                }
                return;
            }

            // COPYMSG
            const copyKey = findStoreKey(copyTargets, msg);
            if (copyKey && textContent.trim()) {
                const last = copyLastTime[copyKey] || 0;
                if (now - last >= ECHO_COOLDOWN_MS) {
                    copyLastTime[copyKey] = now;
                    await sock.sendMessage(chatId, { text: textContent, mentions: [sender] }).catch(() => {});
                }
                return;
            }

            // REPLY
            const replyKey = replyState.running ? findListEntry(replyState.targets, msg) : null;
            if (replyKey) {
                const last = replyState.lastReplyTime[replyKey] || 0;
                if (now - last < REPLY_COOLDOWN_MS) return;
                replyState.lastReplyTime[replyKey] = now;
                const effDelay = replyState.replyDelays[replyKey] !== undefined ? replyState.replyDelays[replyKey] : replyDelay;
                if (effDelay > 0) await sleep(effDelay * 1000);
                if (!replyState.running || !replyState.targets.includes(replyKey)) return;
                if (!replyWords.length) return;
                if (replyState.lineIndex >= replyWords.length) replyState.lineIndex = 0;
                const line = replyWords[replyState.lineIndex++];
                if (!line) return;
                try {
                    if (replyState.cycle === 1) {
                        // reply la mesajul lui + ping
                        await sock.sendMessage(chatId, { text: `@${sender.split('@')[0]} ${line}`, mentions: [sender] }, { quoted: msg });
                    } else {
                        // mesaj simplu
                        await sock.sendMessage(chatId, { text: line });
                    }
                } catch (error) {
                    logError('reply:send', error);
                    return;
                }
                replyState.cycle = (replyState.cycle % 2) + 1;
                return;
            }

            // AI REPLY
            const aiKey = aiState.running ? findListEntry(aiState.targets, msg) : null;
            if (aiKey) {
                const last = aiState.lastReplyTime[aiKey] || 0;
                if (now - last < AI_COOLDOWN_MS) return;
                aiState.lastReplyTime[aiKey] = now;
                if (replyDelay > 0) await sleep(replyDelay * 1000);
                if (!aiState.running) return;
                if (!aiState.history[aiKey]) aiState.history[aiKey] = [];
                aiState.history[aiKey].push({ role: 'user', content: content || '[mesaj media]' });
                if (aiState.history[aiKey].length > 20) aiState.history[aiKey].shift();
                const reply = await askGemini(content || '[mesaj media]', aiState.history[aiKey]);
                if (!reply || !aiState.running) return;
                aiState.history[aiKey].push({ role: 'assistant', content: reply });
                try {
                    if (aiState.cycle === 1) {
                        await sock.sendMessage(chatId, { text: reply, mentions: [sender] }, { quoted: msg });
                    } else if (aiState.cycle === 2) {
                        await sock.sendMessage(chatId, { text: `@${sender.split('@')[0]} ${reply}`, mentions: [sender] });
                    } else {
                        await sock.sendMessage(chatId, { text: reply });
                    }
                } catch {}
                aiState.cycle = (aiState.cycle % 3) + 1;
                return;
            }

            // BEEFER
            if (beeferState.running && beeferState.target === sender) {
                // se face prin interval
            }
        }

    }

    // ========== FUNCTIA DE PROCESARE COMENZI ==========
    async function handleCommand(sock, msg, cmd, args, prefix) {
        const originChat = msg.key.remoteJid;
        const NO_OVERRIDE = [...DATA_COMMANDS, 'setgroup', 'unsetgroup', 'voice', 'blockcall', 'unblockcall'];
        // din privat, dupa =setgroup, comenzile se aplica direct in grupul tinta
        const chatId = (!isGroupJid(originChat) && commandGroupOverride && !NO_OVERRIDE.includes(cmd))
            ? commandGroupOverride
            : originChat;
        // [v6] parseUserFromMention foloseste asta ca sa caute useri dupa nume
        // in grupul tinta cand comanda e data din DM
        const context = commandContext.getStore();
        if (context) context.targetChat = isGroupJid(chatId) ? chatId : (commandGroupOverride || null);
        // [v19] target implicit cand comanda vine dintr-un DM: interlocutorul
        if (context) context.dmPartner = (!isGroupJid(originChat) && !isGroupJid(chatId) && !isSelfJid(sock, originChat))
            ? normalizeJid(originChat) : null;
        if (isGroupJid(chatId) && !groupMetaCache.get(chatId)) {
            try {
                const meta = await withTimeout(sock.groupMetadata(chatId), 15000, 'metadata comanda');
                groupMetaCache.set(chatId, meta);
                learnFromGroupMeta(meta);
            } catch {}
        }

        // -------- GRUP TINTA (comenzi pentru grup, date din privat) --------
        if (cmd === 'groups') {
            try {
                const all = await sock.groupFetchAllParticipating();
                const entries = Object.values(all || {});
                if (!entries.length) { await sock.sendMessage(originChat, { text: 'Nu sunt grupuri.' }); return; }
                const lines = entries.slice(0, 60).map((g, i) => `${i + 1}. ${g.subject}\n   ${g.id}`);
                await sock.sendMessage(originChat, { text: `*GRUPURI (${entries.length})*\n${lines.join('\n')}\n\nSeteaza cu ${prefix}setgroup nume sau id` });
            } catch (err) {
                logError('groups', err);
                await sock.sendMessage(originChat, { text: '[!] Nu am putut lista grupurile.' });
            }
            return;
        }
        if (cmd === 'setgroup') {
            if (!args.length) {
                await sock.sendMessage(originChat, { text: `Foloseste: ${prefix}setgroup [nume grup / id]\nCurent: ${commandGroupOverride || 'niciunul'}` });
                return;
            }
            const query = args.join(' ').trim();
            let jid = null;
            if (/@g\.us$/i.test(query)) jid = query;
            else if (/^\d{10,}$/.test(query)) jid = `${query}@g.us`;
            else {
                try {
                    const all = await sock.groupFetchAllParticipating();
                    const hit = Object.values(all || {}).find(g => String(g.subject || '').toLowerCase().includes(query.toLowerCase()));
                    if (hit) jid = hit.id;
                } catch (err) { logError('setgroup', err); }
            }
            if (!jid) { await sock.sendMessage(originChat, { text: '[!] Grup negasit. Vezi lista cu ' + prefix + 'groups' }); return; }
            commandGroupOverride = jid;
            try {
                const meta = await sock.groupMetadata(jid);
                groupMetaCache.set(jid, meta);
                learnFromGroupMeta(meta);
                await sock.sendMessage(originChat, { text: `[OK] Comenzile din privat se aplica in grupul: ${meta.subject}\n${jid}\nOpreste cu ${prefix}unsetgroup` });
            } catch {
                await sock.sendMessage(originChat, { text: `[OK] Grup tinta setat: ${jid}` });
            }
            return;
        }
        if (cmd === 'unsetgroup') {
            commandGroupOverride = null;
            await sock.sendMessage(originChat, { text: '[OK] Grup tinta anulat. Comenzile revin la chatul curent.' });
            return;
        }

        // [v13] diagnostic: arata ce JID a fost rezolvat si ce identitati sunt legate
        if (cmd === 'whois' || cmd === 'check' || cmd === 'info') {
            if (!args.length && !getCurrentDmPartner() && !getQuotedContext(msg.message)) { await sock.sendMessage(chatId, { text: `Foloseste: ${prefix}whois @user / numar` }); return; }
            const jid = await resolveTarget(args.join(' '), msg, sock);
            if (!jid) { await sock.sendMessage(chatId, { text: 'Nu am putut rezolva targetul. Trimite numarul complet, de ex: ' + prefix + 'whois +40 712 345 678' }); return; }
            let exists = '?';
            try {
                const res = await sock.onWhatsApp(digitsOf(jid));
                exists = (res || []).some(r => r?.exists !== false) ? 'da' : 'nu';
            } catch {}
            const lines = [
                `JID: ${jid}`,
                `Are WhatsApp: ${exists}`,
                `Identitati legate: ${idKeys(jid).join(', ') || '-'}`,
                `In lista reply: ${replyState.targets.some(t => t === jid) ? 'da' : 'nu'}`,
                `Notepad reply: ${replyWords.length} linii`
            ];
            await sock.sendMessage(chatId, { text: lines.join('\n') });
            return;
        }
        if (cmd === 'help' || cmd === 'list' || cmd === 'cmds' || cmd === 'commands') {
            if (HELP_DELAY_MS > 0) await sleep(HELP_DELAY_MS);
            await sock.sendMessage(originChat, { text: getHelp(args[0]) });
            return;
        }

        if (cmd === 'blockcall' || cmd === 'unblockcall') {
            if (cmd === 'blockcall' && typeof sock.rejectCall !== 'function') {
                await sock.sendMessage(originChat, { text: '[!] Biblioteca Baileys instalata nu permite respingerea apelurilor. Actualizeaz-o local.' }); return;
            }
            if (cmd === 'unblockcall' && args.join(' ').toLowerCase() === 'all') {
                const old = [...blockedCalls]; blockedCalls.clear();
                try { saveBlockedCalls(); } catch (error) { for (const j of old) blockedCalls.add(j); throw error; }
                return;
            }
            const jid = await resolveTarget(args.join(' '), msg, sock);
            if (!jid || isSelfJid(sock, jid) || isGroupJid(jid)) {
                await sock.sendMessage(originChat, { text: '[!] Specifica un utilizator: ~blockcall +40... sau ruleaza ~blockcall in privat.' }); return;
            }
            const old = [...blockedCalls];
            if (cmd === 'blockcall') blockedCalls.add(toPhoneJid(jid));
            else for (const target of blockedCalls) if (jidsMatch(target, jid)) blockedCalls.delete(target);
            try { saveBlockedCalls(); } catch (error) { blockedCalls.clear(); for (const j of old) blockedCalls.add(j); throw error; }
            return;
        }
        if (cmd === 'listblockcall') {
            await sock.sendMessage(originChat, { text: [...blockedCalls].join('\n') || 'Niciun numar cu apeluri respinse.' }); return;
        }
        if (cmd === 'dms') {
            const query = args.join(' ').trim().toLowerCase();
            const contacts = [...nameCache].filter(([name, jid]) => !isGroupJid(jid) && (!query || name.includes(query)));
            const seen = new Set();
            const lines = contacts.filter(([, jid]) => { if (seen.has(jid)) return false; seen.add(jid); return true; }).slice(0, 80).map(([name, jid]) => name + ' — ' + toPhoneJid(jid));
            await sock.sendMessage(originChat, { text: lines.join('\n') || 'Nu am contacte cunoscute pentru aceasta cautare. Trimite numarul complet sau asteapta sincronizarea contactelor.' }); return;
        }
        if (cmd === 'ping') { await sock.sendMessage(originChat, { text: 'Conexiune: ' + (socketIsOpen(sock) ? 'deschisa' : 'inchisa') + ' | uptime: ' + uptime() }); return; }
        if (cmd === 'calc') {
            try { await sock.sendMessage(originChat, { text: String(calculate(args.join(' '))) }); }
            catch (error) { await sock.sendMessage(originChat, { text: '[!] ' + error.message + '. Exemplu: ~calc (2+3)*4' }); }
            return;
        }
        if (cmd === 'choose') {
            const choices = args.join(' ').split('|').map(x => x.trim()).filter(Boolean);
            await sock.sendMessage(originChat, { text: choices.length >= 2 ? choices[Math.floor(Math.random()*choices.length)] : '[!] Foloseste: ~choose a | b' }); return;
        }
        if (cmd === 'dice') {
            const max = args.length ? Number(args[0]) : 6;
            await sock.sendMessage(originChat, { text: Number.isInteger(max) && max >= 1 && max <= 100 ? String(1+Math.floor(Math.random()*max)) : '[!] Foloseste: ~dice [1-100]' }); return;
        }
        if (cmd === 'coinflip') { await sock.sendMessage(originChat, { text: Math.random()<0.5 ? 'Cap' : 'Pajura' }); return; }
        if (cmd === '8ball') {
            const choices = ['Da.', 'Nu.', 'Probabil.', 'Mai intreaba o data.'];
            await sock.sendMessage(originChat, { text: args.length ? choices[Math.floor(Math.random()*choices.length)] : '[!] Foloseste: ~8ball intrebare' }); return;
        }


        // -------- COMENZI GENERALE --------
        if (cmd === 'uptime') {
            await sock.sendMessage(chatId, { text: `Uptime: ${uptime()}` });
            return;
        }

        if (cmd === 'delay') {
            if (!args.length || isNaN(parseFloat(args[0]))) {
                await sock.sendMessage(chatId, { text: `Foloseste: ${prefix}delay [secunde]` });
                return;
            }
            globalDelay = Math.min(3600, Math.max(MIN_REPEAT_DELAY, parseFloat(args[0])));
            await sock.sendMessage(chatId, { text: `[OK] Delay repeat setat la ${globalDelay}s${parseFloat(args[0]) < MIN_REPEAT_DELAY ? ` (minim ${MIN_REPEAT_DELAY}s)` : ''}` });
            return;
        }

        if (cmd === 'delayspiced') {
            if (!args.length || isNaN(parseFloat(args[0]))) {
                await sock.sendMessage(chatId, { text: `Foloseste: ${prefix}delayspiced [sec] | minim recomandat: ${MIN_SPAM_DELAY}s | curent: ${spamDelay}s` });
                return;
            }
            const val = parseFloat(args[0]);
            if (val < MIN_SPAM_DELAY) {
                await sock.sendMessage(chatId, { text: `[!] Minim ${MIN_SPAM_DELAY}s pentru spam! Sub aceasta valoare risc ban WhatsApp. Folosit ${MIN_SPAM_DELAY}s.` });
                spamDelay = MIN_SPAM_DELAY;
            } else if (val > 3600) {
                await sock.sendMessage(chatId, { text: `Foloseste: ${prefix}delayspiced [10-300]` });
                return;
            } else {
                spamDelay = val;
            }
            await sock.sendMessage(chatId, { text: `[OK] Delay spam setat la ${spamDelay}s` });
            return;
        }

        // -------- STATUS (doar vizual) --------
        if (cmd === 'status') {
            const st = args[0]?.toLowerCase();
            const valid = ['online', 'idle', 'dnd', 'invisible'];
            if (!st || !valid.includes(st)) {
                await sock.sendMessage(chatId, { text: `Status disponibile: ${valid.join(', ')}` });
                return;
            }
            await sock.sendMessage(chatId, { text: `* Status setat (vizual) la ${st}` });
            return;
        }

        // -------- WEATHER --------
        if (cmd === 'loc' || cmd === 'location' || cmd === 'loclive') {
            let raw = args.join(' ').trim();
            if (!raw) { await sock.sendMessage(chatId, { text: '-# Foloseste: loc <coordonate / adresa> [durata] ex: loc Parc Plumbuita Colentina 15 min' }); return; }
            let secs = 3600; let target = chatId; let groupName = '';
            const re = /\[?\s*(\d+(?:[.,]\d+)?)\s*(s|sec|secunde|m|min|minute|h|ore|ora|oră)\s*\]?(?=\s|$)/gi;
            let dm, last = null; while ((dm = re.exec(raw))) last = dm;
            if (last) {
                const n = parseFloat(last[1].replace(',', '.')); const u = last[2].toLowerCase();
                secs = Math.round(u.startsWith('s') ? n : (u.startsWith('h') || u.startsWith('or')) ? n * 3600 : n * 60);
                groupName = raw.slice(last.index + last[0].length).trim();
                raw = raw.slice(0, last.index).trim();
            }
            if (groupName) {
                try {
                    const all = Object.values(await sock.groupFetchAllParticipating());
                    const q = groupName.toLowerCase();
                    const g = all.find(x => (x.subject || '').toLowerCase() === q) || all.find(x => (x.subject || '').toLowerCase().includes(q));
                    if (!g) { await sock.sendMessage(chatId, { text: '-# Grup negasit: ' + groupName }); return; }
                    target = g.id;
                } catch (e) { await sock.sendMessage(chatId, { text: '-# Eroare grupuri: ' + e.message }); return; }
            }
            secs = Math.max(60, Math.min(secs, 8 * 3600));
            let lat, lng, name = raw;
            const parseCoords = (s) => {
                const t = s.trim();
                // DMS: 44°26'53.3"N 26°07'16.0"E
                const dms = t.match(/^(\d{1,3})\s*°\s*(\d{1,2})\s*['’′]\s*(\d{1,2}(?:[.,]\d+)?)\s*(?:"|''|”|″)?\s*([NS])\s*[,;\s]+(\d{1,3})\s*°\s*(\d{1,2})\s*['’′]\s*(\d{1,2}(?:[.,]\d+)?)\s*(?:"|''|”|″)?\s*([EWV])$/i);
                if (dms) {
                    let a = +dms[1] + +dms[2] / 60 + parseFloat(dms[3].replace(',', '.')) / 3600;
                    let b = +dms[5] + +dms[6] / 60 + parseFloat(dms[7].replace(',', '.')) / 3600;
                    if (dms[4].toUpperCase() === 'S') a = -a;
                    if (['W', 'V'].includes(dms[8].toUpperCase())) b = -b;
                    if (Math.abs(a) <= 90 && Math.abs(b) <= 180) return [a, b];
                }
                // Decimal cu ° si N/S/E/W/V (ex: 44,44815° N, 26,12112° E) sau simplu (44.44815, 26.12112 / 44,44815 26,12112)
                const dec = t.match(/^(-?\d{1,3}(?:[.,]\d+)?)\s*°?\s*([NS])?\s*(?:[,;]\s*|\s+)(-?\d{1,3}(?:[.,]\d+)?)\s*°?\s*([EWV])?$/i);
                if (dec) {
                    let a = parseFloat(dec[1].replace(',', '.'));
                    let b = parseFloat(dec[3].replace(',', '.'));
                    if (dec[2] && dec[2].toUpperCase() === 'S') a = -Math.abs(a);
                    if (dec[4] && ['W', 'V'].includes(dec[4].toUpperCase())) b = -Math.abs(b);
                    if (!Number.isNaN(a) && !Number.isNaN(b) && Math.abs(a) <= 90 && Math.abs(b) <= 180) return [a, b];
                }
                return null;
            };
            const geocode = async (q) => {
                try {
                    const r = await axios.get('https://nominatim.openstreetmap.org/search', {
                        params: { q, format: 'json', limit: 1 },
                        headers: { 'User-Agent': 'knull-bot/1.0 (whatsapp-loc)', 'Accept-Language': 'ro,en' },
                        timeout: 10000
                    });
                    if (r.data?.[0]) return { lat: parseFloat(r.data[0].lat), lng: parseFloat(r.data[0].lon) };
                } catch {}
                try {
                    const r2 = await axios.get('https://photon.komoot.io/api/', {
                        params: { q, limit: 1 },
                        headers: { 'User-Agent': 'knull-bot/1.0' },
                        timeout: 10000
                    });
                    const f = r2.data?.features?.[0];
                    if (f?.geometry?.coordinates?.length >= 2) {
                        return { lat: parseFloat(f.geometry.coordinates[1]), lng: parseFloat(f.geometry.coordinates[0]) };
                    }
                } catch {}
                return null;
            };
            const parsed = parseCoords(raw);
            try {
                if (parsed) { lat = parsed[0]; lng = parsed[1]; name = ''; }
                else {
                    let found = await geocode(raw);
                    if (!found && !last) {
                        const trail = raw.match(/^(.+?)\s+(\d{1,3})$/);
                        if (trail) {
                            found = await geocode(trail[1].trim());
                            if (found) {
                                name = trail[1].trim();
                                secs = Math.max(60, Math.min(parseInt(trail[2], 10) * 60, 8 * 3600));
                            }
                        }
                    }
                    if (!found) { await sock.sendMessage(chatId, { text: '-# Locatie negasita' }); return; }
                    lat = found.lat; lng = found.lng;
                }
                // Adresa reala pentru textul de sub harta
                let address = '';
                try {
                    const rv = await axios.get('https://nominatim.openstreetmap.org/reverse', {
                        params: { lat, lon: lng, format: 'json', zoom: 18 },
                        headers: { 'User-Agent': 'knull-bot/1.0 (whatsapp-loc)', 'Accept-Language': 'ro,en' },
                        timeout: 8000
                    });
                    address = String(rv.data?.display_name || '').slice(0, 200);
                } catch {}
                const label = name || (address ? address.split(',')[0] : '');
                const tryLive = cmd === 'loclive' || process.env.LOC_LIVE === '1';
                // JID-urile @lid (identitate legata) inghit mesajele fara eroare —
                // le rezolvam la JID-ul real cu numarul de telefon.
                if (target.endsWith('@lid')) {
                    try {
                        const pn = await sock.signalRepository?.lidMapping?.getPNForLID(target);
                        if (pn) {
                            target = jidNormalizedUser(pn);
                            console.log('[loc] LID rezolvat la ' + target);
                        } else {
                            console.error('[loc] LID fara mapare cunoscuta: ' + target);
                        }
                    } catch (e) { console.error('[loc] eroare rezolvare LID:', e?.message || e); }
                }
                console.log(`[loc] trimit locatie: lat=${lat} lng=${lng} target=${target} live=${tryLive}`);
                const sendPin = async () => {
                    try {
                        await sock.sendMessage(target, { location: {
                            degreesLatitude: lat, degreesLongitude: lng,
                            name: label || undefined, address: address || undefined
                        } });
                        console.log('[loc] pin trimis OK');
                        return true;
                    } catch (e) {
                        console.error('[loc] EROARE pin:', e?.message || e);
                        await sock.sendMessage(chatId, { text: '-# Eroare trimitere pin: ' + (e?.message || e) }).catch(() => {});
                        return false;
                    }
                };
                if (tryLive) {
                    // Locatie LIVE (cardul cu "Se distribuie") — doua metode, pin doar daca ambele pica.
                    const livePayload = {
                        degreesLatitude: lat, degreesLongitude: lng,
                        accuracyInMeters: 10, speedInMps: 0, degreesClockwiseFromMagneticNorth: 0,
                        caption: label || '', sequenceNumber: Date.now(), timeOffset: secs,
                        jpegThumbnail: null
                    };
                    let liveErr = null;
                    try {
                        await sock.sendMessage(target, { liveLocationMessage: livePayload });
                        console.log('[loc] live trimisa prin sendMessage');
                    } catch (e) {
                        liveErr = e?.message || String(e);
                        console.error('[loc] sendMessage live a esuat:', liveErr);
                        try {
                            const waMsg = generateWAMessageFromContent(target, proto.Message.fromObject({
                                liveLocationMessage: livePayload
                            }), { userJid: sock.user?.id });
                            await sock.relayMessage(target, waMsg.message, { messageId: waMsg.key.id });
                            console.log('[loc] live trimisa prin relayMessage');
                            liveErr = null;
                        } catch (e2) {
                            liveErr = e2?.message || String(e2);
                            console.error('[loc] relayMessage live a esuat:', liveErr);
                        }
                    }
                    if (liveErr) {
                        await sock.sendMessage(chatId, { text: '-# Live refuzata de WhatsApp: ' + liveErr + ' — trimit pin normal.' }).catch(() => {});
                        await sendPin();
                    } else {
                        console.log('[loc] verifica pe telefon: daca apare ca pin, WhatsApp a convertit live-ul (limitare dispozitiv conectat).');
                    }
                } else {
                    await sendPin();
                }
                if (target !== chatId) await sock.sendMessage(chatId, { text: '-# Locatie trimisa in ' + groupName });
            } catch (err) {
                console.error('[loc] error:', err?.message || err);
                await sock.sendMessage(chatId, { text: '-# Eroare loc: ' + (err?.message || err) }).catch(() => {});
            }
            return;
        }

        if (cmd === 'weather') {
            if (!args.length) {
                await sock.sendMessage(chatId, { text: `Foloseste: ${prefix}weather [oras]` });
                return;
            }
            const location = args.join(' ');
            try {
                const r = await axios.get(`https://wttr.in/${encodeURIComponent(location)}?format=j1`, { timeout: 10000 });
                const d = r.data;
                const current = d.current_condition?.[0];
                if (!current) { await sock.sendMessage(chatId, { text: 'Locatie negasita' }); return; }
                const temp = current.temp_C;
                const feels = current.FeelsLikeC;
                const desc = current.weatherDesc?.[0]?.value || '';
                const humidity = current.humidity;
                const wind = current.windspeedKmph;
                const nearest = d.nearest_area?.[0];
                const city = nearest?.areaName?.[0]?.value || location;
                const country = nearest?.country?.[0]?.value || '';
                await sock.sendMessage(chatId, {
                    text: `**${city}${country ? ', ' + country : ''}** - ${desc}\n${temp} gradeC (simte ca ${feels} gradeC) | Umiditate: ${humidity}% | Vant: ${wind} km/h`
                });
            } catch (err) {
                await sock.sendMessage(chatId, { text: `Eroare: ${err.message}` });
            }
            return;
        }

        // -------- PIC (genereaza imagine cu text) --------
        if (cmd === 'pic') {
            if (!args.length) {
                await sock.sendMessage(chatId, { text: `Foloseste: ${prefix}pic [text]` });
                return;
            }
            const customText = args.join(' ');
            try {
                const image = await getPicBuffer(customText);
                // doar poza, fara text/caption
                await sock.sendMessage(chatId, { image });
            } catch (err) {
                logError('pic', err);
                await sock.sendMessage(chatId, { text: '[!] Nu am putut genera imaginea. Încearcă din nou.' });
            }
            return;
        }

        // -------- TTS --------
        if (cmd === 'tts') {
            if (!args.length) {
                await sock.sendMessage(chatId, { text: `Foloseste: ${prefix}tts [text]` });
                return;
            }
            try {
                const audio = await getTtsBuffer(args.join(' '));
                await sock.sendMessage(chatId, { audio, mimetype: 'audio/mpeg', ptt: true });
            } catch (err) {
                logError('tts', err);
                await sock.sendMessage(chatId, { text: '[!] Nu am putut genera audio-ul. Încearcă un text mai scurt.' });
            }
            return;
        }

        if (cmd === 'voice') {
            const ctx = getQuotedContext(msg.message);
            const quotedMsg = getQuotedVoiceMessage(sock, msg, ctx);
            const attached = getVoiceSource(msg.message);
            const quotedAudio = ctx?.quotedMessage ? getVoiceSource(ctx.quotedMessage) : null;
            const source = attached || quotedAudio;
            if (!source) {
                await sock.sendMessage(originChat, { text: `Attach an MP3/audio file or reply to a voice note. Usage: ${prefix}voice [group name/id or user]` });
                return;
            }
            let destination;
            try {
                destination = await resolveVoiceDestination(args.join(' '), msg, sock, originChat);
            } catch (error) {
                logError('voice:target', error);
            }
            if (!destination) {
                await sock.sendMessage(originChat, { text: '[!] Group or DM not found. Use the exact group name, group JID, group number from $groups, phone number, or DM name.' });
                return;
            }
            try {
                const sourceMessage = attached
                    ? { key: msg.key, message: attached.message }
                    : { key: quotedMsg.key, message: quotedAudio.message };
                const input = await downloadMediaMessage(sourceMessage, 'buffer', {}, { reuploadRequest: sock.updateMediaMessage.bind(sock) });
                if (!input?.length) throw new Error('The audio file is empty or unavailable');
                const canReuse = source.ptt && /ogg|opus/i.test(source.mimetype);
                const voice = await prepareVoiceNote(input, canReuse);
                const payload = {
                    audio: voice.audio,
                    mimetype: 'audio/ogg; codecs=opus',
                    ptt: true,
                    seconds: voice.seconds,
                    waveform: voice.waveform
                };
                const sendOptions = quotedMsg && jidsMatch(destination, originChat) ? { quoted: quotedMsg } : undefined;
                const sent = await sock.sendMessage(destination, payload, sendOptions);
                if (!sent) throw new Error('WhatsApp did not confirm the voice note');
            } catch (error) {
                logError('voice', error);
                await sock.sendMessage(originChat, { text: `[!] Voice note failed: ${error?.message || 'unknown error'}` }).catch(() => {});
            }
            return;
        }

        // -------- AVATAR (poza de profil) --------
        if (cmd === 'avatar' || cmd === 'av') {
            let jid = normalizeJid(sock.user?.id) || PHONE_NUMBER + '@s.whatsapp.net';
            const quotedP = getQuotedContext(msg.message)?.participant;
            if (!args.length && quotedP) jid = toPhoneJid(quotedP);
            if (args.length) {
                const parsed = await resolveTarget(args.join(' '), msg, sock, { noFallback: true });
                if (!parsed) { await sock.sendMessage(chatId, { text: '[!] Nu am gasit utilizatorul. Trimite numarul complet.' }); return; }
                jid = parsed;
            }
            const pp = await fetchProfilePicture(sock, jid);
            if (pp) {
                await sock.sendMessage(chatId, { image: { url: pp } });
            } else {
                await sock.sendMessage(chatId, { text: 'Nu am putut obtine poza de profil (utilizatorul o are ascunsa sau nu am acces).' });
            }
            return;
        }

        // -------- SNIPE --------
        if (cmd === 'snipe') {
            const count = Math.min(Math.max(parseInt(args[0], 10) || 1, 1), SNIPE_MAX_PER_CHAT);
            const list = snipeCache.get(chatId) || [];
            if (!list.length) {
                await sock.sendMessage(chatId, { text: '[X] Niciun mesaj sters in acest chat (de cand ruleaza botul).' });
                return;
            }
            for (const entry of list.slice(0, count)) {
                await sock.sendMessage(chatId, { text: buildSnipeText(entry) });
                if (entry.media && entry.mediaInfo) {
                    const mi = entry.mediaInfo;
                    const payload = { [mi.field]: entry.media };
                    if (mi.field === 'audio') { payload.mimetype = mi.mimetype; payload.ptt = !!mi.ptt; }
                    else if (mi.field === 'document') { payload.mimetype = mi.mimetype; payload.fileName = mi.fileName; }
                    else if (mi.field === 'video') payload.mimetype = mi.mimetype;
                    await sock.sendMessage(chatId, payload).catch(err => logError('snipe-media', err));
                }
            }
            return;
        }

        // -------- LOGGING (grouplog / dmslog) - invizibil in chat, doar terminal --------
        if (cmd === 'grouplog' || cmd === 'grouplogs') {
            logState.group = !logState.group;
            console.log(`[LOG] Grouplog ${logState.group ? 'PORNIT' : 'OPRIT'} (terminal only)`);
            return;
        }
        if (cmd === 'stopgrouplog') {
            logState.group = false;
            console.log('[LOG] Grouplog oprit (terminal only)');
            return;
        }
        if (cmd === 'dmslog' || cmd === 'dmlog' || cmd === 'dmslogs') {
            logState.dms = !logState.dms;
            console.log(`[LOG] Dmslog ${logState.dms ? 'PORNIT' : 'OPRIT'} (terminal only)`);
            return;
        }
        if (cmd === 'stopdmslog' || cmd === 'stopdmlog') {
            logState.dms = false;
            console.log('[LOG] Dmslog oprit (terminal only)');
            return;
        }
        if (cmd === 'logmedia') {
            logState.media = !logState.media;
            console.log(`[LOG] Media in log: ${logState.media ? 'DA' : 'NU'}`);
            return;
        }
        if (cmd === 'logs' || cmd === 'logstatus') {
            console.log(`[LOG] Status: Grupuri=${logState.group ? 'ON' : 'OFF'} | DM-uri=${logState.dms ? 'ON' : 'OFF'} | Media=${logState.media ? 'ON' : 'OFF'}`);
            return;
        }
        if (cmd === 'stoplogs' || cmd === 'clearlogs') {
            logState.group = false; logState.dms = false;
            console.log('[LOG] Toate logurile oprite (terminal only)');
            return;
        }

        // -------- P (sterge mesaje proprii) --------
        if (cmd === 'p') {
            if (!args.length || isNaN(parseFloat(args[0])) || parseFloat(args[0]) < 1) {
                await sock.sendMessage(chatId, { text: `Foloseste: ${prefix}p [nr] (1-100)` });
                return;
            }
            const count = Math.min(parseFloat(args[0]), 100);
            const list = ownMessages[chatId] || [];
            if (!list.length) {
                await sock.sendMessage(chatId, { text: '[!] Nu am mesaje proprii memorate in acest chat.' });
                return;
            }
            const toDelete = list.slice(-count).reverse();
            let deleted = 0;
            for (const key of toDelete) {
                try {
                    await sock.sendMessage(chatId, { delete: key });
                    deleted++;
                    await sleep(350);
                } catch (err) {
                    logError('p', err);
                }
            }
            const ids = new Set(toDelete.map(k => k.id));
            ownMessages[chatId] = list.filter(k => !ids.has(k.id));
            if (deleted < toDelete.length) {
                await sock.sendMessage(chatId, { text: `[OK] Sterse ${deleted}/${toDelete.length} mesaje (restul sunt prea vechi).` });
            }
            return;
        }

        // -------- AFK --------
        if (cmd === 'afk') {
            afkMode = !afkMode;
            afkReason = args.join(' ') || '';
            await sock.sendMessage(chatId, { text: `AFK ${afkMode ? 'activat' : 'dezactivat'}${afkReason ? ` (${afkReason})` : ''}` });
            return;
        }
        if (cmd === 'afkcheck') {
            afkCheckMode = !afkCheckMode;
            if (!afkCheckMode && afkCheckInterval) { clearInterval(afkCheckInterval); afkCheckInterval = null; }
            await sock.sendMessage(chatId, { text: `AFK Check ${afkCheckMode ? 'activat' : 'dezactivat'}` });
            return;
        }

        // -------- REVERSE / MENTION --------
        if (cmd === 'reverse') {
            const target = args.length ? await resolveTarget(args[0], msg, sock) : null;
            if (target) {
                reverseTargets[target] = true;
                await sock.sendMessage(chatId, { text: `[OK] Reverse activat pentru ${target.split('@')[0]}` });
                return;
            }
            reverseChats[chatId] = !reverseChats[chatId];
            if (!reverseChats[chatId]) delete reverseChats[chatId];
            await sock.sendMessage(chatId, { text: `Reverse ${reverseChats[chatId] ? 'activat' : 'dezactivat'} in acest chat` });
            return;
        }
        if (cmd === 'stopreverse') {
            const target = args.length ? await resolveTarget(args[0], msg, sock) : null;
            if (target) {
                delete reverseTargets[target];
                delete reverseLastTime[target];
                await sock.sendMessage(chatId, { text: `[OK] Reverse oprit pentru ${target.split('@')[0]}` });
                return;
            }
            reverseMode = false;
            for (const k of Object.keys(reverseTargets)) delete reverseTargets[k];
            for (const k of Object.keys(reverseChats)) delete reverseChats[k];
            await sock.sendMessage(chatId, { text: 'Reverse dezactivat complet' });
            return;
        }
        if (cmd === 'mention') {
            if (!args.length && !getCurrentDmPartner() && !getQuotedContext(msg.message)?.participant && !getMentionedJids(msg).length) {
                await sock.sendMessage(chatId, { text: `Mention target: ${mentionTarget || 'niciunul'}` });
                return;
            }
            const parsed = await resolveTarget(args.join(' '), msg, sock);
            if (!parsed) { await sock.sendMessage(chatId, { text: '[!] Nu am putut rezolva utilizatorul. Foloseste un numar complet, o mentiune sau un mesaj citat.' }); return; }
            mentionTarget = parsed;
            await sock.sendMessage(chatId, { text: `Mention activat: ${parsed.split('@')[0]}` });
            return;
        }
        if (cmd === 'stopmention') {
            mentionTarget = null;
            await sock.sendMessage(chatId, { text: 'Mention dezactivat' });
            return;
        }

        // -------- REPLY / STOPREPLY --------
        if (cmd === 'reply') {
            // Resolverul accepta si mesaj citat / mentiune fara argumente text.
            // Folosim toate argumentele: un numar scris cu spatii era taiat la "+40"
            // si resolverul returna null, desi numarul complet era valid.
            const jid = await resolveTarget(args.join(' '), msg, sock);
            if (!jid) {
                await sock.sendMessage(chatId, { text: `Nu am putut rezolva targetul. Exemplu: ${prefix}reply +40 712 345 678` });
                return;
            }
            if (findListIndexByJid(replyState.targets, jid) !== -1) {
                await sock.sendMessage(chatId, { text: 'Deja in lista reply' });
                return;
            }
            if (replyState.targets.length >= 10) {
                await sock.sendMessage(chatId, { text: 'Limita de 10 targeti atinsa' });
                return;
            }
            if (!replyWords.length) {
                await sock.sendMessage(chatId, { text: `[!] Reply nu a fost activat: notepad-ul este gol. In privat, scrie ${prefix}addnotepadreply textul tau, apoi repeta comanda ${prefix}reply.` });
                return;
            }
            replyState.running = true;
            replyState.targets.push(jid);
            await sock.sendMessage(chatId, { text: `Reply adaugat: ${jid.split('@')[0]} (${replyState.targets.length}/10)${replyWords.length ? '' : ' [!] notepad reply e GOL - adauga linii cu ' + prefix + 'addnotepadreply text'}` });
            return;
        }
        if (cmd === 'stopreply') {
            if (!args.length) {
                replyState.running = false;
                replyState.targets = [];
                replyState.lastReplyTime = {};
                await sock.sendMessage(chatId, { text: 'Reply oprit pentru toti' });
                return;
            }
            const jid = await resolveTarget(args.join(' '), msg, sock);
            if (!jid) { await sock.sendMessage(chatId, { text: `Nu am putut rezolva targetul. Exemplu: ${prefix}stopreply +40 712 345 678` }); return; }
            const idx = findListIndexByJid(replyState.targets, jid);
            if (idx === -1) { await sock.sendMessage(chatId, { text: `Nu e in lista (activi: ${replyState.targets.map(t => t.split('@')[0]).join(', ') || 'niciunul'})` }); return; }
            const removed = replyState.targets[idx];
            replyState.targets.splice(idx, 1);
            for (const store of [replyState.lastReplyTime, replyState.replyDelays]) {
                for (const k of Object.keys(store)) if (jidsMatch(k, removed) || jidsMatch(k, jid)) delete store[k];
            }
            if (replyState.targets.length === 0) replyState.running = false;
            await sock.sendMessage(chatId, { text: `Reply oprit pentru ${jid.split('@')[0]} (${replyState.targets.length} ramasi)` });
            return;
        }
        if (cmd === 'replydelay') {
            if (!args.length) {
                await sock.sendMessage(chatId, { text: `Foloseste: ${prefix}replydelay [sec] sau ${prefix}replydelay @user [sec] | minim recomandat: ${MIN_REPLY_DELAY}s | curent: ${replyDelay}s` });
                return;
            }
            if (args.length >= 2 && /^\d+(\.\d+)?$/.test(args[1])) {
                const jid = await resolveTarget(args[0], msg, sock);
                if (jid) {
                    const val = Math.max(parseFloat(args[1]), MIN_REPLY_DELAY);
                    replyState.replyDelays[jid] = val;
                    await sock.sendMessage(chatId, { text: `Delay reply pentru ${jid.split('@')[0]}: ${val}s${val > parseFloat(args[1]) ? ` (ridicat la minim ${MIN_REPLY_DELAY}s)` : ''}` });
                    return;
                }
            }
            if (!/^\d+(\.\d+)?$/.test(args[0])) {
                await sock.sendMessage(chatId, { text: `Foloseste: ${prefix}replydelay [sec]` });
                return;
            }
            const val = Math.max(parseFloat(args[0]), MIN_REPLY_DELAY);
            replyDelay = val;
            await sock.sendMessage(chatId, { text: `Delay reply global: ${replyDelay}s${val > parseFloat(args[0]) ? ` (ridicat la minim ${MIN_REPLY_DELAY}s)` : ''}` });
            return;
        }

        // -------- CUSTOMREPLY / STOPCUSTOMREPLY / LISTCUSTOMREPLY --------
        if (cmd === 'customreply' || cmd === 'customspam') {
            if (args.length < (getCurrentDmPartner() ? 1 : 2)) {
                await sock.sendMessage(chatId, { text: `Foloseste: ${prefix}customreply @user text (din DM: ${prefix}customreply text)` });
                return;
            }
            const isAll = isGroupJid(chatId) && /^@?(all|everyone|toti|todos)$/i.test(args[0] || '');
            const picked = isAll ? { jid: 'all', rest: args.slice(1) } : await pickTargetAndRest(args, msg, sock, 1);
            const jid = picked.jid;
            if (!jid) { await sock.sendMessage(chatId, { text: 'Nu am putut rezolva targetul' }); return; }
            const text = picked.rest.join(' ');
            repeatState.all = isAll;
            customReplyState[jid] = { text, cycle: 1 };
            await sock.sendMessage(chatId, { text: `Customreply activat pentru ${jid.split('@')[0]}: ${text.slice(0, 50)}...` });
            return;
        }
        if (cmd === 'stopcustomreply' || cmd === 'stopcustomspam') {
            if (!args.length) {
                await sock.sendMessage(chatId, { text: `Foloseste: ${prefix}stopcustomreply @user` });
                return;
            }
            const jid = await resolveTarget(args.join(' '), msg, sock);
            if (!jid) { await sock.sendMessage(chatId, { text: 'Nu am putut rezolva targetul' }); return; }
            const crKey = findStoreKeyByJid(customReplyState, jid);
            if (!crKey) {
                await sock.sendMessage(chatId, { text: 'Nu este activ pentru acest user' });
                return;
            }
            delete customReplyState[crKey];
            await sock.sendMessage(chatId, { text: `Customreply oprit pentru ${jid.split('@')[0]}` });
            return;
        }
        if (cmd === 'listcustomreply' || cmd === 'listcustomspam') {
            const keys = Object.keys(customReplyState);
            if (!keys.length) { await sock.sendMessage(chatId, { text: 'Niciun customreply activ' }); return; }
            const lines = keys.map(j => `${j.split('@')[0]}: ${customReplyState[j].text.slice(0, 60)}`);
            await sock.sendMessage(chatId, { text: 'CUSTOMREPLY ACTIV:\n' + lines.join('\n') });
            return;
        }

        // -------- REAI / STOPREAI --------
        if (cmd === 'reai') {
            if (!args.length && !getCurrentDmPartner() && !getQuotedContext(msg.message)?.participant && !getMentionedJids(msg).length) {
                await sock.sendMessage(chatId, { text: `Foloseste: ${prefix}reai @user` });
                return;
            }
            const jid = await resolveTarget(args.join(' '), msg, sock);
            if (!jid) { await sock.sendMessage(chatId, { text: '[!] Nu am putut rezolva utilizatorul. Foloseste un numar complet, o mentiune sau un mesaj citat.' }); return; }
            if (findListIndexByJid(aiState.targets, jid) !== -1) {
                await sock.sendMessage(chatId, { text: 'Deja in lista AI' });
                return;
            }
            if (aiState.targets.length >= 10) {
                await sock.sendMessage(chatId, { text: 'Limita de 10 targeti' });
                return;
            }
            aiState.running = true;
            aiState.targets.push(jid);
            if (!aiState.history[jid]) aiState.history[jid] = [];
            await sock.sendMessage(chatId, { text: `AI reply activat: ${jid.split('@')[0]} (${aiState.targets.length}/10)` });
            return;
        }
        if (cmd === 'stopreai') {
            if (!args.length) {
                aiState.running = false;
                aiState.targets = [];
                aiState.history = {};
                await sock.sendMessage(chatId, { text: 'AI reply oprit pentru toti' });
                return;
            }
            const jid = await resolveTarget(args.join(' '), msg, sock);
            if (!jid) { await sock.sendMessage(chatId, { text: 'Nu am putut rezolva targetul' }); return; }
            const idx = findListIndexByJid(aiState.targets, jid);
            if (idx === -1) { await sock.sendMessage(chatId, { text: 'Nu e in lista' }); return; }
            const removedAi = aiState.targets[idx];
            aiState.targets.splice(idx, 1);
            for (const store of [aiState.history, aiState.lastReplyTime]) {
                for (const k of Object.keys(store || {})) if (jidsMatch(k, removedAi) || jidsMatch(k, jid)) delete store[k];
            }
            if (aiState.targets.length === 0) aiState.running = false;
            await sock.sendMessage(chatId, { text: `AI reply oprit pentru ${jid.split('@')[0]}` });
            return;
        }

        // -------- START SPICED / STOP SPICED --------
        if (cmd === 'spam' || cmd === 'startspam' || (cmd === 'start' && args[0] === 'spiced')) {
            // [v18] pornire ca la reply: $spam 40712345678 / $spam +40 712 345 678 / $spam @user
            // (forma veche "$start spiced @user" merge in continuare)
            const rawArgs = (cmd === 'start') ? args.slice(1) : args;
            if (!rawArgs.length && !getCurrentDmPartner()) {
                await sock.sendMessage(chatId, { text: `Foloseste: ${prefix}spam @user / +40 712 345 678` });
                return;
            }
            const jid = await resolveTarget(rawArgs.join(' '), msg, sock);
            if (!jid) {
                await sock.sendMessage(chatId, { text: `Nu am putut rezolva targetul. Exemplu: ${prefix}spam +40 712 345 678` });
                return;
            }
            if (spamState.running) {
                await sock.sendMessage(chatId, { text: 'Spam deja activ' });
                return;
            }
            if (!spamPhrases.length) {
                await sock.sendMessage(chatId, { text: `Notepad spam gol, foloseste ${prefix}addnotepadspam` });
                return;
            }
            spamState.running = true;
            spamState.type = 'spiced';
            spamState.target = jid;
            spamState.chatId = chatId;
            spamState.phraseIndex = 0;
            startSpamLoop(sock);
            await sock.sendMessage(chatId, { text: `Spam pornit pentru ${jid.split('@')[0]} (delay ${spamDelay}s)` });
            return;
        }
        if (cmd === 'stopspam' || (cmd === 'stop' && args[0] === 'spiced')) {
            if (!spamState.running) {
                await sock.sendMessage(chatId, { text: 'Spam nu ruleaza' });
                return;
            }
            spamState.running = false;
            spamState.type = null;
            spamState.target = null;
            spamState.chatId = null;
            spamState.phraseIndex = 0;
            if (spamState.interval) { clearTimeout(spamState.interval); spamState.interval = null; }
            await sock.sendMessage(chatId, { text: 'Spam oprit' });
            return;
        }

        // -------- STARTREPEAT / STOPREPEAT --------
        if (cmd === 'startrepeat') {
            if (args.length < (getCurrentDmPartner() ? 1 : 2)) {
                await sock.sendMessage(chatId, { text: `Foloseste: ${prefix}startrepeat @user text (din DM: ${prefix}startrepeat text)` });
                return;
            }
            const picked = await pickTargetAndRest(args, msg, sock, 1);
            const jid = picked.jid;
            if (!jid) { await sock.sendMessage(chatId, { text: 'Nu am putut rezolva targetul' }); return; }
            const text = picked.rest.join(' ');
            if (!text.trim()) { await sock.sendMessage(chatId, { text: 'Textul nu poate fi gol' }); return; }
            if (repeatState.running) {
                await sock.sendMessage(chatId, { text: 'Repeat deja activ' });
                return;
            }
            repeatState.running = true;
            repeatState.target = jid;
            repeatState.chatId = chatId;
            repeatState.text = text;
            startRepeatLoop(sock);
            return;
        }
        if (cmd === 'stoprepeat') {
            if (!repeatState.running) {
                await sock.sendMessage(chatId, { text: 'Repeat nu e activ' });
                return;
            }
            repeatState.running = false;
            repeatState.target = null;
            repeatState.chatId = null;
            repeatState.text = '';
            if (repeatState.interval) { clearTimeout(repeatState.interval); repeatState.interval = null; }
            await sock.sendMessage(chatId, { text: 'Repeat oprit' });
            return;
        }

        // -------- AUTOBEEFER / STOPAUTOBEEFER / DELAYATBF --------
        if (cmd === 'autobeefer') {
            if (!args.length && !getCurrentDmPartner() && !getQuotedContext(msg.message)?.participant && !getMentionedJids(msg).length) {
                await sock.sendMessage(chatId, { text: `Foloseste: ${prefix}autobeefer @user` });
                return;
            }
            const jid = await resolveTarget(args.join(' '), msg, sock);
            if (!jid) { await sock.sendMessage(chatId, { text: '[!] Nu am putut rezolva utilizatorul. Foloseste un numar complet, o mentiune sau un mesaj citat.' }); return; }
            if (beeferState.running) {
                await sock.sendMessage(chatId, { text: 'Autobeefer deja activ' });
                return;
            }
            if (!beefPhrases.length) {
                await sock.sendMessage(chatId, { text: `Notepad beef gol, foloseste ${prefix}addnotepadbeef` });
                return;
            }
            beeferState.running = true;
            beeferState.target = jid;
            beeferState.chatId = chatId;
            beeferState.index = 0;
            startBeeferLoop(sock);
            await sock.sendMessage(chatId, { text: `Autobeefer pornit pentru ${jid.split('@')[0]} (delay ${beeferState.delay}s)` });
            return;
        }
        if (cmd === 'stopautobeefer') {
            if (!beeferState.running) {
                await sock.sendMessage(chatId, { text: 'Autobeefer nu ruleaza' });
                return;
            }
            beeferState.running = false;
            beeferState.target = null;
            beeferState.chatId = null;
            beeferState.index = 0;
            if (beeferState.interval) { clearTimeout(beeferState.interval); beeferState.interval = null; }
            await sock.sendMessage(chatId, { text: 'Autobeefer oprit' });
            return;
        }
        if (cmd === 'delayatbf') {
            if (!args.length || isNaN(parseFloat(args[0]))) {
                await sock.sendMessage(chatId, { text: `Delay curent beef: ${beeferState.delay || MIN_BEEF_DELAY}s | minim recomandat: ${MIN_BEEF_DELAY}s` });
                return;
            }
            const val = parseFloat(args[0]);
            if (val < MIN_BEEF_DELAY) {
                await sock.sendMessage(chatId, { text: `[!] Minim ${MIN_BEEF_DELAY}s pentru beef! Setat la ${MIN_BEEF_DELAY}s.` });
                beeferState.delay = MIN_BEEF_DELAY;
            } else if (val > 3600) {
                await sock.sendMessage(chatId, { text: `Foloseste: ${prefix}delayatbf [${MIN_BEEF_DELAY}-300]` });
                return;
            } else {
                beeferState.delay = val;
            }
            await sock.sendMessage(chatId, { text: `Delay autobeefer setat la ${beeferState.delay}s` });
            return;
        }

        // -------- MOCK / STOPMOCK --------
        if (cmd === 'mock') {
            if (!args.length && !getCurrentDmPartner() && !getQuotedContext(msg.message)?.participant && !getMentionedJids(msg).length) {
                await sock.sendMessage(chatId, { text: `Foloseste: ${prefix}mock @user` });
                return;
            }
            const jid = await resolveTarget(args.join(' '), msg, sock);
            if (!jid) { await sock.sendMessage(chatId, { text: '[!] Nu am putut rezolva utilizatorul. Foloseste un numar complet, o mentiune sau un mesaj citat.' }); return; }
            if (mockTargets[jid]) {
                await sock.sendMessage(chatId, { text: 'Mock deja activ' });
                return;
            }
            mockTargets[jid] = true;
            await sock.sendMessage(chatId, { text: `Mock activat: ${jid.split('@')[0]}` });
            return;
        }
        if (cmd === 'stopmock') {
            if (!args.length) {
                const keys = Object.keys(mockTargets);
                if (!keys.length) { await sock.sendMessage(chatId, { text: 'Niciun mock activ' }); return; }
                for (const k of keys) { delete mockTargets[k]; delete mockLastTime[k]; }
                await sock.sendMessage(chatId, { text: `Mock oprit pentru toti (${keys.length})` });
                return;
            }
            const jid = await resolveTarget(args.join(' '), msg, sock);
            if (!jid) { await sock.sendMessage(chatId, { text: 'Nu am putut rezolva targetul' }); return; }
            const mockKey = findStoreKeyByJid(mockTargets, jid);
            if (!mockKey) { await sock.sendMessage(chatId, { text: 'Mock nu era activ' }); return; }
            delete mockTargets[mockKey];
            delete mockLastTime[mockKey];
            await sock.sendMessage(chatId, { text: `Mock oprit: ${jid.split('@')[0]}` });
            return;
        }

        // -------- COPYMSG / STOPCOPY --------
        if (cmd === 'copymsg') {
            if (!args.length && !getCurrentDmPartner() && !getQuotedContext(msg.message)?.participant && !getMentionedJids(msg).length) {
                await sock.sendMessage(chatId, { text: `Foloseste: ${prefix}copymsg @user` });
                return;
            }
            const jid = await resolveTarget(args.join(' '), msg, sock);
            if (!jid) { await sock.sendMessage(chatId, { text: '[!] Nu am putut rezolva utilizatorul. Foloseste un numar complet, o mentiune sau un mesaj citat.' }); return; }
            if (copyTargets[jid]) {
                await sock.sendMessage(chatId, { text: 'Copymsg deja activ' });
                return;
            }
            copyTargets[jid] = true;
            await sock.sendMessage(chatId, { text: `Copymsg activat: ${jid.split('@')[0]}` });
            return;
        }
        if (cmd === 'stopcopy') {
            if (!args.length) {
                const keys = Object.keys(copyTargets);
                if (!keys.length) { await sock.sendMessage(chatId, { text: 'Niciun copymsg activ' }); return; }
                for (const k of keys) { delete copyTargets[k]; delete copyLastTime[k]; }
                await sock.sendMessage(chatId, { text: `Copymsg oprit pentru toti (${keys.length})` });
                return;
            }
            const jid = await resolveTarget(args.join(' '), msg, sock);
            if (!jid) { await sock.sendMessage(chatId, { text: 'Nu am putut rezolva targetul' }); return; }
            const copyKey = findStoreKeyByJid(copyTargets, jid);
            if (!copyKey) { await sock.sendMessage(chatId, { text: 'Copymsg nu era activ' }); return; }
            delete copyTargets[copyKey];
            delete copyLastTime[copyKey];
            await sock.sendMessage(chatId, { text: `Copymsg oprit: ${jid.split('@')[0]}` });
            return;
        }

        // -------- AUTOREACT / STOPAUTOREACT --------
        if (cmd === 'autoreact') {
            if (args.length < (getCurrentDmPartner() ? 1 : 2)) {
                await sock.sendMessage(chatId, { text: `Foloseste: ${prefix}autoreact @user emoji (din DM: ${prefix}autoreact emoji)` });
                return;
            }
            const picked = await pickTargetAndRest(args, msg, sock, 1);
            const jid = picked.jid;
            if (!jid) { await sock.sendMessage(chatId, { text: 'Nu am putut rezolva targetul' }); return; }
            const emoji = picked.rest[0];
            autoreactActive[jid] = emoji;
            await sock.sendMessage(chatId, { text: `Autoreact ${emoji} activat pentru ${jid.split('@')[0]}` });
            return;
        }
        if (cmd === 'stopautoreact') {
            if (!args.length && !getCurrentDmPartner()) {
                await sock.sendMessage(chatId, { text: `Foloseste: ${prefix}stopautoreact @user` });
                return;
            }
            const jid = await resolveTarget(args.join(' '), msg, sock);
            if (!jid) { await sock.sendMessage(chatId, { text: 'Nu am putut rezolva targetul' }); return; }
            const arKey = findStoreKeyByJid(autoreactActive, jid);
            if (arKey) {
                delete autoreactActive[arKey];
                await sock.sendMessage(chatId, { text: `Autoreact oprit pentru ${jid.split('@')[0]}` });
            } else {
                await sock.sendMessage(chatId, { text: 'Autoreact nu era activ' });
            }
            return;
        }

        // -------- TYPING FAKE --------
        if (cmd === 'typingfake' || cmd === 'typing') {
            const targetChat = args[0] || chatId;
            if (typingFakeIntervals.has(targetChat)) {
                await sock.sendMessage(chatId, { text: `Typing fake deja activ pe ${targetChat}` });
                return;
            }
            await sock.sendPresenceUpdate('composing', targetChat);
            const iv = setInterval(async () => {
                if (!typingFakeIntervals.has(targetChat)) { clearInterval(iv); return; }
                await sock.sendPresenceUpdate('composing', targetChat).catch(() => {});
            }, 8000);
            typingFakeIntervals.set(targetChat, iv);
            await sock.sendMessage(chatId, { text: `Typing fake activat pe ${targetChat}` });
            return;
        }
        if (cmd === 'stoptypingfake' || cmd === 'stoptyping') {
            if (!args.length) {
                await sock.sendMessage(chatId, { text: `Foloseste: ${prefix}stoptypingfake [chatID/all]` });
                return;
            }
            if (args[0] === 'all') {
                let count = typingFakeIntervals.size;
                for (const [, iv] of typingFakeIntervals) clearInterval(iv);
                typingFakeIntervals.clear();
                await sock.sendMessage(chatId, { text: `Typing fake oprit pe toate (${count} canale)` });
            } else {
                const targetChat = args[0];
                if (!typingFakeIntervals.has(targetChat)) {
                    await sock.sendMessage(chatId, { text: 'Typing fake nu e activ pe acest chat' });
                    return;
                }
                clearInterval(typingFakeIntervals.get(targetChat));
                typingFakeIntervals.delete(targetChat);
                await sock.sendMessage(chatId, { text: `Typing fake oprit pe ${targetChat}` });
            }
            return;
        }

        // -------- GC (creare grup) --------
        if (cmd === 'gc') {
            if (args.length < 3) {
                await sock.sendMessage(chatId, { text: `Foloseste: ${prefix}gc [id1] [id2] ... [NumeGrup] [nr]\nEx: ${prefix}gc 123 456 789 ${DEFAULT_GROUP_NAME} 3` });
                return;
            }
            const lastArg = args[args.length - 1];
            const count = /^\d{1,3}$/.test(lastArg) ? Math.min(parseInt(lastArg), 25) : 1;
            const nameEndIdx = /^\d{1,3}$/.test(lastArg) ? args.length - 2 : args.length - 1;
            const ids = [];
            const nameParts = [];
            for (let i = 0; i <= nameEndIdx; i++) {
                if (/^\d+$/.test(args[i])) ids.push(args[i] + '@s.whatsapp.net');
                else nameParts.push(args[i]);
            }
            if (!ids.length) {
                await sock.sendMessage(chatId, { text: 'Niciun ID valid' });
                return;
            }
            const groupName = nameParts.join(' ') || 'Group';
            await sock.sendMessage(chatId, { text: `Creare ${count} grup${count > 1 ? 'uri' : ''} cu ${ids.length} membri...` });
            let created = 0, failed = 0;
            for (let i = 1; i <= count; i++) {
                try {
                    const name = count > 1 ? `${groupName} ${i}` : groupName;
                    const group = await sock.groupCreate(name, ids);
                    created++;
                } catch (e) {
                    failed++;
                    logError('gc', e);
                }
                if (i < count) await sleep(GC_CREATE_GAP_MS);
            }
            await sock.sendMessage(chatId, { text: `${created}/${count} grupuri create${failed ? ` (${failed} esuate)` : ''}` });
            return;
        }

        // -------- GROUPNAME / STOPGROUPNAME / ADDNOTEPADGROUP / LIST / CLEAR --------
        if (cmd === 'addnotepadgroup') {
            const senderSessionKey = senderKeys(msg)[0] || digitsOf(getSenderJid(msg)) || normalizeJid(chatId);
            if (isGroupJid(chatId)) {
                await sock.sendMessage(chatId, { text: '[X] Da comanda in privat, apoi trimite fisierul .txt.' });
                return;
            }
            notepadUploadSessions.set(senderSessionKey, { type: 'group', createdAt: Date.now() });
            await sock.sendMessage(chatId, { text: '[OK] Trimite acum fisierul .txt cu numele grupurilor. Expira in 5 minute.' });
            return;
        }
        if (cmd === 'groupname') {
            const jid = args[0] || (isGroupJid(chatId) ? chatId : '');
            if (!jid) {
                await sock.sendMessage(chatId, { text: `Foloseste: ${prefix}groupname [JID] sau ruleaza comanda direct in grup` });
                return;
            }
            const groupMeta = await sock.groupMetadata(jid).catch(() => null);
            if (!groupMeta) {
                await sock.sendMessage(chatId, { text: 'Nu este un grup valid sau nu am acces.' });
                return;
            }
            const lines = loadLines(GROUP_NOTES_FILE);
            if (!lines.length) {
                await sock.sendMessage(chatId, { text: 'Notepad grup gol. Editeaza manual group_notepad.txt' });
                return;
            }
            if (groupNameInterval) clearInterval(groupNameInterval);
            groupNameTargetJid = jid;
            groupNameIndex = 0;
            startGroupNameLoop(sock);
            await sock.sendMessage(chatId, { text: `>> Ciclare nume pornita pentru ${jid} (${lines.length} nume, 2.5s)` });
            return;
        }
        if (cmd === 'stopgroupname') {
            if (!groupNameInterval) {
                await sock.sendMessage(chatId, { text: 'Ciclarea nu ruleaza' });
                return;
            }
            clearInterval(groupNameInterval);
            groupNameInterval = null;
            groupNameTargetJid = null;
            groupNameIndex = 0;
            await sock.sendMessage(chatId, { text: 'Ciclare oprita' });
            return;
        }
        if (cmd === 'listnotepadgroup') {
            const lines = loadLines(GROUP_NOTES_FILE);
            if (!lines.length) {
                await sock.sendMessage(chatId, { text: 'Notepad gol' });
                return;
            }
            await sock.sendMessage(chatId, { text: `**Nume (${lines.length}):**\n${lines.map((l, i) => `${i+1}. ${l}`).join('\n')}` });
            return;
        }
        if (cmd === 'clearnotepadgroup') {
            fs.writeFileSync(GROUP_NOTES_FILE, '');
            await sock.sendMessage(chatId, { text: 'Notepad golit' });
            return;
        }

        // -------- NOTEPAD SPAM/REPLY/BEEF --------
        if (cmd === 'addnotepadspam' || cmd === 'addnotepadreply' || cmd === 'addnotepadbeef') {
            if (isGroupJid(chatId)) {
                await sock.sendMessage(chatId, { text: '[X] Da comanda in privat, apoi trimite fisierul .txt.' });
                return;
            }
            const type = cmd.replace('addnotepad', '');
            const target = NOTEPAD_TARGETS[type];
            const inlineText = args.join(' ').trim();
            if (inlineText && target) {
                const clean = normalizeNotepadText(inlineText, target.mode);
                fs.appendFileSync(target.file, `${fs.existsSync(target.file) && fs.statSync(target.file).size ? '\n' : ''}${clean}`, 'utf8');
                refreshNotepads();
                await sock.sendMessage(chatId, { text: `[OK] Text adaugat in notepad ${type}.` });
                return;
            }
            const senderSessionKey = senderKeys(msg)[0] || digitsOf(getSenderJid(msg)) || normalizeJid(chatId);
            notepadUploadSessions.set(senderSessionKey, { type, createdAt: Date.now() });
            await sock.sendMessage(chatId, { text: `[OK] Trimite acum fisierul .txt pentru notepad ${type}. Expira in 5 minute.` });
            return;
        }

        // -------- LISTTARGETS --------
        if (cmd === 'listtargets') {
            const lines = [];
            if (replyState.targets.length) lines.push(`REPLY (${replyState.targets.length}): ${replyState.targets.map(j => j.split('@')[0]).join(', ')}`);
            if (aiState.targets.length) lines.push(`AI REPLY (${aiState.targets.length}): ${aiState.targets.map(j => j.split('@')[0]).join(', ')}`);
            const crKeys = Object.keys(customReplyState);
            if (crKeys.length) lines.push(`CUSTOMREPLY (${crKeys.length}): ${crKeys.map(j => j.split('@')[0]).join(', ')}`);
            const mkKeys = Object.keys(mockTargets);
            if (mkKeys.length) lines.push(`MOCK (${mkKeys.length}): ${mkKeys.map(j => j.split('@')[0]).join(', ')}`);
            const cpKeys = Object.keys(copyTargets);
            if (cpKeys.length) lines.push(`COPYMSG (${cpKeys.length}): ${cpKeys.map(j => j.split('@')[0]).join(', ')}`);
            const arKeys = Object.keys(autoreactActive);
            if (arKeys.length) lines.push(`AUTOREACT (${arKeys.length}): ${arKeys.map(j => j.split('@')[0] + ' ' + autoreactActive[j]).join(', ')}`);
            if (spamState.running) lines.push(`SPAM: activ (tip: ${spamState.type || '?'})`);
            if (beeferState.running) lines.push(`AUTOBEEFER: activ`);
            if (repeatState.running) lines.push(`REPEAT: activ`);
            if (groupNameInterval) lines.push(`GROUPNAME: activ pe ${groupNameTargetJid || '?'}`);
            if (!lines.length) { await sock.sendMessage(chatId, { text: 'Niciun target activ' }); return; }
            await sock.sendMessage(chatId, { text: 'TARGETI ACTIVI:\n' + lines.join('\n') });
            return;
        }

        // -------- CLEARALL --------
        if (cmd === 'clearall') {
            replyState.running = false; replyState.targets = []; replyState.lastReplyTime = {}; replyState.replyDelays = {};
            aiState.running = false; aiState.targets = []; aiState.history = {};
            for (const k of Object.keys(customReplyState)) delete customReplyState[k];
            for (const k of Object.keys(mockTargets)) { delete mockTargets[k]; delete mockLastTime[k]; }
            for (const k of Object.keys(copyTargets)) { delete copyTargets[k]; delete copyLastTime[k]; }
            clearAllIntervals();
            spamState.running = false; spamState.target = null;
            repeatState.running = false;
            beeferState.running = false; beeferState.target = null;
            for (const k of Object.keys(autoreactActive)) delete autoreactActive[k];
            afkMode = false; afkReason = '';
            afkCheckMode = false;
            reverseMode = false; mentionTarget = null;
            for (const k of Object.keys(reverseTargets)) delete reverseTargets[k];
            for (const k of Object.keys(reverseChats)) delete reverseChats[k];
            commandGroupOverride = null;
            await sock.sendMessage(chatId, { text: 'CLEARALL - toate automatizarile oprite' });
            return;
        }

        // -------- DACA NU SE POTRIVESTE NICI UNA --------
        await sock.sendMessage(chatId, { text: `[X] Comanda necunoscuta: ${prefix}${cmd}\nFoloseste ${prefix}help pentru lista.` });
    }

    console.log(`${SCRIPT_NAME}: conectare in curs; QR-ul apare numai daca este necesar.`);
}

// ========== LINE INTERFACE (pentru comenzi manuale) ==========
// v21: pe unele hosturi stdin nu exista -> createInterface arunca si botul moare la pornire
let rl = null;
try {
    if (process.stdin && process.stdin.readable) {
        rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    }
} catch (e) { rl = null; }
if (rl) rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const parts = trimmed.split(/\s+/);
    const cmd = parts[0].toLowerCase();

    if (cmd === 'exit' || cmd === 'quit') {
        console.log('Oprire selfbot...');
        process.exit(0);
    }

    console.log(`Comanda console: ${cmd} nu este implementata.`);
});
if (rl) rl.on('error', () => {});
process.stdin?.on?.('error', () => {});

// ========== GESTIONARE ERORI GLOBALE ==========
// Previne crash-ul botului la erori neasteptate
// v28: erorile de retea/WhatsApp (timeout, conexiune inchisa) sunt normale si NU mai repornesc botul;
// doar o eroare reala reconstruieste conexiunea, maxim o data la 30s.
const BENIGN_ERR = /Timed Out|timeout|Connection Closed|Connection was lost|ECONNRESET|EPIPE|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|WebSocket was closed|rate-overlimit|Bad MAC|No sessions|not-acceptable|item-not-found|forbidden|not-authorized/i;
let lastCrashRestart = 0;
process.on('uncaughtException', (err) => {
    const text = String(err?.stack || err?.message || err);
    if (BENIGN_ERR.test(text)) { logError('uncaught:benign', err); return; }
    console.error('[uncaught-exception]', err?.message || err);
    logError('uncaught', err);
    if (Date.now() - lastCrashRestart < 30000) return;
    lastCrashRestart = Date.now();
    connected = false;
    scheduleRestart(2000, 'uncaught-exception');
});

process.on('unhandledRejection', (reason) => {
    const text = String(reason?.stack || reason?.message || reason);
    if (BENIGN_ERR.test(text)) { logError('unhandled:benign', reason); return; }
    console.error('[unhandled-rejection]', reason?.message || reason);
});

// v21: erorile de scriere pe socket nu mai omoara procesul
process.on('SIGPIPE', () => {});
process.on('warning', () => {});

// ========== START ==========
// Un singur watchdog si o singura pornire initiala; fara al doilea heartbeat concurent.
startWatchdog();
scheduleRestart(0, 'initial');