const store = require('./store');

// Thống kê cho dashboard:
// - thời gian ngồi voice của từng người (không tính bot và kênh AFK)
// - số lần dùng lệnh, phát âm thanh soundboard, bị /random chọn
// Gộp trong bộ nhớ rồi mỗi phút ghi lên database một lần, gộp theo ngày giờ Việt Nam

const VN_OFFSET_MS = 7 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const FLUSH_INTERVAL_MS = 60 * 1000;

// `${guildId}:${userId}` -> { guildId, userId, channelId, joinedAt, countedFrom, approx }
const active = new Map();
// `${guildId}|${userId}|${day}` -> ms chưa ghi
let pendingVoice = new Map();
// JSON [guildId, userId, day, kind, name] -> số lần chưa ghi
let pendingEvents = new Map();
let flushTimer = null;
let flushing = null;

function dayKey(ts) {
    return new Date(ts + VN_OFFSET_MS).toISOString().slice(0, 10);
}

function nextDayStart(ts) {
    return Math.floor((ts + VN_OFFSET_MS) / DAY_MS) * DAY_MS + DAY_MS - VN_OFFSET_MS;
}

// Ngày bắt đầu của khoảng thống kê: today | week (7 ngày) | month (30 ngày) | all
function rangeStartDay(range) {
    const days = { today: 1, week: 7, month: 30 }[range];
    if (!days) return '0000-00-00';
    return dayKey(Date.now() - (days - 1) * DAY_MS);
}

function addVoiceTime(guildId, userId, from, to) {
    while (from < to) {
        const end = Math.min(to, nextDayStart(from));
        const key = `${guildId}|${userId}|${dayKey(from)}`;
        pendingVoice.set(key, (pendingVoice.get(key) || 0) + (end - from));
        from = end;
    }
}

function isCounted(state) {
    return Boolean(state.channelId) && state.channelId !== state.guild.afkChannelId;
}

function track(state, now, approx = false) {
    const key = `${state.guild.id}:${state.id}`;
    const entry = active.get(key);
    if (!isCounted(state)) {
        if (entry) {
            addVoiceTime(entry.guildId, entry.userId, entry.countedFrom, now);
            active.delete(key);
        }
        return;
    }
    if (!entry) {
        active.set(key, {
            guildId: state.guild.id,
            userId: state.id,
            channelId: state.channelId,
            joinedAt: now,
            countedFrom: now,
            approx
        });
    } else if (entry.channelId !== state.channelId) {
        entry.channelId = state.channelId;
        entry.joinedAt = now;
        entry.approx = false;
    }
}

// Gọi từ events/voiceStateUpdate.js
function handleVoiceState(oldState, newState) {
    if (!newState.member || newState.member.user.bot) return;
    try {
        track(newState, Date.now());
    } catch (error) {
        console.error('Lỗi khi ghi thống kê voice:', error);
    }
}

function recordEvent(guildId, userId, kind, name) {
    if (!guildId || !userId) return;
    const key = JSON.stringify([guildId, userId, dayKey(Date.now()), kind, name]);
    pendingEvents.set(key, (pendingEvents.get(key) || 0) + 1);
}

// Thời điểm người này vào kênh đang ngồi (approx = đã ở đó từ trước khi bot khởi động)
function getVoiceSession(guildId, userId) {
    const entry = active.get(`${guildId}:${userId}`);
    return entry ? { joinedAt: entry.joinedAt, approx: entry.approx } : null;
}

// =========================
//  GHI LÊN DATABASE
// =========================
async function flush() {
    if (flushing) return flushing;

    const now = Date.now();
    for (const entry of active.values()) {
        addVoiceTime(entry.guildId, entry.userId, entry.countedFrom, now);
        entry.countedFrom = now;
    }

    const voice = pendingVoice;
    const events = pendingEvents;
    pendingVoice = new Map();
    pendingEvents = new Map();

    const statements = [];
    for (const [key, ms] of voice) {
        const [guildId, userId, day] = key.split('|');
        statements.push({
            sql: `INSERT INTO voice_daily (guild_id, user_id, day, ms) VALUES (?, ?, ?, ?)
                  ON CONFLICT (guild_id, user_id, day) DO UPDATE SET ms = ms + excluded.ms`,
            args: [guildId, userId, day, Math.round(ms)]
        });
    }
    for (const [key, count] of events) {
        statements.push({
            sql: `INSERT INTO events_daily (guild_id, user_id, day, kind, name, count) VALUES (?, ?, ?, ?, ?, ?)
                  ON CONFLICT (guild_id, user_id, day, kind, name) DO UPDATE SET count = count + excluded.count`,
            args: [...JSON.parse(key), count]
        });
    }

    flushing = store.writeBatch(statements)
        .catch(error => {
            // Không ghi được thì giữ lại để lần sau ghi tiếp
            console.error('❌ Lỗi khi ghi thống kê:', error.message);
            for (const [key, ms] of voice) pendingVoice.set(key, (pendingVoice.get(key) || 0) + ms);
            for (const [key, count] of events) pendingEvents.set(key, (pendingEvents.get(key) || 0) + count);
        })
        .finally(() => { flushing = null; });
    return flushing;
}

