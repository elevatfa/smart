'use strict';
const token = "";

const fs = require('node:fs/promises');
const path = require('node:path');
const PREFIX = process.env.PREFIX || '~';
const MAX_BYTES = 10 * 1024 * 1024;
const CATEGORIES = {
general: [
['help', '[category]', 'all cmds n categories.'],
['ping', '', 'check ur ping.'],
['avatar', '[@user|user_id]', 'grab an avatar.'],
],
gc: [
['renamegc', ' <name|note.txt> [delay_seconds] [--count 1-10] [--delay 10-300]', 'rename once or cycle note lines. stop: renamegc stop [group_id|all].'],
],
config: [
['delay', '', 'set all delays, in seconds.'],
['delayrepeat', '', 'set repeat delay.'],
['delaybeef', '', 'set beef delay.'],
['delayreply', '', 'set auto reply delay.'],
['delayrenamegc', '', 'set group rename delay.'],
['loops', '', 'show whats running.'],
],
notepads: [
['addnotepads', '[name.txt] + .txt attachment', 'save a note, max 10 MB.'],
['files', '', 'list ur notes.'],
],
repeat: [
['startrepeat', ' <text|name.txt> [--count 1-10] [--delay 10-300]', 'loop text or note lines.'],
['stoprepeat', '[channel_id|all]', 'kill repeat loops.'],
],
replies: [
['reply', ' <@user|user_id> <text|name.txt>', 'auto reply, max 10 msgs.'],
['stopreply', '[channel_id|all] [@user|user_id]', 'kill auto replies.'],
],
beef: [
['beef', ' <@user|user_id> <text|name.txt> [--count 1-10] [--delay 10-300]', 'loop text with a user ID, no ping.'],
['stopbeef', '[channel_id|all]', 'kill beef loops.'],
],
};
const COMMANDS = Object.values(CATEGORIES).flat().map(([name]) => name);
function buildHelp(category) {
const lines = ['s w a g', ''];
const categories = Object.keys(CATEGORIES).map(section => `-# help ${section}`);
if (!category) {
lines.push(...categories);
} else {
category = category.trim().toLowerCase();
const commands = CATEGORIES[category];
if (!commands) {
lines.push(`-# unknown category: ${category}`, ...categories);
} else {
lines.push(`-# ${category}`);
lines.push(...commands.map(([name, usage]) => `${name}${usage ? ` ${usage}` : ''}`));
}
}
lines.push('', '-# made by c2finesse & 81qv');
return lines.join('\n');
}

