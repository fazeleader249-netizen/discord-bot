const { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } = require('discord.js');
const store = require('./store');
const stats = require('./stats');

// Kèo hẹn giờ của /hen: nhắc trước 15 phút, tới giờ xem ai đã vào voice, 1 giờ sau chốt sổ người trễ
// Lưu trên database nên bot khởi động lại vẫn nhắc đúng giờ

const KEY = 'meetups';
const MINUTE = 60 * 1000;
const CHECK_INTERVAL_MS = 20 * 1000;
const REMIND_BEFORE_MS = 15 * MINUTE;
// Trễ trong khoảng này thì bỏ qua
const GRACE_MS = 5 * MINUTE;
// Người bấm "Trễ chút" được vào muộn thêm chừng này
const LATE_ALLOWANCE_MS = 30 * MINUTE;
// Sau giờ hẹn chừng này thì chốt sổ, chưa vào coi như bùng
const CLOSE_AFTER_MS = 60 * MINUTE;
// Chốt sổ muộn hơn chừng này nghĩa là bot vừa bị tắt, không biết ai đã vào nên không phạt ai
const DOWNTIME_MS = 3 * MINUTE;

let timer = null;
let ticking = false;

// =========================
//  LƯU TRỮ
// =========================
// Mỗi kèo: { id, guildId, channelId, messageId, hostId, title, at, voiceChannelId,
//            people: { userId: 'join' | 'late' | 'busy' }, reminded, started, arrived: { userId: timestamp } }
function getMeetup(id) {
    return store.get(KEY, {})[id] ?? null;
}

function countOpen(guildId) {
    return Object.values(store.get(KEY, {})).filter(m => m.guildId === guildId).length;
}

// Đọc - sửa - ghi liền một mạch để hai người bấm nút cùng lúc không đè lên nhau
function updateMeetup(id, change) {
    const all = store.get(KEY, {});
    const meetup = all[id];
    if (!meetup) return null;
    change(meetup);
    store.set(KEY, all).catch(error => console.error('Không lưu được kèo:', error.message));
    return meetup;
}

function addMeetup(meetup) {
    const all = store.get(KEY, {});
    all[meetup.id] = meetup;
    return store.set(KEY, all);
}

function removeMeetup(id) {
    const all = store.get(KEY, {});
    const meetup = all[id] ?? null;
    if (meetup) {
        delete all[id];
        store.set(KEY, all).catch(error => console.error('Không xóa được kèo:', error.message));
    }
    return meetup;
}

// =========================
//  TIN NHẮN
// =========================
const mention = id => `<@${id}>`;
const seconds = ms => Math.floor(ms / 1000);
const idsOf = (meetup, answer) => Object.keys(meetup.people).filter(id => meetup.people[id] === answer);
const expectedIds = meetup => Object.keys(meetup.people).filter(id => meetup.people[id] !== 'busy');

function listNames(ids) {
    if (ids.length === 0) return '—';
    const shown = ids.slice(0, 30).map(mention).join(' ');
    return ids.length > 30 ? `${shown} +${ids.length - 30}` : shown;
}

// footer: dòng trạng thái khi kèo đã bắt đầu / bị hủy / chốt sổ, có footer thì bỏ nút bấm
function buildPayload(meetup, footer = null) {
    const place = meetup.voiceChannelId ? `<#${meetup.voiceChannelId}>` : 'kênh voice nào cũng được';
    const embed = new EmbedBuilder()
        .setColor(footer ? 0x6f7486 : 0xffcf4a)
        .setTitle(`⏰ ${meetup.title}`)
        .setDescription(`🕘 <t:${seconds(meetup.at)}:F> (<t:${seconds(meetup.at)}:R>)\n🔊 ${place}\n👤 Chủ kèo: ${mention(meetup.hostId)}`)
        .addFields(
            { name: `✅ Tham gia (${idsOf(meetup, 'join').length})`, value: listNames(idsOf(meetup, 'join')) },
            { name: `🐢 Trễ chút (${idsOf(meetup, 'late').length})`, value: listNames(idsOf(meetup, 'late')) },
            { name: `🙅 Bận (${idsOf(meetup, 'busy').length})`, value: listNames(idsOf(meetup, 'busy')) }
        )
        .setFooter({ text: footer ?? 'Trễ quá 5 phút là bị ghi sổ. Bấm "Trễ chút" thì được vào muộn 30 phút.' });
    if (footer) return { embeds: [embed], components: [] };

    const button = (action, label, emoji, style) => new ButtonBuilder()
        .setCustomId(`hen:${action}:${meetup.id}`).setLabel(label).setEmoji(emoji).setStyle(style);
    return {
        embeds: [embed],
        components: [new ActionRowBuilder().addComponents(
            button('join', 'Tham gia', '✅', ButtonStyle.Success),
            button('late', 'Trễ chút', '🐢', ButtonStyle.Primary),
            button('busy', 'Bận', '🙅', ButtonStyle.Secondary),
            button('cancel', 'Hủy kèo', '🗑️', ButtonStyle.Danger)
        )]
    };
}

