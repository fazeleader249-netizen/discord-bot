const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const ffmpegPath = require('ffmpeg-static');
const { ChannelType, PermissionFlagsBits } = require('discord.js');
const {
    joinVoiceChannel,
    createAudioPlayer,
    createAudioResource,
    entersState,
    AudioPlayerStatus,
    NoSubscriberBehavior,
    VoiceConnectionStatus
} = require('@discordjs/voice');
const { getPin } = require('./voicePin');

// Lễ trao giải trong voice: bot đọc bảng vinh danh như MC, có tiếng trống trước mỗi danh hiệu
// Cả buổi được ghép sẵn thành 1 file rồi mới phát để không bị khựng giữa các câu

const SOUNDS_DIR = path.join(__dirname, '../sounds');
const DRUMROLL = path.join(SOUNDS_DIR, 'drumroll.mp3');
const TADA = path.join(SOUNDS_DIR, 'tada.mp3');
const TTS_MAX_CHARS = 180;
const MAX_DURATION_MS = 6 * 60 * 1000;

// guildId -> { player, ended: Promise } của buổi trao giải đang diễn ra
const active = new Map();

function isCeremonyActive(guildId) {
    return active.has(guildId);
}

// Hàng đợi đọc (/r, /tts, /khen...) chờ trao giải xong mới đọc tiếp
async function waitForCeremony(guildId) {
    while (active.has(guildId)) await active.get(guildId).ended;
}

// Trả về true nếu có buổi trao giải vừa bị dừng
function stopCeremony(guildId) {
    const session = active.get(guildId);
    if (!session) return false;
    session.stopped = true;
    session.player?.stop(true);
    return true;
}

// =========================
//  CHỌN KÊNH VOICE
// =========================
function canSpeakIn(channel) {
    const perms = channel.permissionsFor(channel.guild.members.me);
    return Boolean(perms?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect, PermissionFlagsBits.Speak]));
}

function countHumans(channel) {
    return channel.members.filter(m => !m.user.bot).size;
}

// Kênh voice đông người nhất mà bot vào được. Đang ghim thì chỉ dùng kênh ghim
function findAudienceChannel(guild) {
    const pin = getPin(guild.id);
    const channels = [...guild.channels.cache.values()].filter(channel =>
        channel.type === ChannelType.GuildVoice &&
        channel.id !== guild.afkChannelId &&
        (!pin || pin.channelId === channel.id) &&
        countHumans(channel) > 0 &&
        canSpeakIn(channel));
    return channels.reduce((best, channel) => (!best || countHumans(channel) > countHumans(best) ? channel : best), null);
}

// =========================
//  LỜI DẪN
// =========================
// Đổi số liệu trên ảnh thành câu đọc được: "0h–5h" → "0 giờ đến 5 giờ", "3/7 ngày" → "3 trên 7 ngày"
function toSpeech(text) {
    return text
        .replace(/(\d+)h[–-](\d+)h/g, '$1 giờ đến $2 giờ')
        .replace(/(\d+)\/(\d+)/g, '$1 trên $2')
        .replace(/\/random/g, 'lệnh random')
        .replace(/[()]/g, ', ')
        .replace(/\s+,/g, ',')
        .replace(/[,\s]+$/, '')
        .trim();
}

// Đọc từ danh hiệu cuối bảng lên, Vua Voice để sau cùng
function buildScript(result) {
    const label = result.period === 'month' ? 'tháng' : 'tuần';
    const script = [
        { file: TADA, volume: 0.5 },
        { say: `Xin chào cả nhà! Lễ trao giải ${label} này xin được phép bắt đầu!` }
    ];
    const order = [...result.awards].reverse();
    order.forEach((award, i) => {
        const last = i === order.length - 1 && order.length > 1;
        script.push(
            { say: `${last ? 'Và giải cuối cùng! ' : ''}Danh hiệu ${award.title} thuộc về...` },
            { file: DRUMROLL, volume: 0.6 },
            { say: `${award.name}! ${toSpeech(award.statText)}.` }
        );
        if (award.roast) script.push({ say: award.roast });
        if (last) script.push({ file: TADA, volume: 0.5 });
    });
    script.push({ say: `Xin chúc mừng tất cả! Hẹn gặp lại anh em ${label} sau!` });
    return script;
}

// =========================
//  TẠO FILE ÂM THANH
// =========================
function splitText(text) {
    const parts = [];
    let current = '';
    for (const word of text.split(/\s+/)) {
        if (current && current.length + word.length + 1 > TTS_MAX_CHARS) {
            parts.push(current);
            current = '';
        }
        current = current ? `${current} ${word}` : word;
    }
    if (current) parts.push(current);
    return parts;
}

