const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const stats = require('./stats');
const { getPin } = require('./voicePin');
const { getVoiceConnection } = require('@discordjs/voice');

// Dashboard web: /dashboard, xem bằng mật khẩu chung DASHBOARD_PASSWORD
// Đăng nhập xong được cookie ký bằng HMAC (hết hạn sau 30 ngày, đổi mật khẩu thì cookie cũ mất hiệu lực)

const WEB_DIR = path.join(__dirname, '..', 'web');
const SOUND_DIR = path.join(__dirname, '..', 'commands', 'soundboard');
const COOKIE_NAME = 'dash_session';
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 10;
const STATS_CACHE_MS = 15 * 1000;
const TOP_LIMIT = 10;
const RANGES = ['today', 'week', 'month', 'all'];

const loginAttempts = new Map();
const statsCache = new Map();

const SECURITY_HEADERS = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; img-src 'self' https://cdn.discordapp.com data:; "
        + "style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; media-src 'self'; "
        + "connect-src 'self'; form-action 'self'; frame-ancestors 'none'"
};

function getPassword() {
    return process.env.DASHBOARD_PASSWORD || '';
}

function sign(value) {
    return crypto.createHmac('sha256', `dashboard:${getPassword()}`).update(value).digest('hex');
}

function safeEqual(a, b) {
    const bufA = Buffer.from(String(a));
    const bufB = Buffer.from(String(b));
    return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function createSessionToken() {
    const expires = String(Date.now() + SESSION_MS);
    return `${expires}.${sign(expires)}`;
}

function parseCookies(req) {
    const cookies = {};
    for (const part of (req.headers.cookie || '').split(';')) {
        const index = part.indexOf('=');
        if (index < 0) continue;
        cookies[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
    }
    return cookies;
}

function isAuthed(req) {
    if (!getPassword()) return false;
    const token = parseCookies(req)[COOKIE_NAME];
    if (!token) return false;
    const [expires, signature] = token.split('.');
    return Number(expires) > Date.now() && safeEqual(signature, sign(expires));
}

function isHttps(req) {
    return req.headers['x-forwarded-proto'] === 'https';
}

function clientIp(req) {
    return (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '?';
}

// =========================
//  TRẢ KẾT QUẢ
// =========================
function send(res, status, body, headers = {}) {
    res.writeHead(status, { ...SECURITY_HEADERS, 'Cache-Control': 'no-store', ...headers });
    res.end(body);
}

function sendJson(res, status, data) {
    send(res, status, JSON.stringify(data), { 'Content-Type': 'application/json; charset=utf-8' });
}

function redirect(res, location, headers = {}) {
    send(res, 303, '', { Location: location, ...headers });
}

function sendPage(res, file, replacements = {}) {
    let html = fs.readFileSync(path.join(WEB_DIR, file), 'utf8');
    for (const [key, value] of Object.entries(replacements)) {
        html = html.split(`{{${key}}}`).join(value);
    }
    send(res, 200, html, { 'Content-Type': 'text/html; charset=utf-8' });
}

function readBody(req, limit = 4096) {
    return new Promise((resolve, reject) => {
        let body = '';
        req.on('data', chunk => {
            body += chunk;
            if (body.length > limit) {
                reject(new Error('Body quá lớn'));
                req.destroy();
            }
        });
        req.on('end', () => resolve(body));
        req.on('error', reject);
    });
}

// =========================
//  ĐĂNG NHẬP
// =========================
async function handleLogin(req, res) {
    const ip = clientIp(req);
    const now = Date.now();
    let attempt = loginAttempts.get(ip);
    if (!attempt || attempt.resetAt < now) {
        attempt = { count: 0, resetAt: now + LOGIN_WINDOW_MS };
        loginAttempts.set(ip, attempt);
    }
    if (attempt.count >= LOGIN_MAX_ATTEMPTS) {
        return sendPage(res, 'login.html', { ERROR: 'Sai quá nhiều lần, thử lại sau 15 phút nhé.' });
    }

    const body = await readBody(req).catch(() => '');
    const password = new URLSearchParams(body).get('password') || '';
    if (!safeEqual(sign(password), sign(getPassword()))) {
        attempt.count++;
        return sendPage(res, 'login.html', { ERROR: 'Sai mật khẩu rồi 😢' });
    }

    loginAttempts.delete(ip);
    const cookie = `${COOKIE_NAME}=${createSessionToken()}; Path=/dashboard; HttpOnly; SameSite=Lax; `
        + `Max-Age=${SESSION_MS / 1000}${isHttps(req) ? '; Secure' : ''}`;
    redirect(res, '/dashboard', { 'Set-Cookie': cookie });
}

function handleLogout(req, res) {
    redirect(res, '/dashboard', { 'Set-Cookie': `${COOKIE_NAME}=; Path=/dashboard; HttpOnly; SameSite=Lax; Max-Age=0` });
}

// =========================
//  DỮ LIỆU
// =========================
function pickGuild(client, url) {
    const wanted = url.searchParams.get('guild');
    return (wanted && client.guilds.cache.get(wanted)) || client.guilds.cache.first() || null;
}

function memberInfo(guild, userId) {
    const member = guild.members.cache.get(userId);
    if (member) {
        return {
            id: userId,
            name: member.displayName,
            avatar: member.displayAvatarURL({ size: 64, extension: 'png' })
        };
    }
    const user = guild.client.users.cache.get(userId);
    return {
        id: userId,
        name: user ? (user.globalName || user.username) : 'Người dùng đã rời',
        avatar: user ? user.displayAvatarURL({ size: 64, extension: 'png' }) : null
    };
}

function getLive(client, url) {
    const guild = pickGuild(client, url);
    const bot = {
        name: client.user?.username ?? 'Bot',
        avatar: client.user?.displayAvatarURL({ size: 128, extension: 'png' }) ?? null,
        online: client.isReady(),
        pingMs: client.ws.ping,
        uptimeMs: client.uptime ?? 0
    };
    const guilds = [...client.guilds.cache.values()].map(g => ({ id: g.id, name: g.name }));
    if (!guild) return { bot, guilds, guild: null };

    const botChannelId = getVoiceConnection(guild.id)?.joinConfig.channelId ?? null;
    const channels = [];
    for (const channel of guild.channels.cache.values()) {
        if (!channel.isVoiceBased() || channel.members.size === 0) continue;
        const members = [...channel.members.values()]
            .filter(m => !m.user.bot)
            .map(m => {
                const session = stats.getVoiceSession(guild.id, m.id);
                return {
                    id: m.id,
                    name: m.displayName,
                    avatar: m.displayAvatarURL({ size: 64, extension: 'png' }),
                    muted: Boolean(m.voice.mute),
                    deafened: Boolean(m.voice.deaf),
                    streaming: Boolean(m.voice.streaming),
                    video: Boolean(m.voice.selfVideo),
                    joinedAt: session?.joinedAt ?? null,
                    approx: session?.approx ?? false
                };
            })
            .sort((a, b) => (a.joinedAt ?? 0) - (b.joinedAt ?? 0));
        if (members.length === 0 && channel.id !== botChannelId) continue;
        channels.push({
            id: channel.id,
            name: channel.name,
            afk: channel.id === guild.afkChannelId,
            hasBot: channel.id === botChannelId,
            members
        });
    }
    channels.sort((a, b) => b.members.length - a.members.length);

    const pin = getPin(guild.id);
    const { getKaraokeInfo } = require('../commands/karaoke');
    const karaoke = getKaraokeInfo(guild.id);

    return {
        bot,
        guilds,
        guild: {
            id: guild.id,
            name: guild.name,
            icon: guild.iconURL({ size: 128, extension: 'png' }),
            memberCount: guild.memberCount
        },
        channels,
        pin: pin && {
            channelId: pin.channelId,
            channelName: guild.channels.cache.get(pin.channelId)?.name ?? '?',
            pinnedBy: memberInfo(guild, pin.pinnedBy).name,
            expiresAt: pin.expiresAt
        },
        karaoke: karaoke && {
            ...karaoke,
            channelName: guild.channels.cache.get(karaoke.channelId)?.name ?? '?'
        },
        serverTime: Date.now()
    };
}

function topEntries(map, limit = TOP_LIMIT) {
    return [...map.entries()]
        .filter(([, value]) => value > 0)
        .sort((a, b) => b[1] - a[1])
        .slice(0, limit);
}

async function getStats(client, url) {
    const guild = pickGuild(client, url);
    if (!guild) return { guild: null };
    const range = RANGES.includes(url.searchParams.get('range')) ? url.searchParams.get('range') : 'week';

    const cacheKey = `${guild.id}:${range}`;
    const cached = statsCache.get(cacheKey);
    if (cached && cached.expires > Date.now()) return cached.data;

    const fromDay = stats.rangeStartDay(range);
    const [voice, series, sounds, commands, picked, soundUsers] = await Promise.all([
        stats.getVoiceTotals(guild.id, fromDay),
        stats.getVoiceSeries(guild.id, range === 'month' || range === 'all' ? 30 : 14),
        stats.getEventCounts(guild.id, 'sound', fromDay, 'name'),
        stats.getEventCounts(guild.id, 'command', fromDay, 'name'),
        stats.getEventCounts(guild.id, 'picked', fromDay, 'user'),
        stats.getEventCounts(guild.id, 'sound', fromDay, 'user')
    ]);

    // Lấy thông tin những người chưa có trong cache để hiện tên + avatar
    const userIds = new Set([...voice.keys(), ...picked.keys(), ...soundUsers.keys()]);
    const missing = [...userIds].filter(id => !guild.members.cache.has(id));
    if (missing.length > 0) {
        await guild.members.fetch({ user: missing.slice(0, 100) }).catch(() => {});
    }

    const { getSoundList } = require('../commands/soundboard');
    const soundNames = new Map(getSoundList().map(s => [s.fileName, s.displayName]));

    let totalVoiceMs = 0;
    for (const ms of voice.values()) totalVoiceMs += ms;

    const data = {
        range,
        totalVoiceMs: Math.round(totalVoiceMs),
        activeUsers: [...voice.values()].filter(ms => ms > 0).length,
        leaderboard: topEntries(voice, 20).map(([id, ms]) => ({ ...memberInfo(guild, id), ms: Math.round(ms) })),
        series,
        topSounds: topEntries(sounds)
            .filter(([file]) => soundNames.has(file))
            .map(([file, count]) => ({ name: soundNames.get(file), file, count })),
        topCommands: topEntries(commands).map(([name, count]) => ({ name: `/${name}`, count })),
        topPicked: topEntries(picked).map(([id, count]) => ({ ...memberInfo(guild, id), count })),
        topSoundUsers: topEntries(soundUsers).map(([id, count]) => ({ ...memberInfo(guild, id), count }))
    };
    statsCache.set(cacheKey, { data, expires: Date.now() + STATS_CACHE_MS });
    return data;
}

async function getSounds(client, url) {
    const guild = pickGuild(client, url);
    const { getSoundList } = require('../commands/soundboard');
    const plays = guild ? await stats.getEventCounts(guild.id, 'sound', '0000-00-00', 'name') : new Map();
    return getSoundList()
        .map(s => ({ name: s.displayName, file: s.fileName, volume: s.volume, plays: plays.get(s.fileName) || 0 }))
        .sort((a, b) => a.name.localeCompare(b.name, 'vi'));
}

// Phát file âm thanh (hỗ trợ Range để tua được, Safari bắt buộc cần)
function sendSoundFile(req, res, fileName) {
    const { getSoundList } = require('../commands/soundboard');
    if (!getSoundList().some(s => s.fileName === fileName)) {
        return send(res, 404, 'Không tìm thấy');
    }
    const filePath = path.join(SOUND_DIR, fileName);
    const size = fs.statSync(filePath).size;
    const headers = {
        ...SECURITY_HEADERS,
        'Content-Type': fileName.endsWith('.ogg') ? 'audio/ogg' : 'audio/mpeg',
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'private, max-age=3600'
    };

    const match = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (match && (match[1] || match[2])) {
        let start = match[1] ? Number(match[1]) : size - Number(match[2]);
        let end = match[1] && match[2] ? Number(match[2]) : size - 1;
        start = Math.max(0, start);
        end = Math.min(end, size - 1);
        if (start > end) {
            res.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}` });
            return res.end();
        }
        res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
        return fs.createReadStream(filePath, { start, end }).pipe(res);
    }
    res.writeHead(200, { ...headers, 'Content-Length': size });
    fs.createReadStream(filePath).pipe(res);
}

// =========================
//  ĐỊNH TUYẾN
// =========================
// Trả về true nếu request thuộc dashboard (đã xử lý), false để main.js xử lý tiếp
function createDashboardHandler(getClient) {
    return async function handle(req, res) {
        const url = new URL(req.url, 'http://localhost');
        const route = url.pathname.replace(/\/+$/, '') || '/';
        if (route !== '/dashboard' && !route.startsWith('/dashboard/')) return false;

        try {
            if (!getPassword()) {
                send(res, 503, 'Dashboard chưa bật: hãy đặt DASHBOARD_PASSWORD trong biến môi trường.', {
                    'Content-Type': 'text/plain; charset=utf-8'
                });
                return true;
            }

            if (route === '/dashboard/login' && req.method === 'POST') {
                await handleLogin(req, res);
                return true;
            }
            if (route === '/dashboard/logout' && req.method === 'POST') {
                handleLogout(req, res);
                return true;
            }

            if (!isAuthed(req)) {
                if (route.startsWith('/dashboard/api/') || route.startsWith('/dashboard/sounds/')) {
                    sendJson(res, 401, { error: 'Chưa đăng nhập' });
                } else {
                    sendPage(res, 'login.html', { ERROR: '' });
                }
                return true;
            }

            if (route === '/dashboard' && req.method === 'GET') {
                sendPage(res, 'dashboard.html');
                return true;
            }

            const client = getClient();
            if (route.startsWith('/dashboard/sounds/')) {
                sendSoundFile(req, res, decodeURIComponent(route.slice('/dashboard/sounds/'.length)));
                return true;
            }
            if (!client) {
                sendJson(res, 503, { error: 'Bot đang khởi động, thử lại sau ít giây' });
                return true;
            }
            if (route === '/dashboard/api/live') {
                sendJson(res, 200, getLive(client, url));
            } else if (route === '/dashboard/api/stats') {
                sendJson(res, 200, await getStats(client, url));
            } else if (route === '/dashboard/api/sounds') {
                sendJson(res, 200, await getSounds(client, url));
            } else {
                send(res, 404, 'Không tìm thấy');
            }
        } catch (error) {
            console.error('Lỗi dashboard:', error);
            if (!res.headersSent) sendJson(res, 500, { error: 'Lỗi máy chủ' });
            else res.end();
        }
        return true;
    };
}

module.exports = { createDashboardHandler };
