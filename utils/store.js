const fs = require('fs');
const path = require('path');
const { createClient } = require('@libsql/client');

// Lưu dữ liệu của bot lên Turso để không mất khi Render redeploy (ổ đĩa Render bị xóa mỗi lần deploy)
// - kv: các dữ liệu nhỏ dạng JSON (mapping soundboard, từ viết tắt, người bật TTS, kênh đang ghim)
//   được nạp hết vào bộ nhớ lúc khởi động nên đọc đồng bộ được, ghi thì ghi ngay lên database
// - sound_files: file âm thanh của soundboard, lúc khởi động được tải về thư mục soundboard để phát
// - say_logs: lịch sử /r say
// Chưa cấu hình TURSO_DATABASE_URL thì dùng file SQLite cục bộ data/local.db (chỉ để chạy thử)

const ROOT = path.join(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');
const SOUND_DIR = path.join(ROOT, 'commands', 'soundboard');
const SOUND_EXT = /\.(mp3|ogg)$/i;
const MAX_SAY_LOGS_PER_GUILD = 1000;
const INIT_RETRIES = 3;

// Lần đầu chạy với database trống thì lấy dữ liệu từ các file cũ
const KV_SEED_FILES = {
    soundboard_mapping: path.join(SOUND_DIR, 'mapping.json'),
    abbreviations: path.join(DATA_DIR, 'abbreviations.json'),
    tts_users: path.join(DATA_DIR, 'tts_users.json')
};
const SAY_LOGS_SEED_FILE = path.join(DATA_DIR, 'say_logs.json');

let client = null;
const cache = new Map();
// Ghi tuần tự để lần ghi sau không bị lần ghi trước đè lên
let writeChain = Promise.resolve();

function createDbClient() {
    const url = process.env.TURSO_DATABASE_URL;
    if (url) {
        return createClient({ url, authToken: process.env.TURSO_AUTH_TOKEN });
    }
    console.warn('⚠️ Chưa cấu hình TURSO_DATABASE_URL, dùng database cục bộ data/local.db (dữ liệu sẽ mất khi Render redeploy).');
    fs.mkdirSync(DATA_DIR, { recursive: true });
    return createClient({ url: `file:${path.join(DATA_DIR, 'local.db').replace(/\\/g, '/')}` });
}

function queueWrite(task) {
    const result = writeChain.then(task);
    writeChain = result.catch(error => console.error('❌ Lỗi khi ghi dữ liệu lên database:', error));
    return result;
}

function readJsonFile(file) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
        return undefined;
    }
}

// =========================
//  KHỞI TẠO
// =========================
async function init() {
    for (let attempt = 1; ; attempt++) {
        try {
            client = createDbClient();
            await setup();
            return;
        } catch (error) {
            if (attempt >= INIT_RETRIES) throw error;
            console.error(`❌ Không kết nối được database (lần ${attempt}), thử lại sau 3s...`, error.message);
            await new Promise(resolve => setTimeout(resolve, 3000));
        }
    }
}

async function setup() {
    await client.batch([
        'CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
        'CREATE TABLE IF NOT EXISTS sound_files (file TEXT PRIMARY KEY, data BLOB NOT NULL)',
        `CREATE TABLE IF NOT EXISTS say_logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            guild_id TEXT NOT NULL,
            time INTEGER NOT NULL,
            user_id TEXT,
            name TEXT,
            original_text TEXT,
            expanded_text TEXT
        )`,
        'CREATE INDEX IF NOT EXISTS say_logs_guild ON say_logs (guild_id, id)',
        // Thống kê cho dashboard (utils/stats.js), gộp theo ngày giờ Việt Nam
        `CREATE TABLE IF NOT EXISTS voice_daily (
            guild_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            day TEXT NOT NULL,
            ms INTEGER NOT NULL,
            PRIMARY KEY (guild_id, user_id, day)
        )`,
        `CREATE TABLE IF NOT EXISTS events_daily (
            guild_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            day TEXT NOT NULL,
            kind TEXT NOT NULL,
            name TEXT NOT NULL,
            count INTEGER NOT NULL,
            PRIMARY KEY (guild_id, user_id, day, kind, name)
        )`,
        // Số liệu phụ theo ngày (ms ngồi voice ban đêm, ms tắt mic) cho bảng vinh danh
        `CREATE TABLE IF NOT EXISTS metrics_daily (
            guild_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            day TEXT NOT NULL,
            metric TEXT NOT NULL,
            value INTEGER NOT NULL,
            PRIMARY KEY (guild_id, user_id, day, metric)
        )`,
        'CREATE INDEX IF NOT EXISTS metrics_daily_day ON metrics_daily (guild_id, metric, day)',
        'CREATE INDEX IF NOT EXISTS voice_daily_day ON voice_daily (guild_id, day)',
        'CREATE INDEX IF NOT EXISTS events_daily_day ON events_daily (guild_id, kind, day)'
    ], 'write');

    const { rows } = await client.execute('SELECT key, value FROM kv');
    cache.clear();
    for (const row of rows) {
        cache.set(row.key, JSON.parse(row.value));
    }

    for (const [key, file] of Object.entries(KV_SEED_FILES)) {
        if (cache.has(key)) continue;
        const value = readJsonFile(file);
        if (value === undefined) continue;
        await set(key, value);
        console.log(`📦 Đã chuyển ${path.relative(ROOT, file)} lên database`);
    }

    await seedSayLogs();
    await syncSoundFiles();
    console.log(`✅ Database sẵn sàng (${process.env.TURSO_DATABASE_URL ? 'Turso' : 'cục bộ'})`);
}