// Cùng giọng Google với /r say, nhưng có timeout và kiểm tra lỗi HTTP
async function fetchSpeech(text) {
    const chunks = [];
    for (const part of splitText(text)) {
        const params = new URLSearchParams({ ie: 'UTF-8', client: 'tw-ob', tl: 'vi', q: part });
        const res = await fetch(`https://translate.google.com/translate_tts?${params}`, {
            headers: { 'User-Agent': 'Mozilla/5.0' },
            signal: AbortSignal.timeout(10_000)
        });
        if (!res.ok || !res.headers.get('content-type')?.startsWith('audio/')) {
            throw new Error(`Không tạo được giọng đọc (HTTP ${res.status})`);
        }
        chunks.push(Buffer.from(await res.arrayBuffer()));
    }
    return Buffer.concat(chunks);
}

function runFfmpeg(args) {
    return new Promise((resolve, reject) => {
        const ff = spawn(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
        let stderr = '';
        ff.stderr.on('data', data => { stderr += data; });
        ff.on('error', reject);
        ff.on('close', code => (code === 0 ? resolve() : reject(new Error(stderr || `ffmpeg exit code ${code}`))));
    });
}

// Trả về { file, cleanup }, gọi cleanup() sau khi phát xong
async function renderCeremony(result) {
    const script = buildScript(result);
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'trao-giai-'));
    const cleanup = () => fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});

    try {
        const inputs = [];
        const filters = [];
        for (const [i, part] of script.entries()) {
            let { file } = part;
            if (part.say) {
                file = path.join(dir, `${i}.mp3`);
                await fs.promises.writeFile(file, await fetchSpeech(part.say));
            }
            inputs.push('-i', file);
            filters.push(`[${i}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,` +
                `volume=${part.volume ?? 1},apad=pad_dur=0.25[a${i}]`);
        }
        const labels = script.map((_, i) => `[a${i}]`).join('');
        const file = path.join(dir, 'ceremony.mp3');
        await runFfmpeg([
            ...inputs,
            '-filter_complex', `${filters.join(';')};${labels}concat=n=${script.length}:v=0:a=1[out]`,
            '-map', '[out]', '-b:a', '128k', file
        ]);
        return { file, cleanup };
    } catch (error) {
        await cleanup();
        throw error;
    }
}

// =========================
//  PHÁT TRONG VOICE
// =========================
// Đọc bảng vinh danh trong kênh voice, chờ tới khi đọc xong
// Trả về false nếu không đọc được hoặc đang có buổi khác, lỗi chỉ ghi log để ảnh vẫn được gửi
async function runCeremony(voiceChannel, result) {
    const guildId = voiceChannel.guild.id;
    if (active.has(guildId)) return false;

    const session = { player: null, stopped: false };
    let finish;
    session.ended = new Promise(resolve => { finish = resolve; });
    active.set(guildId, session);

    let audio = null;
    let connection = null;
    let previousPlayer = null;
    try {
        audio = await renderCeremony(result);
        if (session.stopped) return false;

        connection = joinVoiceChannel({
            channelId: voiceChannel.id,
            guildId,
            adapterCreator: voiceChannel.guild.voiceAdapterCreator
        });
        await entersState(connection, VoiceConnectionStatus.Ready, 20_000);
        if (session.stopped) return false;

        // Mất người nghe (bot bị đá, kênh trống nên bot rời) thì dừng luôn, không treo
        const player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Stop } });
        player.on('error', error => console.error('Lỗi khi phát lễ trao giải:', error));
        session.player = player;

        // Đang phát dở thứ khác thì tạm dừng nó, trao giải xong phát tiếp
        previousPlayer = connection.state.subscription?.player ?? null;
        connection.subscribe(player);
        player.play(createAudioResource(audio.file));
        await entersState(player, AudioPlayerStatus.Idle, MAX_DURATION_MS);
        return true;
    } catch (error) {
        console.error('Không đọc được lễ trao giải trong voice:', error);
        session.player?.stop(true);
        return false;
    } finally {
        if (previousPlayer && connection.state.status === VoiceConnectionStatus.Ready &&
            connection.state.subscription?.player === session.player) {
            connection.subscribe(previousPlayer);
        }
        active.delete(guildId);
        finish();
        await audio?.cleanup();
    }
}

module.exports = {
    isCeremonyActive,
    waitForCeremony,
    stopCeremony,
    canSpeakIn,
    findAudienceChannel,
    runCeremony,
    renderCeremony,
    buildScript
};
