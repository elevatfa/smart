// v26 loc: rezolva JID-uri @lid la numar real (altfel WA inghit mesajul); live pe 2 metode, pin la esec.
// v22 KNULL NONSTOP — comenzi rapide, watchdog pe socket mort, reconectare instant.
// v21 KNULL ULTRA-STABLE — never dies, watchdog + soft 401 handling.
// v20 KNULL STABLE — no-prefix commands, quiet logs, reconnect-safe loops.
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

const PREFIXES = ['$', '=', '!'];
// Sterge automat mesajul cu comanda dupa ce a fost executata (ramane doar raspunsul botului).
const AUTO_DELETE_COMMANDS = process.env.AUTO_DELETE_COMMANDS !== '0';
const AUTO_DELETE_DELAY_MS = Number(process.env.AUTO_DELETE_DELAY_MS || 0);
const ALLOW_GROUP_COMMANDS = process.env.ALLOW_GROUP_COMMANDS === '1'; // implicit oprit: altii nu-ti pot folosi botul
const BOT_TITLE = 'knull';
const DEBUG_ERRORS = process.env.DEBUG_BOT === '1';
// [v17] log brut pentru fiecare mesaj primit (ca sa vezi daca WhatsApp iti mai livreaza evenimente)
const DEBUG_RAW = process.env.DEBUG_RAW === '1';
// [v17] filtrul de timp poate fi oprit complet (LIVE_FILTER=0) daca ceasul sistemului e decalat
const LIVE_FILTER = process.env.LIVE_FILTER !== '0';
const GROUP_DEBUG = process.env.DEBUG_GROUP === '1';
const QUIET_TERMINAL = process.env.QUIET_TERMINAL !== '0';
const PREFIXLESS_COMMANDS = process.env.PREFIXLESS_COMMANDS !== '0';
const SCRIPT_NAME = 'KNULL WhatsApp Selfbot';
const DATA_DIR = path.join(__dirname, 'data');
const ARHIVA_DIR = path.join(__dirname, 'arhiva');

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(ARHIVA_DIR)) fs.mkdirSync(ARHIVA_DIR, { recursive: true });

const SPAM_NOTES_FILE = path.join(DATA_DIR, 'spam_notepad.txt');
const REPLY_NOTES_FILE = path.join(DATA_DIR, 'reply_notepad.txt');
const BEEF_NOTES_FILE = path.join(DATA_DIR, 'beef_notepad.txt');
const GROUP_NOTES_FILE = path.join(DATA_DIR, 'group_notepad.txt');

// ===================== UTILS =====================
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function cleanLog(...args) { if (!QUIET_TERMINAL) console.log(...args); }

// Momentul pornirii scriptului: tot ce e mai vechi e considerat istoric si ignorat.
const BOT_START_TS = Math.floor(Date.now() / 1000);
const LIVE_GRACE_SECONDS = Number(process.env.LIVE_GRACE_SECONDS || 900);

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
            : null;
    if (!type) return null;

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
        chatId.endsWith('@g.us') ? null : chatId
    ];
    const out = new Set();
    for (const c of candidates) for (const k of idKeys(c)) out.add(k);
    return [...out];
}
function learnIdentities(msg) {
    const a = msg?.key?.participant || msg?.participant;
    const b = msg?.key?.participantAlt || msg?.key?.participantPn;
    if (a && b) linkIds(a, b);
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
    return !!da && !!db && (da === db || da.endsWith(db) || db.endsWith(da));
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
const MIN_SPAM_DELAY = 0;
const MIN_REPLY_DELAY = 0;
const MIN_BEEF_DELAY = 0;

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
        const buf = await downloadMediaMessage(msg, 'buffer', {}, { reuploadRequest: sock.updateMediaMessage });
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
    if (trackedMessages.size > TRACK_MAX) trackedMessages.delete(trackedMessages.keys().next().value);
    // media se descarca imediat, altfel dupa stergere nu mai poate fi luata
    if (entry.mediaInfo) {
        bufferMediaOf(sock, msg).then(buf => { entry.media = buf; }).catch(() => {});
    }
}

function pushSnipe(entry) {
    if (!entry) return;
    if (entry.fromMe) return; // [v10] mesajele sterse de mine nu intra in snipe
    const list = snipeCache.get(entry.chatId) || [];
    list.unshift({ ...entry, deletedAt: Date.now() });
    snipeCache.set(entry.chatId, list.slice(0, SNIPE_MAX_PER_CHAT));
}