// =========================
//  KV (dữ liệu JSON nhỏ)
// =========================
function get(key, fallback) {
    return cache.has(key) ? structuredClone(cache.get(key)) : fallback;
}

// Cập nhật bộ nhớ ngay, ghi lên database ở nền. Trả về promise để ai cần thì chờ
function set(key, value) {
    cache.set(key, structuredClone(value));
    const json = JSON.stringify(value);
    return queueWrite(() => client.execute({
        sql: 'INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        args: [key, json]
    }));
}

// =========================
//  FILE ÂM THANH SOUNDBOARD
// =========================
async function syncSoundFiles() {
    fs.mkdirSync(SOUND_DIR, { recursive: true });
    const localFiles = fs.readdirSync(SOUND_DIR).filter(file => SOUND_EXT.test(file));

    // Lần đầu: đẩy toàn bộ file đang có lên database
    if (!cache.get('sound_files_seeded')) {
        for (const file of localFiles) {
            await saveSoundFile(file, fs.readFileSync(path.join(SOUND_DIR, file)));
        }
        await set('sound_files_seeded', true);
        console.log(`📦 Đã chuyển ${localFiles.length} file âm thanh lên database`);
        return;
    }

    // Các lần sau: database là bản chuẩn → tải file thiếu/khác, xóa file đã bị xóa khỏi soundboard
    const { rows } = await client.execute('SELECT file, length(data) AS size FROM sound_files');
    const remote = new Map(rows.map(row => [row.file, Number(row.size)]));
    let downloaded = 0;
    let removed = 0;

    for (const [file, size] of remote) {
        const localPath = path.join(SOUND_DIR, file);
        if (fs.existsSync(localPath) && fs.statSync(localPath).size === size) continue;
        const result = await client.execute({ sql: 'SELECT data FROM sound_files WHERE file = ?', args: [file] });
        fs.writeFileSync(localPath, Buffer.from(result.rows[0].data));
        downloaded++;
    }

    for (const file of localFiles) {
        if (remote.has(file)) continue;
        fs.unlinkSync(path.join(SOUND_DIR, file));
        removed++;
    }

    console.log(`🔊 Soundboard: ${remote.size} file (tải về ${downloaded}, xóa ${removed})`);
}

function saveSoundFile(file, buffer) {
    return queueWrite(() => client.execute({
        sql: 'INSERT INTO sound_files (file, data) VALUES (?, ?) ON CONFLICT(file) DO UPDATE SET data = excluded.data',
        args: [file, buffer]
    }));
}

function deleteSoundFile(file) {
    return queueWrite(() => client.execute({ sql: 'DELETE FROM sound_files WHERE file = ?', args: [file] }));
}

// =========================
//  LOG /r say
// =========================
function addSayLog(guildId, log) {
    return queueWrite(() => client.batch([
        {
            sql: `INSERT INTO say_logs (guild_id, time, user_id, name, original_text, expanded_text)
                  VALUES (?, ?, ?, ?, ?, ?)`,
            args: [guildId, log.time, log.userId, log.name, log.originalText, log.expandedText]
        },
        {
            // Chỉ giữ MAX_SAY_LOGS_PER_GUILD dòng gần nhất mỗi server
            sql: `DELETE FROM say_logs WHERE guild_id = ? AND id NOT IN
                  (SELECT id FROM say_logs WHERE guild_id = ? ORDER BY id DESC LIMIT ?)`,
            args: [guildId, guildId, MAX_SAY_LOGS_PER_GUILD]
        }
    ], 'write'));
}

// Trả về limit dòng log gần nhất, cũ trước mới sau
async function getSayLogs(guildId, limit) {
    const { rows } = await client.execute({
        sql: `SELECT time, user_id, name, original_text, expanded_text FROM say_logs
              WHERE guild_id = ? ORDER BY id DESC LIMIT ?`,
        args: [guildId, limit]
    });
    return rows.reverse().map(row => ({
        time: Number(row.time),
        userId: row.user_id,
        name: row.name,
        originalText: row.original_text,
        expandedText: row.expanded_text
    }));
}

async function seedSayLogs() {
    if (cache.get('say_logs_seeded')) return;
    const logs = readJsonFile(SAY_LOGS_SEED_FILE) ?? {};
    let count = 0;
    for (const [guildId, entries] of Object.entries(logs)) {
        const statements = entries.slice(-MAX_SAY_LOGS_PER_GUILD).map(log => ({
            sql: `INSERT INTO say_logs (guild_id, time, user_id, name, original_text, expanded_text)
                  VALUES (?, ?, ?, ?, ?, ?)`,
            args: [guildId, log.time, log.userId ?? null, log.name ?? null, log.originalText ?? '', log.expandedText ?? '']
        }));
        if (statements.length) await client.batch(statements, 'write');
        count += statements.length;
    }
    await set('say_logs_seeded', true);
    if (count) console.log(`📦 Đã chuyển ${count} dòng log /r lên database`);
}

// Truy vấn trực tiếp (đọc) và ghi nhiều câu lệnh một lúc (ghi tuần tự cùng các lần ghi khác)
function query(sql, args = []) {
    return client.execute({ sql, args });
}

function writeBatch(statements) {
    if (statements.length === 0) return Promise.resolve();
    return queueWrite(() => client.batch(statements, 'write'));
}

module.exports = {
    init,
    query,
    writeBatch,
    get,
    set,
    saveSoundFile,
    deleteSoundFile,
    addSayLog,
    getSayLogs
};
