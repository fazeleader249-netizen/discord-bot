const {
    joinVoiceChannel,
    getVoiceConnection,
    entersState,
    VoiceConnectionStatus
} = require('@discordjs/voice');

// Ghim bot ở 1 kênh thoại: trong lúc ghim bot chỉ ở kênh đó, hết hạn thì tự bỏ ghim
const PIN_DURATION_MS = 2 * 60 * 60 * 1000;
// Chờ một chút trước khi kéo bot về kênh ghim (tránh giành nhau khi đang chuyển kênh)
const REJOIN_DELAY_MS = 2000;

// guildId -> { channelId, pinnedBy, expiresAt, textChannelId, timer }
// Lưu trong bộ nhớ: bot khởi động lại thì mất ghim
const pins = new Map();

function getPin(guildId) {
    return pins.get(guildId) || null;
}

function isPinnedChannel(guildId, channelId) {
    return getPin(guildId)?.channelId === channelId;
}

// Trả về câu báo lỗi nếu người dùng không ở kênh đang ghim, null nếu được dùng
function checkPinnedChannel(member) {
    const pin = getPin(member?.guild?.id);
    if (!pin || member.voice?.channelId === pin.channelId) return null;
    return `📌 The bot is pinned to <#${pin.channelId}>, join that channel to use it!`;
}

async function joinChannel(channel) {
    const connection = joinVoiceChannel({
        channelId: channel.id,
        guildId: channel.guild.id,
        adapterCreator: channel.guild.voiceAdapterCreator
    });
    await entersState(connection, VoiceConnectionStatus.Ready, 20_000);
    return connection;
}

// Ghim (hoặc gia hạn) bot ở kênh thoại. Lỗi khi vào kênh thì giữ nguyên ghim cũ và ném lỗi
async function pinChannel(channel, user, textChannel) {
    const guildId = channel.guild.id;
    const previous = pins.get(guildId);

    // Đặt ghim trước khi chuyển kênh để không bị kéo về kênh ghim cũ
    const pin = {
        channelId: channel.id,
        pinnedBy: user.id,
        expiresAt: Date.now() + PIN_DURATION_MS,
        textChannelId: textChannel?.id ?? null,
        timer: null
    };
    pins.set(guildId, pin);

    try {
        await joinChannel(channel);
    } catch (error) {
        if (previous) pins.set(guildId, previous);
        else pins.delete(guildId);
        throw error;
    }

    if (previous) clearTimeout(previous.timer);
    pin.timer = setTimeout(() => expirePin(channel.guild, pin), PIN_DURATION_MS);
    return pin;
}

// Bỏ ghim. Kênh không còn ai thì bot rời luôn. Trả về ghim vừa bỏ (null nếu không có)
function unpinChannel(guild) {
    const pin = pins.get(guild.id);
    if (!pin) return null;

    clearTimeout(pin.timer);
    pins.delete(guild.id);
    leaveIfEmpty(guild, pin.channelId);
    return pin;
}

function leaveIfEmpty(guild, channelId) {
    const connection = getVoiceConnection(guild.id);
    if (!connection || connection.joinConfig.channelId !== channelId) return;

    const channel = guild.channels.cache.get(channelId);
    const humans = channel?.members.filter(m => !m.user.bot).size ?? 0;
    if (humans === 0) {
        connection.destroy();
        console.log('Bot rời kênh sau khi bỏ ghim vì không còn ai.');
    }
}

async function notify(guild, pin, content) {
    const textChannel = pin.textChannelId && guild.channels.cache.get(pin.textChannelId);
    if (!textChannel?.isTextBased?.()) return;
    await textChannel.send({ content, allowedMentions: { parse: [] } }).catch(() => {});
}

async function expirePin(guild, pin) {
    if (pins.get(guild.id) !== pin) return;
    unpinChannel(guild);
    console.log(`⏰ Hết hạn ghim kênh ${pin.channelId} ở server ${guild.name}`);
    await notify(guild, pin, `⏰ Time's up, the bot has been unpinned from <#${pin.channelId}>.`);
}

// Gọi khi bot bị chuyển kênh / bị ngắt: đang ghim thì kéo bot về kênh ghim
function handleBotVoiceChange(newState) {
    const guild = newState.guild;
    const pin = getPin(guild.id);
    if (!pin || newState.channelId === pin.channelId) return;

    setTimeout(async () => {
        if (pins.get(guild.id) !== pin) return;
        if (guild.members.me?.voice?.channelId === pin.channelId) return;

        const channel = guild.channels.cache.get(pin.channelId);
        if (!channel) {
            unpinChannel(guild);
            await notify(guild, pin, '📌 The pinned voice channel no longer exists, the bot has been unpinned.');
            return;
        }

        try {
            await joinChannel(channel);
            console.log(`📌 Đã kéo bot về kênh ghim: ${channel.name}`);
        } catch (error) {
            console.error('Không vào lại được kênh ghim:', error);
        }
    }, REJOIN_DELAY_MS);
}

module.exports = {
    PIN_DURATION_MS,
    getPin,
    isPinnedChannel,
    checkPinnedChannel,
    pinChannel,
    unpinChannel,
    handleBotVoiceChange
};
