const store = require('./store');

// Thống kê cho dashboard:
// - thời gian ngồi voice của từng người (không tính bot và kênh AFK)
// - số lần dùng lệnh, phát âm thanh soundboard, bị /random chọn, nhảy kênh
// - thời gian ngồi voice ban đêm (0h-5h), tắt mic và trễ hẹn /hen (cho bảng vinh danh)
// Gộp trong bộ nhớ rồi mỗi phút ghi lên database một lần, gộp theo ngày giờ Việt Nam

const VN_OFFSET_MS = 7 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const FLUSH_INTERVAL_MS = 60 * 1000;
const NIGHT_END_MS = 5 * 60 * 60 * 1000;

// `${guildId}:${userId}` -> { guildId, userId, channelId, joinedAt, countedFrom, muted, approx }
const active = new Map();
// `${guildId}|${userId}|${day}` -> ms chưa ghi
let pendingVoice = new Map();
// JSON [guildId, userId, day, kind, name] -> số lần chưa ghi
let pendingEvents = new Map();
// JSON [guildId, userId, day, metric] -> giá trị chưa ghi (night_ms, muted_ms, late_ms)
let pendingMetrics = new Map();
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

function addMetric(guildId, userId, day, metric, value) {
    if (value <= 0) return;
    const key = JSON.stringify([guildId, userId, day, metric]);
    pendingMetrics.set(key, (pendingMetrics.get(key) || 0) + value);
}

// Cộng đoạn thời gian [from, to) của một người: tổng, phần ban đêm, phần tắt mic (chia theo ngày)
function addVoiceTime(guildId, userId, from, to, muted = false) {
    while (from < to) {
        const dayEnd = nextDayStart(from);
        const end = Math.min(to, dayEnd);
        const day = dayKey(from);
        const key = `${guildId}|${userId}|${day}`;
        pendingVoice.set(key, (pendingVoice.get(key) || 0) + (end - from));

        const nightEnd = dayEnd - DAY_MS + NIGHT_END_MS;
        addMetric(guildId, userId, day, 'night_ms', Math.min(end, nightEnd) - from);
        if (muted) addMetric(guildId, userId, day, 'muted_ms', end - from);
        from = end;
    }
}

function isCounted(state) {
    return Boolean(state.channelId) && state.channelId !== state.guild.afkChannelId;
}

// Tắt mic hoặc tắt tai nghe (tự tắt hay bị server tắt) đều tính là tắt mic
function isMuted(state) {
    return Boolean(state.mute || state.deaf);
}

function track(state, now, approx = false) {
    const key = `${state.guild.id}:${state.id}`;
    const entry = active.get(key);
    if (entry) {
        // Chốt phần thời gian trước khi trạng thái thay đổi
        addVoiceTime(entry.guildId, entry.userId, entry.countedFrom, now, entry.muted);
        entry.countedFrom = now;
    }
    if (!isCounted(state)) {
        if (entry) active.delete(key);
        return;
    }
    if (!entry) {
        active.set(key, {
            guildId: state.guild.id,
            userId: state.id,
            channelId: state.channelId,
            joinedAt: now,
            countedFrom: now,
            muted: isMuted(state),
            approx
        });
        return;
    }
    entry.muted = isMuted(state);
    if (entry.channelId !== state.channelId) {
        entry.channelId = state.channelId;
        entry.joinedAt = now;
        entry.approx = false;
        recordEvent(entry.guildId, entry.userId, 'hop', 'channel');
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

// Cộng dồn một số liệu theo ngày cho một người, ví dụ thời gian trễ hẹn
function recordMetric(guildId, userId, metric, value) {
    addMetric(guildId, userId, dayKey(Date.now()), metric, value);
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
    // Đang ghi dở thì chờ xong rồi ghi tiếp phần mới phát sinh
    while (flushing) await flushing;

    const now = Date.now();
    for (const entry of active.values()) {
        addVoiceTime(entry.guildId, entry.userId, entry.countedFrom, now, entry.muted);
        entry.countedFrom = now;
    }

    const voice = pendingVoice;
    const events = pendingEvents;
    const metrics = pendingMetrics;
    pendingVoice = new Map();
    pendingEvents = new Map();
    pendingMetrics = new Map();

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
    for (const [key, value] of metrics) {
        statements.push({
            sql: `INSERT INTO metrics_daily (guild_id, user_id, day, metric, value) VALUES (?, ?, ?, ?, ?)
                  ON CONFLICT (guild_id, user_id, day, metric) DO UPDATE SET value = value + excluded.value`,
            args: [...JSON.parse(key), Math.round(value)]
        });
    }

    flushing = store.writeBatch(statements)
        .catch(error => {
            // Không ghi được thì giữ lại để lần sau ghi tiếp
            console.error('❌ Lỗi khi ghi thống kê:', error.message);
            for (const [key, ms] of voice) pendingVoice.set(key, (pendingVoice.get(key) || 0) + ms);
            for (const [key, count] of events) pendingEvents.set(key, (pendingEvents.get(key) || 0) + count);
            for (const [key, value] of metrics) pendingMetrics.set(key, (pendingMetrics.get(key) || 0) + value);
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

// Tổng theo người trong khoảng ngày [fromDay, toDay], chỉ đọc database (gọi flush() trước nếu cần số mới nhất)
// source: 'voice' | 'metric:<tên>' | 'event:<loại>' | 'days' (số ngày có ngồi voice ít nhất minMs)
async function sumByUser(guildId, source, fromDay, toDay, minMs = 10 * 60 * 1000) {
    let sql;
    const args = [guildId, fromDay, toDay];
    if (source === 'voice') {
        sql = 'SELECT user_id, SUM(ms) AS v FROM voice_daily WHERE guild_id = ? AND day >= ? AND day <= ? GROUP BY user_id';
    } else if (source === 'days') {
        sql = 'SELECT user_id, COUNT(*) AS v FROM voice_daily WHERE guild_id = ? AND day >= ? AND day <= ? AND ms >= ? GROUP BY user_id';
        args.push(minMs);
    } else if (source.startsWith('metric:')) {
        sql = 'SELECT user_id, SUM(value) AS v FROM metrics_daily WHERE guild_id = ? AND day >= ? AND day <= ? AND metric = ? GROUP BY user_id';
        args.push(source.slice(7));
    } else if (source.startsWith('event:')) {
        sql = 'SELECT user_id, SUM(count) AS v FROM events_daily WHERE guild_id = ? AND day >= ? AND day <= ? AND kind = ? GROUP BY user_id';
        args.push(source.slice(6));
    } else {
        throw new Error(`Nguồn số liệu không hợp lệ: ${source}`);
    }
    const { rows } = await store.query(sql, args);
    return new Map(rows.map(row => [row.user_id, Number(row.v)]));
}

module.exports = {
    sumByUser,
    DAY_MS,
    start,
    flush,
    handleVoiceState,
    recordEvent,
    recordMetric,
    getVoiceSession,
    getVoiceTotals,
    getVoiceSeries,
    getEventCounts,
    rangeStartDay,
    dayKey
};