function handleRevoke(chatId, msgId) {
    if (!msgId) return;
    const entry = trackedMessages.get(msgId);
    if (!entry) return;
    trackedMessages.delete(msgId);
    pushSnipe({ ...entry, chatId: chatId || entry.chatId });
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
let connected = false;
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

// Reporneste botul o singura data, indiferent de cate evenimente 'close' vin
function scheduleRestart(delayMs, tag = '') {
    if (startPending) { console.log('>> Restart deja programat' + (tag ? ' (' + tag + ')' : '')); return; }
    startPending = true;
    setTimeout(() => {
        startPending = false;
        startBot().catch(e => {
            logError('restart', e);
            scheduleRestart(10000, 'retry');
        });
    }, delayMs);
}

// v21 WATCHDOG: daca botul nu e conectat mai mult de 2 minute, forteaza repornirea.
function startWatchdog() {
    if (watchdogTimer) clearInterval(watchdogTimer);
    watchdogTimer = setInterval(() => {
        try {
            if (startPending) return;
            // a) deconectat prea mult
            if (!connected) {
                const since = Date.now() - (lastOpenAt || Date.now());
                if (since > 40000) {
                    console.log('[watchdog] Deconectat de ' + Math.round(since / 1000) + 's -> repornesc conexiunea.');
                    scheduleRestart(1000, 'watchdog');
                }
                return;
            }
            // b) "conectat" dar socket-ul e mort (cazul clasic: comenzile se opresc dupa 1-2 ore)
            if (!socketIsOpen(currentSock)) {
                console.log('[watchdog] Socket inchis desi eram conectati -> repornesc.');
                connected = false;
                scheduleRestart(500, 'dead-socket');
                return;
            }
            // c) niciun eveniment de la WhatsApp de mult timp -> ping activ, apoi restart
            const idle = Date.now() - lastEventAt;
            if (idle > 150000) {
                console.log('[watchdog] Niciun eveniment de ' + Math.round(idle / 1000) + 's -> verific legatura.');
                Promise.resolve()
                    .then(() => currentSock?.sendPresenceUpdate?.('available'))
                    .then(() => { markAlive(); })
                    .catch(() => {
                        console.log('[watchdog] Ping esuat -> repornesc conexiunea.');
                        connected = false;
                        scheduleRestart(500, 'idle-ping');
                    });
            }
        } catch (e) { logError('watchdog', e); }
    }, 10000);
    if (watchdogTimer.unref) watchdogTimer.unref();
}

function clearAllIntervals() {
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
 const ms=Math.max(0,Number(delayMs)||0);
 const token={}; state._loopToken=token;
 const tick=async()=>{
  if(!state.running||state._loopToken!==token){state.interval=null;return;}
  const t0=Date.now();
  try{await task();}catch(e){logError(label,e);}
  if(!state.running||state._loopToken!==token){state.interval=null;return;}
  state.interval=setTimeout(tick,Math.max(ms?0:25,ms-(Date.now()-t0)));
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
function startGroupNameLoop(sock){if(groupNameInterval)clearInterval(groupNameInterval);groupNameInterval=setInterval(async()=>{const a=loadLines(GROUP_NOTES_FILE);if(!a.length||!groupNameTargetJid)return;if(groupNameIndex>=a.length)groupNameIndex=0;try{await sock.groupUpdateSubject(groupNameTargetJid,a[groupNameIndex++]);}catch(e){logError('groupname',e);}},2500);}
function resumeAutomationLoops(sock){if(spamState.running&&spamState.target&&!spamState.interval)startSpamLoop(sock);if(repeatState.running&&repeatState.target&&repeatState.text&&!repeatState.interval)startRepeatLoop(sock);if(beeferState.running&&beeferState.target&&!beeferState.interval)startBeeferLoop(sock);if(groupNameTargetJid&&!groupNameInterval)startGroupNameLoop(sock);}

// ===================== HELP =====================
const HELP_MAIN = `# knull cmds
- **__prefix__**: 

- **spam cmds**
- **voice cmds**
- **activity cmds**
- **utility cmds**
- **count cmds**
- **reply cmds**
- **gc cmds**
- **react cmds**
- **server cmds**
- **other cmds**

- **usage: help <category> (ex: help spam)**`;
const HELP_CATS = {
 spam: `# spam category\n**spam <@user/numar>**\n**stopspam**\n**start spiced <@user/numar>**\n**stop spiced**\n**startrepeat <@user/numar> <text>**\n**stoprepeat**\n**autobeefer <@user/numar>**\n**stopautobeefer**\n**delayatbf <sec>**\n**delayspiced <sec>**\n**addnotepadspam**\n**addnotepadbeef**`,
 voice: `# voice category\n**voice [group name/id or user]**`,
 activity: `# activity category\n**status <online/idle/dnd/invisible>**\n**afk [motiv]**\n**afkcheck**`,
 utility: `# utility category\n**delay <sec>**\n**weather <oras>**\n**uptime**\n**groups**\n**setgroup <nume/id>**\n**unsetgroup**\n**whois <@user/numar>**\n**check <@user/numar>**`,
 count: `# count category\n**listtargets**\n**clearall**\n**uptime**`,
 reply: `# reply category\n**reply <@user/numar>**\n**stopreply [@user/numar]**\n**replydelay [@user/numar] <sec>**\n**customreply <@user/numar> <text>**\n**stopcustomreply <@user/numar>**\n**listcustomreply**\n**reai <@user/numar>**\n**stopreai [@user/numar]**\n**mock <@user/numar>**\n**stopmock [@user/numar]**\n**copymsg <@user/numar>**\n**stopcopy [@user/numar]**\n**reverse [@user/numar]**\n**stopreverse [@user/numar]**\n**mention <@user/numar>**\n**stopmention**\n**addnotepadreply**`,
 gc: `# gc category\n**gc <id1> <id2> <nume> [nr]**\n**groupname [JID]**\n**stopgroupname**\n**groups**\n**setgroup <nume/id>**\n**unsetgroup**\n**addnotepadgroup**\n**listnotepadgroup**\n**clearnotepadgroup**`,
 react: `# react category\n**autoreact <@user/numar> <emoji>**\n**stopautoreact <@user/numar>**`,
 server: `# server category\n**Nu exista comenzi server pe WhatsApp**`,
 other: `# other category\n**help [category]**\n**list [category]**\n**cmds [category]**\n**avatar / av [@user/numar]**\n**snipe [nr]**\n**pic <text>**\n**tts <text>**\n**p <nr>**\n**typingfake [chatID]**\n**stoptypingfake <chatID/all>**\n**grouplog / dmslog / logs / logmedia / stoplogs**`
};
const HELP_DELAY_MS = 0;
const COMMAND_OWNER = (() => {
 const map={};
 for(const block of Object.values(HELP_CATS)) for(const m of block.matchAll(/\*\*([a-z0-9_.-]+)/gi)) map[m[1].toLowerCase()]='$';
 for(const c of Object.keys(HELP_CATS)) map[c]='$';
 for(const c of ['help','list','cmds','commands','startspam','customspam','stopcustomspam','listcustomspam','av','typing','stoptyping','grouplogs','dmlog','dmslogs','stopgrouplog','stopdmslog','stopdmlog','logstatus','clearlogs']) map[c]='$';
 return map;
})();
function getHelp() {
 const seen=new Set(); const cmds=[];
 for(const block of Object.values(HELP_CATS)) for(const line of block.split('\n')){ const m=line.match(/^\*\*(.+?)\*\*$/); if(!m||/^Nu exista/i.test(m[1])) continue; const c=m[1].trim(); const k=c.split(/\s/)[0].toLowerCase(); if(['help','list','cmds'].includes(k)) continue; if(seen.has(c)) continue; seen.add(c); cmds.push(c); }
 cmds.push('.vv ()');
 const P=PREFIXES[0];
 return `*KNULL cmds*  |  prefix: *${PREFIXES.join(' ')}*\n\n`+cmds.map(c=>c.startsWith('.')?c:`${P}${c}`).join('\n')+`\n\n_${cmds.length} comenzi_`;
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

async function askGemini(prompt, history) {
    if (!GEMINI_API_KEY) return 'cheia Gemini lipseste';
    try {
        const historyText = history.slice(-20).map(h => `${h.role}: ${h.content}`).join('\n');
        const fullPrompt = `You are a brutally vulgar, unhinged rage machine. Rules: Respond ONLY in English, use heavy profanity, keep replies short (1-3 sentences), never be polite.\n\nConversation so far:\n${historyText}\nuser: ${prompt}\nassistent (rage):`;
        const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${GEMINI_API_KEY}`;
        const response = await axios.post(url, { contents: [{ parts: [{ text: fullPrompt }] }] }, { timeout: 30000 });
        return response.data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || 'shut the fuck up';
    } catch (err) { return `eroare AI: ${err.message.slice(0, 100)}`; }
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
                const res = await sock.onWhatsApp(digits);
                for (const r of (res || [])) { push(r?.jid); push(r?.lid); }
            }
        } catch {}
    }

    for (const jid of candidates) {
        for (const type of ['image', 'preview']) {
            try {
                const url = await sock.profilePictureUrl(jid, type);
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
    nameCache.set(n, j);
}
// chatul in care se aplica comanda curenta (grup tinta setat cu =setgroup)
let currentTargetChat = null;
// [v19] cand comanda e data dintr-un DM, targetul implicit e chiar
// persoana cu care vorbesti (nu mai e obligatoriu tag / numar).
let currentDmPartner = null;

function collectMetas() {
    const metas = [];
    const primary = currentTargetChat ? groupMetaCache.get(currentTargetChat) : null;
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
    return partial.length ? partial[0] : null;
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
    if (!jid && !opts.noFallback && currentDmPartner) jid = currentDmPartner;
    if (!jid) return null;
    jid = normalizeJid(jid);
    await learnLidMapping(sock, jid);
    const digits = digitsOf(jid);
    if (digits && typeof sock?.onWhatsApp === 'function') {
        try {
            const res = await sock.onWhatsApp(digits);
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
    await learnLidMapping(sock, jid);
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
    if (currentDmPartner && list.length >= minRest) {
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
async function startBot() {
    // inchidem complet conexiunea veche: doua socket-uri active = WhatsApp te da afara
    if (currentSock) {
        try { currentSock.ev.removeAllListeners(); } catch {}
        try { currentSock.ws?.close(); } catch {}
        try { currentSock.end(undefined); } catch {}
        currentSock = null;
    }
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    let version;
    try {
        const fetched = await fetchLatestBaileysVersion();
        version = fetched.version;
        console.log('[bot] Versiune WA obtinuta:', version.join('.'));
    } catch(e) {
        // fallback la versiune cunoscuta daca fetch-ul pica
        version = [2, 3000, 1015901307];
        console.log('[bot] Fetch versiune esuat, folosim fallback:', version.join('.'));
    }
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
            return cached?.message || { conversation: '' };
        },
        syncFullHistory: false,
        shouldSyncHistoryMessage: () => false, // fara history sync (spam 'sync' + blocaje la pornire)
        shouldIgnoreJid: () => false,
        browser: ['Ubuntu', 'Chrome', '126.0.6478.127'],
        // Optiuni suplimentare pentru stabilitate
        connectTimeoutMs: 60000,
        defaultQueryTimeoutMs: 25000,
        keepAliveIntervalMs: 10000,   // v22: ping foarte des = detectam imediat socket mort
        emitOwnEvents: true,
        retryRequestDelayMs: 1500,
        maxMsgRetryCount: 5,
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
        for (const u of updates) {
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
                return undefined;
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
    const MIN_GAP_MS = Number(process.env.MIN_GAP_MS || 0);       // minim intre oricare 2 mesaje
    const MIN_JID_GAP_MS = Number(process.env.MIN_JID_GAP_MS || 0);  // minim catre acelasi chat
    const MAX_QUEUE = Number(process.env.MAX_QUEUE || 80);           // peste asta, mesajele in plus se arunca
    const _jit = (ms) => ms > 0 ? ms + Math.floor(Math.random() * ms * 0.3) : 0;

    sock.sendMessage = (jid, content, options) => {
        if (_pending >= MAX_QUEUE) {
            console.error('[anti-limit] coada plina, mesaj amanat pentru', jid);
        }
        _pending++;
        const run = async () => {
            try {
                let now = Date.now();
                if (_penaltyUntil > now) await sleep(_penaltyUntil - now);
                const gap = _jit(MIN_GAP_MS) - (Date.now() - _lastSendAt);
                if (gap > 0) await sleep(gap);
                const jidGap = _jit(MIN_JID_GAP_MS) - (Date.now() - (_lastPerJid.get(jid) || 0));
                if (jidGap > 0) await sleep(jidGap);
                try {
                    const res = await _sendRaw(jid, content, options);
                    _strikes = Math.max(0, _strikes - 1);
                    return res;
                } catch (err) {
                    const m = String(err?.message || err);
                    if (/rate.?overlimit|overlimit|429|too many/i.test(m)) {
                        _strikes++;
                        const wait = Math.min(90 * 1000, 8000 * Math.pow(2, _strikes - 1));
                        _penaltyUntil = Date.now() + wait;
                        console.error(`[anti-limit] rate-overlimit -> pauza ${Math.round(wait / 1000)}s (strike ${_strikes})`);
                    }
                    if (DEBUG_ERRORS || GROUP_DEBUG) console.error('[send:esuat]', jid, m);
                    return undefined;
                } finally {
                    _lastSendAt = Date.now();
                    _lastPerJid.set(jid, _lastSendAt);
                }
            } finally {
                _pending--;
            }
        };
        const p = _chain.then(run, run);
        _chain = p.then(() => {}, () => {});
        return p;
    };

    // legam propriile identitati (numar <-> lid)
    try { linkIds(sock?.user?.id, sock?.user?.lid); } catch {}
    linkIds(PHONE_NUMBER + '@s.whatsapp.net', sock?.user?.lid);

    sock.ev.on('creds.update', (...a) => { markAlive(); return saveCreds(...a); });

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
            const qrUrl = 'https://api.qrserver.com/v1/create-qr-code/?size=300x300&data=' + encodeURIComponent(qr);
            console.log('\n========================================');
            console.log('  APASA LINK-UL DE MAI JOS PENTRU QR:');
            console.log(qrUrl);
            console.log('========================================');
            console.log('[ WhatsApp > Dispozitive conectate > Asociaza un dispozitiv ]\n');
            qrcode.generate(qr, { small: true });
        }

        if (connection === 'close') {
            connected = false;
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
                loggedOutCount++;
                console.log('[401] Delogare raportata (' + loggedOutCount + '/3). WhatsApp trimite des 401 fals.');
                if (loggedOutCount < 3) {
                    // v21: NU stergem sesiunea. Reincercam cu aceleasi credentiale.
                    scheduleRestart(4000, '401-soft');
                    return;
                }
                console.log('[STOP] 401 de 3 ori la rand. Sterg auth_info si asteapta QR nou.');
                try {
                    if (fs.existsSync(AUTH_DIR)) fs.rmSync(AUTH_DIR, { recursive: true, force: true });
                } catch (e) { logError('auth-cleanup', e); }
                loggedOutCount = 0;
                // v21: NU mai oprim procesul - repornim ca sa apara QR-ul in consola.
                scheduleRestart(5000, '401-fresh');
                return;
            }

            if (statusCode === DisconnectReason.banned) {
                console.log('[BAN] Contul a fost banat de WhatsApp. Reincerc rar (30 min).');
                // v21: procesul ramane viu, doar incetinim reincercarile
                scheduleRestart(30 * 60 * 1000, 'banned');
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

            // 500 = sesiune invalida. Stergem auth DOAR daca se repeta de 3 ori la rand.
            if (statusCode === 500 || statusCode === 503 || reason.toLowerCase().includes('stream errored')) {
                streamErrorCount++;
                console.log(`[${statusCode}] Stream error (${streamErrorCount}). Reconectam PASTRAND sesiunea.`);
                // NU stergem auth_info aici: era motivul pentru care erai delogat dupa cateva ore.
                // Doar un logout real (401) invalideaza sesiunea.
                const d = Math.min(2000 * streamErrorCount, 20000);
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
            const delay = Math.min(BASE_RECONNECT_DELAY_MS * Math.pow(2, Math.min(reconnectAttempts, 3)), 12000);
            console.log(`>> Reconectare #${reconnectAttempts} in ${delay / 1000}s...`);
            isReconnecting = false;
            scheduleRestart(delay, 'generic');

        } else if (connection === 'open') {
            // Conectat cu succes - resetam contorul de erori
            reconnectAttempts = 0;
            streamErrorCount = 0;
            isReconnecting = false;
            loggedOutCount = 0;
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

    let startTime = Date.now();

    function uptime() {
        const s = Math.floor((Date.now() - startTime) / 1000);
        const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
        return `${d}z ${h}h ${m}m ${sec}s`;
    }

    async function handleViewOnceCommand(msg) {
        const chatId = msg.key.remoteJid;
        const ctx = getQuotedContext(msg.message);

        let target = null;

        // 1) Reply direct la mesajul cu poza/video (inclusiv view-once)
        if (ctx?.quotedMessage) {
            const info = extractMediaMessage(unwrapMessageContent(ctx.quotedMessage));
            if (info) {
                target = {
                    key: {
                        remoteJid: chatId,
                        id: ctx.stanzaId,
                        fromMe: false,
                        participant: isGroupJid(chatId) ? (ctx.participant || undefined) : undefined
                    },
                    message: info.message,
                    type: info.type
                };
            }
        }

        // 2) Fallback: din cache (ultima media din chat sau id-ul citat)
        if (!target) {
            const repliedId = (ctx?.stanzaId) || getQuotedMessageId(msg.message) || lastMediaByChat[chatId];
            const cached = repliedId ? viewOnceCache[repliedId] : null;
            if (cached) target = { key: cached.key, message: cached.message, type: cached.type };
        }

        if (!target) {
            await sock.sendMessage(chatId, { text: '[!] Dă reply la poza view-once cu .vv' });
            return;
        }

        try {
            const media = await downloadMediaMessage(
                { key: target.key, message: target.message },
                'buffer',
                {},
                { reuploadRequest: sock.updateMediaMessage }
            );
            if (media && media.length) {
                // doar media, fara caption
                const output = target.type === 'video'
                    ? { video: media }
                    : { image: media };
                await sock.sendMessage(chatId, output);
            } else {
                await sock.sendMessage(chatId, { text: '[!] Nu am putut descărca media.' });
            }
        } catch (error) {
            logError('view-once', error);
            await sock.sendMessage(chatId, { text: `[!] View-once-ul nu a putut fi procesat. ${error?.message || ''}`.trim() }).catch(() => {});
        }
    }

    // ========== PROCESARE MESAJE ==========
    sock.ev.on('messaging-history.set', () => {}); // istoric ignorat complet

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
    sock.ev.on('call', async (calls) => {
        for (const c of (calls || [])) {
            try {
                if (!c || c.status === 'terminate' || c.isGroup === undefined && !c.from) continue;
                if (c.status && !['offer', 'ringing'].includes(String(c.status))) continue;
                const from = c.from || c.chatId || c.peerJid;
                if (!from) continue;
                const chatId = c.isGroup ? (c.chatId || c.groupJid || from) : from;
                const key = normalizeJid(from);
                if (Date.now() - (lastCallReply[key] || 0) < 4000) continue;
                lastCallReply[key] = Date.now();
                const kind = c.isVideo ? 'apel video' : 'apel';
                console.log(`[call] ${from} -> ${kind}`);

                // AUTOREACT nu se aplica la apeluri (nu exista mesaj de reactionat)

                // CUSTOM REPLY
                const cKey = findStoreKeyByJid(customReplyState, from);
                if (cKey && customReplyState[cKey]?.text) {
                    await sock.sendMessage(chatId, { text: customReplyState[cKey].text, mentions: [from] }).catch(() => {});
                    continue;
                }

                // REPLY
                if (replyState.running && findListIndexByJid(replyState.targets, from) !== -1) {
                    const entry = replyState.targets[findListIndexByJid(replyState.targets, from)];
                    const effDelay = replyState.replyDelays[entry] !== undefined ? replyState.replyDelays[entry] : replyDelay;
                    if (effDelay > 0) await sleep(effDelay * 1000);
                    if (!replyState.running) continue;
                    if (!replyWords.length) continue;
                    if (replyState.lineIndex >= replyWords.length) replyState.lineIndex = 0;
                    const line = replyWords[replyState.lineIndex++];
                    if (line) await sock.sendMessage(chatId, { text: line, mentions: [from] }).catch(() => {});
                    continue;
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
        try { rememberName(getSenderJid(msg), msg?.pushName); } catch {}
        if (msg.key.fromMe) rememberOwnMessage(msg.key.remoteJid, msg.key);

        // ====== AUTOREACT: instant, inainte de orice alta procesare ======


        const messageText = getMessageText(msg);
        const isVvCommand = /^\.vv$/i.test(messageText.trim());

        // Dupa !addnotepad..., urmatorul document .txt trimis in privat este importat.
        const senderSessionKey = senderKeys(msg)[0] || digitsOf(getSenderJid(msg)) || normalizeJid(msg.key.remoteJid);
        const uploadSession = notepadUploadSessions.get(senderSessionKey);
        const documentInfo = getDocumentInfo(msg);
        if (uploadSession && documentInfo) {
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
                const media = await downloadMediaMessage(msg, 'buffer', {}, { reuploadRequest: sock.updateMediaMessage });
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
                await sock.sendMessage(msg.key.remoteJid, { text: `[X] Nu am putut importa fisierul: ${error?.message || 'eroare necunoscuta'}` });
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
        const canRunCommands = isOwner;
        if (GROUP_DEBUG && isGroup) {
            console.log(`[grup] ${msg.key.remoteJid} fromMe=${!!msg.key.fromMe} sender=${getSenderJid(msg)} text="${messageText}" canRun=${canRunCommands}`);
        }
        if (isGroup && !groupMetaCache.get(msg.key.remoteJid)) {
            try {
                const meta = await sock.groupMetadata(msg.key.remoteJid);
                groupMetaCache.set(msg.key.remoteJid, meta);
                learnFromGroupMeta(meta);
            } catch {}
        }
        // ====== SINGURA COMANDA VIEW-ONCE: .vv (reply la poza/video) ======
        if (isVvCommand) {
            await handleViewOnceCommand(msg);
            return;
        }

        if (DEBUG_RAW && messageText && PREFIXES.some(p => messageText.startsWith(p)) && !canRunCommands) {
            console.log(`[cmd:blocat] nu esti recunoscut ca owner. sender=${getSenderJid(msg)} fromMe=${!!msg.key.fromMe} PHONE_NUMBER=${PHONE_NUMBER}`);
        }
        if (canRunCommands && messageText) {
            const explicitPrefix = PREFIXES.find(p => messageText.startsWith(p));
            const rawCommandText = explicitPrefix ? messageText.slice(explicitPrefix.length).trim() : messageText.trim();
            const rawParts = rawCommandText.split(/\s+/);
            const rawCommand = (rawParts[0] || '').toLowerCase();
            // Compatibilitate: comenzile proprietarului merg si fara prefix (ex. `avatar @user`).
            // Pentru ceilalti membri ai grupului prefixul ramane obligatoriu.
            const isKnownPrefixlessCommand = !explicitPrefix && PREFIXLESS_COMMANDS && isOwner && Boolean(COMMAND_OWNER[rawCommand]);
            const prefix = explicitPrefix || (isKnownPrefixlessCommand ? '' : null);
            if (prefix) {
                const commandText = rawCommandText;
                if (!commandText) return;
                const args = commandText.split(/\s+/);
                const cmd = (args.shift() || '').toLowerCase();
                // log curat: DOAR comenzile, nimic altceva
                cleanLog(`[cmd] ${isGroupJid(msg.key.remoteJid) ? 'grup' : 'privat'} ${prefix}${cmd}`);
                // ca la scriptul de Discord: stergem intai mesajul cu comanda,
                // dar DOAR daca a fost scris cu un prefix real ($ = !)
                const deleteAfterCommand = cmd === 'voice';
                if (!deleteAfterCommand && (explicitPrefix || AUTO_DELETE_COMMANDS)) deleteCommandMessage(sock, msg).catch(() => {});
                try {
                    await handleCommand(sock, msg, cmd, args, prefix);
                } catch (err) {
                    const detail = err?.message || String(err);
                    console.error(`[cmd:${cmd}] ${detail}`);
                    logError(`cmd:${cmd}`, err);
                    await sock.sendMessage(msg.key.remoteJid, {
                        text: `[!] ${prefix}${cmd} nu a putut fi executată. Verifică sintaxa cu ${prefix}help.`
                    }).catch(() => {});
                } finally {
                    if (deleteAfterCommand && (explicitPrefix || AUTO_DELETE_COMMANDS)) await deleteCommandMessage(sock, msg).catch(() => {});
                }
                return;
            }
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
            if (afkMode && textContent.includes('@' + sock.user?.id?.split('@')[0])) {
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
                }, 3000);
            }

            // CUSTOM REPLY
            const customKey = findStoreKey(customReplyState, msg);
            if (customKey) {
                const state = customReplyState[customKey];
                const text = state.text;
                if (!text) return;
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
                if (now - lastRev >= 0) {
                    reverseLastTime[rKey] = now;
                    const reversed = [...textContent].reverse().join('');
                    await sock.sendMessage(chatId, { text: reversed, mentions: [sender] }).catch(err => logError('reverse', err));
                }
            }

            const mockKey = findStoreKey(mockTargets, msg);
            if (mockKey && textContent.trim()) {
                const last = mockLastTime[mockKey] || 0;
                if (now - last >= 0) {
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
                if (now - last >= 0) {
                    copyLastTime[copyKey] = now;
                    await sock.sendMessage(chatId, { text: textContent, mentions: [sender] }).catch(() => {});
                }
                return;
            }

            // REPLY
            const replyKey = replyState.running ? findListEntry(replyState.targets, msg) : null;
            if (replyKey) {
                const last = replyState.lastReplyTime[replyKey] || 0;
                if (now - last < 150) return;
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
                } catch {}
                replyState.cycle = (replyState.cycle % 2) + 1;
                return;
            }

            // AI REPLY
            const aiKey = aiState.running ? findListEntry(aiState.targets, msg) : null;
            if (aiKey) {
                const last = aiState.lastReplyTime[aiKey] || 0;
                if (now - last < 150) return;
                aiState.lastReplyTime[aiKey] = now;
                if (replyDelay > 0) await sleep(replyDelay * 1000);
                if (!aiState.running) return;
                if (!aiState.history[aiKey]) aiState.history[aiKey] = [];
                aiState.history[aiKey].push({ role: 'user', content: content || '[mesaj media]' });
                if (aiState.history[aiKey].length > 20) aiState.history[aiKey].shift();
                const reply = await askGemini(content || '[mesaj media]', aiState.history[aiKey]);
                aiState.history[aiKey].push({ role: 'assistant', content: reply });
                if (!reply) return;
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
        const NO_OVERRIDE = ['setgroup', 'unsetgroup', 'groups', 'help', 'list', 'voice'];
        // din privat, dupa =setgroup, comenzile se aplica direct in grupul tinta
        const chatId = (!isGroupJid(originChat) && commandGroupOverride && !NO_OVERRIDE.includes(cmd))
            ? commandGroupOverride
            : originChat;
        // [v6] parseUserFromMention foloseste asta ca sa caute useri dupa nume
        // in grupul tinta cand comanda e data din DM
        currentTargetChat = isGroupJid(chatId) ? chatId : (commandGroupOverride || null);
        // [v19] target implicit cand comanda vine dintr-un DM: interlocutorul
        currentDmPartner = (!isGroupJid(originChat) && !isGroupJid(chatId) && !jidsMatch(originChat, sock?.user?.id))
            ? normalizeJid(originChat)
            : null;
        if (isGroupJid(chatId) && !groupMetaCache.get(chatId)) {
            try {
                const meta = await sock.groupMetadata(chatId);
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
        if (cmd === 'whois' || cmd === 'check') {
            if (!args.length) { await sock.sendMessage(chatId, { text: `Foloseste: ${prefix}whois @user / numar` }); return; }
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
            await sock.sendMessage(chatId, { text: getHelp(args[0]) });
            return;
        }

        // Prefixurile vechi raman compatibile; comenzile nu mai sunt impartite pe prefix.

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
            globalDelay = parseFloat(args[0]);
            await sock.sendMessage(chatId, { text: `[OK] Delay repeat setat la ${globalDelay}s` });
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
                const input = await downloadMediaMessage(sourceMessage, 'buffer', {}, { reuploadRequest: sock.updateMediaMessage });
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
            let jid = PHONE_NUMBER + '@s.whatsapp.net';
            const quotedP = getQuotedContext(msg.message)?.participant;
            if (!args.length && quotedP) jid = toPhoneJid(quotedP);
            if (args.length) {
                const parsed = await resolveTarget(args[0], msg, sock);
                if (parsed) jid = parsed;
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
            if (!args.length && !currentDmPartner) {
                await sock.sendMessage(chatId, { text: `Mention target: ${mentionTarget || 'niciunul'}` });
                return;
            }
            const parsed = await resolveTarget(args[0], msg, sock);
            if (!parsed) { return; }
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
            if (!args.length && !currentDmPartner) {
                await sock.sendMessage(chatId, { text: `Foloseste: ${prefix}reply @user / +40 712 345 678` });
                return;
            }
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
            if (args.length < (currentDmPartner ? 1 : 2)) {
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
            if (!args.length && !currentDmPartner) {
                await sock.sendMessage(chatId, { text: `Foloseste: ${prefix}reai @user` });
                return;
            }
            const jid = await resolveTarget(args[0], msg, sock);
            if (!jid) { return; }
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
            if (!rawArgs.length && !currentDmPartner) {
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
            if (args.length < (currentDmPartner ? 1 : 2)) {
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
            if (!args.length && !currentDmPartner) {
                await sock.sendMessage(chatId, { text: `Foloseste: ${prefix}autobeefer @user` });
                return;
            }
            const jid = await resolveTarget(args[0], msg, sock);
            if (!jid) { return; }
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
            if (!args.length && !currentDmPartner) {
                await sock.sendMessage(chatId, { text: `Foloseste: ${prefix}mock @user` });
                return;
            }
            const jid = await resolveTarget(args[0], msg, sock);
            if (!jid) { return; }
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
            if (!args.length && !currentDmPartner) {
                await sock.sendMessage(chatId, { text: `Foloseste: ${prefix}copymsg @user` });
                return;
            }
            const jid = await resolveTarget(args[0], msg, sock);
            if (!jid) { return; }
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
            if (args.length < (currentDmPartner ? 1 : 2)) {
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
            if (!args.length && !currentDmPartner) {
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
                await sleep(1200);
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

    console.log(`${SCRIPT_NAME} pornit. Scaneaza QR-ul pentru a te conecta.`);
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
process.on('uncaughtException', (err) => {
    logError('uncaught-exception', err);
    // Nu iesim din proces, lasam botul sa continue
});

process.on('unhandledRejection', (reason) => {
    logError('unhandled-rejection', reason);
    // Nu iesim din proces
});

// v21: erorile de scriere pe socket nu mai omoara procesul
process.on('SIGPIPE', () => {});
process.on('warning', () => {});

// v21: heartbeat care tine event-loop-ul viu si verifica conexiunea
setInterval(() => {
    try {
        if (!connected && !startPending) {
            const since = Date.now() - (lastOpenAt || 0);
            if (since > 45000) scheduleRestart(1000, 'heartbeat');
        }
    } catch {}
}, 20000);

// ========== START ==========
startWatchdog();
startBot().catch(err => {
    console.error('[FATAL]', err);
    scheduleRestart(10000, 'fatal');
});