// Gọi từ events/ready.js: tính luôn những người đang ngồi voice lúc bot khởi động
function start(client) {
    const now = Date.now();
    for (const guild of client.guilds.cache.values()) {
        for (const state of guild.voiceStates.cache.values()) {
            if (state.member && !state.member.user.bot) track(state, now, true);
        }
    }

    if (flushTimer) return;
    flushTimer = setInterval(flush, FLUSH_INTERVAL_MS);
    flushTimer.unref();

    // Render tắt bot bằng SIGTERM khi deploy: ghi nốt dữ liệu trước khi thoát
    for (const signal of ['SIGTERM', 'SIGINT']) {
        process.once(signal, async () => {
            await Promise.race([flush(), new Promise(resolve => setTimeout(resolve, 5000))]);
            process.exit(0);
        });
    }
}

// =========================
//  ĐỌC THỐNG KÊ
// =========================
function addTo(map, key, value) {
    map.set(key, (map.get(key) || 0) + value);
}

// Tổng thời gian voice theo người từ fromDay tới nay (đã tính cả phần chưa ghi)
async function getVoiceTotals(guildId, fromDay) {
    const totals = new Map();
    const { rows } = await store.query(
        'SELECT user_id, SUM(ms) AS ms FROM voice_daily WHERE guild_id = ? AND day >= ? GROUP BY user_id',
        [guildId, fromDay]
    );
    for (const row of rows) addTo(totals, row.user_id, Number(row.ms));

    for (const [key, ms] of pendingVoice) {
        const [g, userId, day] = key.split('|');
        if (g === guildId && day >= fromDay) addTo(totals, userId, ms);
    }
    const now = Date.now();
    for (const entry of active.values()) {
        if (entry.guildId === guildId) addTo(totals, entry.userId, now - entry.countedFrom);
    }
    return totals;
}

// Tổng giờ voice của cả server theo từng ngày trong `days` ngày gần nhất
async function getVoiceSeries(guildId, days) {
    const fromDay = dayKey(Date.now() - (days - 1) * DAY_MS);
    const byDay = new Map();
    const { rows } = await store.query(
        'SELECT day, SUM(ms) AS ms FROM voice_daily WHERE guild_id = ? AND day >= ? GROUP BY day',
        [guildId, fromDay]
    );
    for (const row of rows) addTo(byDay, row.day, Number(row.ms));

    for (const [key, ms] of pendingVoice) {
        const [g, , day] = key.split('|');
        if (g === guildId && day >= fromDay) addTo(byDay, day, ms);
    }
    const now = Date.now();
    for (const entry of active.values()) {
        if (entry.guildId === guildId) addTo(byDay, dayKey(now), now - entry.countedFrom);
    }

    const series = [];
    for (let i = days - 1; i >= 0; i--) {
        const day = dayKey(now - i * DAY_MS);
        series.push({ day, ms: Math.round(byDay.get(day) || 0) });
    }
    return series;
}

// Đếm sự kiện loại `kind` từ fromDay, gộp theo 'name' hoặc 'user_id'
async function getEventCounts(guildId, kind, fromDay, groupBy) {
    const column = groupBy === 'user' ? 'user_id' : 'name';
    const counts = new Map();
    const { rows } = await store.query(
        `SELECT ${column} AS k, SUM(count) AS c FROM events_daily
         WHERE guild_id = ? AND kind = ? AND day >= ? GROUP BY ${column}`,
        [guildId, kind, fromDay]
    );
    for (const row of rows) addTo(counts, row.k, Number(row.c));

    for (const [key, count] of pendingEvents) {
        const [g, userId, day, k, name] = JSON.parse(key);
        if (g === guildId && k === kind && day >= fromDay) {
            addTo(counts, groupBy === 'user' ? userId : name, count);
        }
    }
    return counts;
}

module.exports = {
    start,
    flush,
    handleVoiceState,
    recordEvent,
    getVoiceSession,
    getVoiceTotals,
    getVoiceSeries,
    getEventCounts,
    rangeStartDay,
    dayKey
};