async function getChannel(client, meetup) {
    return client.channels.cache.get(meetup.channelId) ??
        await client.channels.fetch(meetup.channelId).catch(() => null);
}

async function editOriginal(client, meetup, footer) {
    const channel = await getChannel(client, meetup);
    await channel?.messages.edit(meetup.messageId, buildPayload(meetup, footer))
        .catch(error => console.error('Không sửa được tin nhắn kèo:', error.message));
}

async function say(client, meetup, content, pingIds = []) {
    const channel = await getChannel(client, meetup);
    await channel?.send({
        content: content.slice(0, 2000),
        reply: { messageReference: meetup.messageId, failIfNotExists: false },
        allowedMentions: { users: pingIds.slice(0, 100), repliedUser: false }
    }).catch(error => console.error('Không gửi được tin nhắn kèo:', error.message));
}

// =========================
//  ĐIỂM DANH
// =========================
function isPresent(guild, meetup, userId) {
    const channelId = guild.voiceStates.cache.get(userId)?.channelId;
    if (!channelId || channelId === guild.afkChannelId) return false;
    return !meetup.voiceChannelId || channelId === meetup.voiceChannelId;
}

// Giờ vào voice thật. Vào từ trước khi bot khởi động thì không rõ giờ, coi như đúng giờ
function arrivalTime(guild, meetup, userId, now) {
    const session = stats.getVoiceSession(guild.id, userId);
    if (!session) return now;
    return session.approx ? meetup.at : Math.max(meetup.at, session.joinedAt);
}

function checkArrivals(guild, meetup, now) {
    const arrived = {};
    for (const id of expectedIds(meetup)) {
        if (!meetup.arrived[id] && isPresent(guild, meetup, id)) arrived[id] = arrivalTime(guild, meetup, id, now);
    }
    if (Object.keys(arrived).length === 0) return meetup;
    return updateMeetup(meetup.id, m => Object.assign(m.arrived, arrived)) ?? meetup;
}

// Số ms bị tính trễ, 0 nếu đúng giờ hoặc trong khoảng cho phép
function lateness(meetup, userId) {
    const allowance = meetup.people[userId] === 'late' ? LATE_ALLOWANCE_MS : 0;
    const late = meetup.arrived[userId] - meetup.at - allowance;
    return late > GRACE_MS ? late : 0;
}

const missingIds = meetup => expectedIds(meetup).filter(id => !meetup.arrived[id]);

// =========================
//  CÁC MỐC GIỜ
// =========================
async function remind(client, meetup) {
    updateMeetup(meetup.id, m => { m.reminded = true; });
    const ids = expectedIds(meetup);
    const place = meetup.voiceChannelId ? ` ở <#${meetup.voiceChannelId}>` : '';
    await say(client, meetup, `⏰ **${meetup.title}** bắt đầu <t:${seconds(meetup.at)}:R>${place}. Chuẩn bị đi ${ids.map(mention).join(' ')}!`, ids);
}

async function startMeetup(client, guild, meetup, now) {
    if (expectedIds(meetup).length < 2) {
        removeMeetup(meetup.id);
        await editOriginal(client, meetup, 'Kèo không đủ người');
        await say(client, meetup, `🥲 Tới giờ **${meetup.title}** mà không đủ người tham gia, hẹn kèo khác nhé ${mention(meetup.hostId)}.`);
        return;
    }

    meetup = updateMeetup(meetup.id, m => { m.started = true; m.reminded = true; });
    if (!meetup) return;
    meetup = checkArrivals(guild, meetup, now);
    const missing = missingIds(meetup);
    if (missing.length === 0) return closeMeetup(client, meetup, now);

    await editOriginal(client, meetup, 'Đã tới giờ hẹn, đang điểm danh');
    const present = Object.keys(meetup.arrived);
    const late = missing.filter(id => meetup.people[id] === 'late');
    const absent = missing.filter(id => meetup.people[id] !== 'late');
    const lines = [`🔔 **Tới giờ ${meetup.title}!**`];
    if (present.length) lines.push(`✅ Đã có mặt: ${present.map(mention).join(' ')}`);
    if (absent.length) lines.push(`👀 Chưa thấy đâu: ${absent.map(mention).join(' ')}, vào ngay kẻo bị ghi sổ!`);
    if (late.length) lines.push(`🐢 Đã xin trễ tới <t:${seconds(meetup.at + LATE_ALLOWANCE_MS)}:t>: ${late.map(mention).join(' ')}`);
    await say(client, meetup, lines.join('\n'), absent);
}