function tokenize(text) {
const tokens = [];
const pattern = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'|(\S+)/g;
for (const match of text.matchAll(pattern)) tokens.push(match[1]?.replace(/\\(["\\])/g, '$1') ?? match[2] ?? match[3]);
return tokens;
}
function id(value) {
const match = /^(?:<[@#]!?([0-9]{15,22})>|([0-9]{15,22}))$/.exec(value || '');
if (!match) throw new Error('need a valid ID or mention.');
return match[1] || match[2];
}
function filename(value) {
if (!/^[\p{L}\p{N}_ .-]{1,100}\.txt$/iu.test(value || '') || value.includes('..')) {
throw new Error('bad filename. try lines.txt, no folders.');
}
return value;
}
function options(args, defaultDelay = 10) {
const text = []; let count = 5; let delay = defaultDelay;
for (let i = 0; i < args.length; i++) {
if (args[i] === '--count' || args[i] === '--delay') {
const flag = args[i], value = Number(args[++i]);
if (!Number.isInteger(value) || (flag === '--count' ? value < 1 || value > 10 : value < 10 || value > 300)) {
throw new Error('count: 1-10. delay: 10-300s.');
}
if (flag === '--count') count = value; else delay = value;
} else text.push(args[i]);
}
return { text, count, delay };
}
function createApp(client, directory = path.join(__dirname, 'data')) {
const loops = new Map(), replies = new Map();
const delays = { repeat: 10, beef: 10, reply: 10, renamegc: 10 };
const send = (channel, content) => channel.send({ content: String(content).slice(0, 1900), allowedMentions: { parse: [], repliedUser: false } });
async function payload(words) {
if (!words.length) throw new Error('need text or a note.');
if (words.length === 1 && words[0].toLowerCase().endsWith('.txt')) {
const file = path.join(directory, filename(words[0]));
const info = await fs.stat(file);
if (info.size > MAX_BYTES) throw new Error('note too big, max 10 MB.');
const lines = (await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, '').split(/\r?\n/).map(s => s.trim().slice(0, 1800)).filter(Boolean);
if (!lines.length) throw new Error('note is empty.');
return lines;
}
const text = words.join(' ').trim();
if (!text || text.length > 1800) throw new Error('text needs 1-1800 chars.');
return [text];
}
async function channel(value) {
const result = await client.channels.fetch(id(value));
if (!result || typeof result.send !== 'function') throw new Error('cant send in that channel.');
return result;
}
function stop(kind, channelId) {
let count = 0;
for (const [key, entry] of loops) {
if (entry.kind === kind && (!channelId || entry.channel.id === channelId)) {
entry.cancelled = true; clearTimeout(entry.timer); loops.delete(key); count++;
}
}
return count;
}
async function start(kind, args, message) {
const channelId = args.shift();
const targetChannel = kind === 'renamegc' ? await client.channels.fetch(id(channelId)) : await channel(channelId);
if (kind === 'renamegc' && (!targetChannel || targetChannel.type !== 'GROUP_DM' || typeof targetChannel.setName !== 'function')) throw new Error('need a group chat ID.');
const target = kind === 'beef' ? id(args.shift()) : null;
const config = options(args, delays[kind]), lines = await payload(config.text);
if (kind === 'renamegc' && lines.some(line => line.length > 100)) throw new Error('each name needs 1-100 chars.');
stop(kind, targetChannel.id);
const key = `${kind}:${targetChannel.id}`;
const entry = { kind, channel: targetChannel, cancelled: false, timer: null, index: 0, delay: config.delay, count: config.count, busy: false, tick: null };
loops.set(key, entry);
const tick = async () => {
if (entry.cancelled || loops.get(key) !== entry) return;
entry.busy = true;
try {
const text = lines[entry.index % lines.length];
if (kind === 'renamegc') await targetChannel.setName(text);
else await send(targetChannel, `${target ? `[user ${target}] ` : ''}${text}`);
entry.index++;
if (!entry.cancelled && loops.get(key) === entry && entry.index < config.count) entry.timer = setTimeout(tick, entry.delay * 1000);
else if (loops.get(key) === entry) loops.delete(key);
} catch {
if (loops.get(key) === entry) loops.delete(key);
await send(message.channel, `${kind} stopped, action failed.`).catch(() => {});
} finally { entry.busy = false; }
};
entry.tick = tick;
const stopCommand = kind === 'renamegc' ? 'renamegc stop' : `stop${kind}`;
try { await send(message.channel, `${kind} on • ${config.count} ${kind === 'renamegc' ? 'renames' : 'msgs'} • ${config.delay}s. stop: ${PREFIX}${stopCommand} ${targetChannel.id}`); }
catch (error) { if (loops.get(key) === entry) stop(kind, targetChannel.id); throw error; }
await tick();
}
async function command(name, args, message) {
switch (name) {
case 'help': return send(message.channel, buildHelp(args[0]));
case 'renamegc': {
if (args[0]?.toLowerCase() === 'stop') {
const groupId = args[1] && args[1] !== 'all' ? id(args[1]) : null;
return send(message.channel, `rename loops killed: ${stop('renamegc', groupId)}`);
}
if (args[1]?.toLowerCase().endsWith('.txt')) {
const loopArgs = [...args];
if (loopArgs[2] && !loopArgs[2].startsWith('--')) {
const positionalDelay = loopArgs.splice(2, 1)[0];
loopArgs.push('--delay', positionalDelay);
}
return start('renamegc', loopArgs, message);
}
const group = await client.channels.fetch(id(args[0]));
if (!group || group.type !== 'GROUP_DM' || typeof group.setName !== 'function') throw new Error('need a group chat ID.');
const newName = args.slice(1).join(' ').trim();
if (!newName || newName.length > 100) throw new Error('name needs 1-100 chars.');
await group.setName(newName);
return send(message.channel, `gc renamed: ${newName}`);
}
case 'delay': case 'delayrepeat': case 'delaybeef': case 'delayreply': case 'delayrenamegc': {
const value = Number(args[0]);
if (args.length !== 1 || !Number.isFinite(value) || value < 10 || value > 300) throw new Error('delay: 10-300s.');
const kinds = name === 'delay' ? ['repeat', 'beef', 'reply', 'renamegc'] : [name.slice(5)];
for (const kind of kinds) delays[kind] = value;
for (const entry of loops.values()) if (kinds.includes(entry.kind)) {
entry.delay = value;
clearTimeout(entry.timer);
if (!entry.busy) entry.timer = setTimeout(entry.tick, value * 1000);
}
for (const entry of replies.values()) if (kinds.includes('reply')) entry.delay = value;
return send(message.channel, `${name} set • ${value}s`);
}
case 'loops': {
const lines = [
...[...loops.values()].map(e => `${e.kind} • ${e.channel.id} • ${e.index}/${e.count} ${e.kind === 'renamegc' ? 'renames' : 'msgs'} • ${e.delay}s`),
...[...replies.values()].map(e => `reply • ${e.channelId} • user ${e.target} • ${e.index}/10 msgs • ${e.delay}s`),
];
if (!lines.length) return send(message.channel, 'nothing running rn.');
let page = 'active loops:\n';
for (const line of lines) {
if (page.length + line.length + 1 > 1800) { await send(message.channel, page); page = ''; }
page += `${line}\n`;
}
return send(message.channel, page);
}
case 'ping': return send(message.channel, `Ping: ${Math.round(client.ws.ping)} ms`);
case 'avatar': {
const user = args[0] ? await client.users.fetch(id(args[0])) : client.user;
return send(message.channel, user.displayAvatarURL({ dynamic: true, size: 4096 }));
}
case 'files': {
await fs.mkdir(directory, { recursive: true });
const names = (await fs.readdir(directory)).filter(n => n.toLowerCase().endsWith('.txt')).sort();
if (!names.length) return send(message.channel, 'no notes yet. use addnotepads + a .txt.');
let page = 'notes:\n';
for (const name of names) {
if (page.length + name.length + 1 > 1800) { await send(message.channel, page); page = ''; }
page += `${name}\n`;
}
return send(message.channel, page);
}
case 'addnotepads': {
const attachment = message.attachments.find(a => a.name?.toLowerCase().endsWith('.txt'));
if (!attachment) throw new Error('attach a .txt to ur command.');
const name = filename(args[0] || attachment.name);
if (attachment.size > MAX_BYTES) throw new Error('max 10 MB.');
const url = new URL(attachment.url);
if (url.protocol !== 'https:' || !['cdn.discordapp.com', 'media.discordapp.net'].includes(url.hostname)) throw new Error('need a Discord attachment.');
const response = await fetch(url, { signal: AbortSignal.timeout(30000), redirect: 'error' });
if (!response.ok || !response.body) throw new Error('download failed.');
let size = 0; const chunks = [];
for await (const chunk of response.body) {
size += chunk.length;
if (size > MAX_BYTES) throw new Error('max 10 MB.');
chunks.push(Buffer.from(chunk));
}
const data = Buffer.concat(chunks);
new TextDecoder('utf-8', { fatal: true }).decode(data);
await fs.mkdir(directory, { recursive: true });
try { await fs.writeFile(path.join(directory, name), data, { flag: 'wx', mode: 0o600 }); }
catch (error) { if (error.code === 'EEXIST') throw new Error('name taken, pick another.'); throw error; }
return send(message.channel, `saved: ${name}`);
}
case 'startrepeat': return start('repeat', [...args], message);
case 'beef': return start('beef', [...args], message);
case 'stoprepeat': case 'stopbeef': {
const channelId = args[0] && args[0] !== 'all' ? id(args[0]) : null;
return send(message.channel, `loops killed: ${stop(name === 'stoprepeat' ? 'repeat' : 'beef', channelId)}`);
}
case 'reply': {
const targetChannel = await channel(args[0]), target = id(args[1]);
const lines = await payload(args.slice(2));
replies.set(`${targetChannel.id}:${target}`, { channelId: targetChannel.id, target, lines, index: 0, last: 0, busy: false, delay: delays.reply });
return send(message.channel, `reply on for ${target} • max 10 msgs. stop: ${PREFIX}stopreply ${targetChannel.id} ${target}`);
}
case 'stopreply': {
const channelId = args[0] && args[0] !== 'all' ? id(args[0]) : null;
const target = args[1] ? id(args[1]) : null; let removed = 0;
for (const [key, value] of replies) if ((!channelId || value.channelId === channelId) && (!target || value.target === target)) { replies.delete(key); removed++; }
return send(message.channel, `replies killed: ${removed}`);
}
}
}
async function onMessage(message) {
if (!client.user || !message.author || message.author.bot || message.webhookId) return;
try {
if (message.author.id === client.user.id) {
if (!message.content?.startsWith(PREFIX)) return;
const [name, ...args] = tokenize(message.content.slice(PREFIX.length));
if (name && COMMANDS.includes(name.toLowerCase())) await command(name.toLowerCase(), args, message);
return;
}
const key = `${message.channel.id}:${message.author.id}`, entry = replies.get(key);
if (!entry || entry.busy || Date.now() - entry.last < entry.delay * 1000) return;
entry.busy = true; entry.last = Date.now();
try {
await message.reply({ content: entry.lines[entry.index % entry.lines.length], allowedMentions: { parse: [], repliedUser: false } });
entry.index++;
if (entry.index >= 10 && replies.get(key) === entry) replies.delete(key);
} finally { entry.busy = false; }
} catch (error) {
const code = typeof error.code === 'number' ? ` (code ${error.code})` : '';
const local = ['ENOENT', 'EACCES'].includes(error.code) ? 'cant read or save that note.' : null;
const safe = local || (error.name === 'Error' && !error.request ? error.message : `failed${code}.`);
await send(message.channel, `oops: ${safe.slice(0, 400)}`).catch(() => {});
}
}
function close() { stop('repeat'); stop('beef'); stop('renamegc'); replies.clear(); }
return { onMessage, command, payload, close, loops, replies, delays };
}
function diagnostic(label, error) {
const numericCode = typeof error?.code === 'number' && Number.isFinite(error.code) ? error.code : null;
const safeStringCode = typeof error?.code === 'string' && /^(?:E[A-Z]{2,30}|TOKEN_INVALID|INVALID_TOKEN|DISALLOWED_INTENTS)$/.test(error.code) ? error.code : null;
const code = numericCode ?? safeStringCode;
console.error(`[Discord] ${label}${code === null ? '' : ` • cod: ${code}`}`);
}
async function main() {
const loginToken = (process.env.DISCORD_TOKEN || token).trim();
if (!loginToken) { console.error('Completează const token sau DISCORD_TOKEN local.'); process.exitCode = 1; return; }
const { Client } = require('discord.js-selfbot-v13');
const client = new Client();
const app = createApp(client);
client.once('ready', () => console.log(`HEX online • ${PREFIX}help • ${COMMANDS.length} cmds`));
client.on('messageCreate', app.onMessage);
client.on('error', error => diagnostic('Eroare de conexiune', error));
client.on('shardError', (error, shardId) => diagnostic(`Eroare gateway • shard ${Number.isInteger(shardId) ? shardId : '?'}`, error));
client.on('shardDisconnect', (event, shardId) => {
diagnostic(`Gateway deconectat • shard ${Number.isInteger(shardId) ? shardId : '?'}`, event);
app.close();
});
client.on('invalidated', () => {
app.close();
console.error('[Discord] Sesiune invalidată. Oprește scriptul și verifică accesul în aplicația oficială Discord.');
client.destroy();
process.exitCode = 1;
});
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { app.close(); client.destroy(); });
try { await client.login(loginToken); }
catch (error) { app.close(); client.destroy(); diagnostic('Conectare eșuată', error); process.exitCode = 1; }
}
module.exports = { diagnostic, buildHelp, COMMANDS, CATEGORIES, tokenize, id, filename, options, createApp };
if (require.main === module) main().catch(() => { console.error('startup failed. install the library and use Node.js 20+.'); process.exitCode = 1; });