// Chốt sổ: ai cũng đã vào, hoặc hết 1 giờ
async function closeMeetup(client, meetup, now) {
    // Xóa trước khi ghi sổ để không bao giờ ghi một kèo hai lần
    if (!removeMeetup(meetup.id)) return;

    const wasDown = now - (meetup.at + CLOSE_AFTER_MS) > DOWNTIME_MS;
    const arrived = Object.keys(meetup.arrived);
    const late = arrived.filter(id => lateness(meetup, id) > 0).sort((a, b) => lateness(meetup, b) - lateness(meetup, a));
    const onTime = arrived.filter(id => lateness(meetup, id) === 0);
    const ghosts = wasDown ? [] : missingIds(meetup);

    for (const id of late) {
        stats.recordMetric(meetup.guildId, id, 'late_ms', lateness(meetup, id));
        stats.recordEvent(meetup.guildId, id, 'meetup', 'late');
    }
    for (const id of ghosts) {
        // Bùng kèo tính như trễ hết 1 giờ
        stats.recordMetric(meetup.guildId, id, 'late_ms', CLOSE_AFTER_MS);
        stats.recordEvent(meetup.guildId, id, 'meetup', 'ghost');
    }

    await editOriginal(client, meetup, wasDown && !meetup.started ? 'Kèo đã qua (bot bị tắt lúc tới giờ)' : 'Kèo đã chốt sổ');
    if (arrived.length === 0 && ghosts.length === 0) return;
    if (late.length === 0 && ghosts.length === 0) {
        if (!wasDown) await say(client, meetup, `🎉 **${meetup.title}**: ${onTime.map(mention).join(' ')} đủ mặt, không ai trễ. Hiếm có!`);
        return;
    }
    const lines = [`📋 **Chốt sổ kèo ${meetup.title}**`];
    if (onTime.length) lines.push(`✅ Đúng giờ: ${onTime.map(mention).join(' ')}`);
    if (late.length) lines.push(`🐢 Trễ: ${late.map(id => `${mention(id)} ${Math.round(lateness(meetup, id) / MINUTE)} phút`).join(', ')}`);
    if (ghosts.length) lines.push(`👻 Bùng kèo: ${ghosts.map(mention).join(' ')}`);
    await say(client, meetup, lines.join('\n'));
}

async function processMeetup(client, meetup, now) {
    const guild = client.guilds.cache.get(meetup.guildId);
    if (!guild) return;

    if (now >= meetup.at + CLOSE_AFTER_MS) {
        if (now - (meetup.at + CLOSE_AFTER_MS) <= DOWNTIME_MS) meetup = checkArrivals(guild, meetup, now);
        return closeMeetup(client, meetup, now);
    }
    if (now >= meetup.at) {
        if (!meetup.started) return startMeetup(client, guild, meetup, now);
        meetup = checkArrivals(guild, meetup, now);
        if (missingIds(meetup).length === 0) return closeMeetup(client, meetup, now);
        return;
    }
    if (!meetup.reminded && now >= meetup.at - REMIND_BEFORE_MS) return remind(client, meetup);
}

async function checkMeetups(client) {
    if (ticking) return;
    ticking = true;
    try {
        for (const meetup of Object.values(store.get(KEY, {}))) {
            try {
                // Đọc lại vì có thể vừa có người bấm nút trong lúc xử lý kèo trước
                const current = getMeetup(meetup.id);
                if (current) await processMeetup(client, current, Date.now());
            } catch (error) {
                console.error('Lỗi khi xử lý kèo hẹn:', error);
            }
        }
    } finally {
        ticking = false;
    }
}

// Gọi từ events/ready.js, sau stats.start()
function startMeetupSchedule(client) {
    if (timer) return;
    timer = setInterval(() => checkMeetups(client), CHECK_INTERVAL_MS);
    checkMeetups(client);
}

module.exports = {
    REMIND_BEFORE_MS,
    getMeetup,
    countOpen,
    addMeetup,
    updateMeetup,
    removeMeetup,
    expectedIds,
    buildPayload,
    say,
    startMeetupSchedule,
    checkMeetups
};
