const { SlashCommandBuilder, ChannelType, PermissionFlagsBits, AttachmentBuilder } = require('discord.js');
const store = require('../utils/store');
const { computeAwards, renderAwards, fetchImage } = require('../utils/awards');
const { addRoasts } = require('../utils/awardRoast');
const awardRoles = require('../utils/awardRoles');
const { isCeremonyActive, canSpeakIn, findAudienceChannel, runCeremony } = require('../utils/ceremony');
const { checkPinnedChannel } = require('../utils/voicePin');
const { isKaraokeActive } = require('./karaoke');

// /vinhdanh: gửi ảnh bảng vinh danh, danh hiệu tính từ số liệu thật (thời gian voice, soundboard, /random...)
// Lời khịa do Gemini viết, bot có thể vào voice đọc trao giải như MC
// Tối Chủ nhật 21h hằng tuần: tự gửi vào một kênh và trao role danh hiệu (nếu bật)

const AUTO_KEY = 'awards_auto';            // { guildId: { channelId, setBy } }
const LAST_POSTED_KEY = 'awards_last_posted'; // { guildId: 'YYYY-MM-DD' } ngày Chủ nhật đã gửi
const AUTO_HOUR_VN = 21;
const CHECK_INTERVAL_MS = 60 * 1000;
const MAX_BACKGROUND_BYTES = 10 * 1024 * 1024;
let scheduleTimer = null;

function vnNow() {
    return new Date(Date.now() + 7 * 60 * 60 * 1000);
}

async function buildMessage(guild, period, background) {
    const result = await computeAwards(guild, period);
    if (result.awards.length === 0) return null;
    await addRoasts(guild.id, result);
    const image = await renderAwards(guild, result, { background });
    const label = period === 'month' ? 'tháng' : 'tuần';
    const winners = [...new Set(result.awards.map(a => a.member.id))];
    return {
        content: `🏆 **Bảng vinh danh ${label} này!** Chúc mừng ${winners.map(id => `<@${id}>`).join(' ')} 🎉`,
        files: [new AttachmentBuilder(image, { name: 'vinh-danh.png' })],
        winners,
        result
    };
}

// =========================
//  TỐI CHỦ NHẬT
// =========================
async function checkSchedule(client) {
    const now = vnNow();
    if (now.getUTCDay() !== 0 || now.getUTCHours() < AUTO_HOUR_VN) return;
    const today = now.toISOString().slice(0, 10);

    const auto = store.get(AUTO_KEY, {});
    const lastPosted = store.get(LAST_POSTED_KEY, {});
    const due = [...new Set([...Object.keys(auto), ...awardRoles.enabledGuildIds()])]
        .filter(guildId => lastPosted[guildId] !== today);
    if (due.length === 0) return;

    // Đánh dấu trước khi làm để lần kiểm tra sau không trao giải lặp lại
    for (const guildId of due) lastPosted[guildId] = today;
    await store.set(LAST_POSTED_KEY, lastPosted);

    await Promise.all(due.map(async guildId => {
        try {
            const guild = client.guilds.cache.get(guildId);
            if (guild) await runWeekly(guild, guild.channels.cache.get(auto[guildId]?.channelId));
        } catch (error) {
            console.error('Lỗi khi trao giải tuần:', error);
        }
    }));
}

// Có người trong voice thì đọc trao giải trước, rồi mới gửi ảnh để khỏi lộ kết quả
async function runWeekly(guild, textChannel) {
    const message = await buildMessage(guild, 'week');
    const awards = message?.result.awards ?? [];

    if (message && textChannel) {
        const voiceChannel = isKaraokeActive(guild.id) ? null : findAudienceChannel(guild);
        if (voiceChannel) {
            await textChannel.send(`🎙️ Lễ trao giải tuần này bắt đầu trong <#${voiceChannel.id}>, vào nghe ngay! Ảnh vinh danh sẽ lên sau khi đọc xong.`)
                .catch(error => console.error('Không báo được lễ trao giải:', error.message));
            await runCeremony(voiceChannel, message.result);
        }
    }

    // Tuần này không đủ số liệu thì danh hiệu tuần trước cũng hết hạn
    let roleNote = '';
    if (awardRoles.isEnabled(guild.id)) {
        const { given } = await awardRoles.applyRoles(guild, awards);
        if (given) roleNote = '\n👑 Role danh hiệu đã về tay chủ mới, giữ tới Chủ nhật tuần sau.';
    }

    if (message && textChannel) {
        await textChannel.send({
            content: message.content + roleNote,
            files: message.files,
            allowedMentions: { users: message.winners }
        });
    }
}

function startAwardsSchedule(client) {
    if (scheduleTimer) return;
    scheduleTimer = setInterval(() => {
        checkSchedule(client).catch(error => console.error('Lỗi lịch bảng vinh danh:', error));
    }, CHECK_INTERVAL_MS);
}

// =========================
//  COMMAND
// =========================
module.exports = {
    startAwardsSchedule,
    data: new SlashCommandBuilder()
        .setName('vinhdanh')
        .setDescription('Bảng vinh danh: danh hiệu tính từ số liệu thật của server')
        .addSubcommand(sub => sub
            .setName('xem')
            .setDescription('Gửi ảnh bảng vinh danh ngay bây giờ')
            .addStringOption(option => option
                .setName('khoang')
                .setDescription('Tính trong bao lâu (mặc định 7 ngày qua)')
                .addChoices(
                    { name: '7 ngày qua', value: 'week' },
                    { name: '30 ngày qua', value: 'month' }
                ))
            .addAttachmentOption(option => option
                .setName('nen')
                .setDescription('Ảnh nền cho bảng vinh danh (tùy chọn)'))
            .addBooleanOption(option => option
                .setName('doc')
                .setDescription('Bot vào kênh voice của bạn đọc trao giải như MC rồi mới hiện ảnh')))
        .addSubcommand(sub => sub
            .setName('tudong')
            .setDescription(`Tự gửi bảng vinh danh tuần vào một kênh lúc ${AUTO_HOUR_VN}h tối Chủ nhật`)
            .addChannelOption(option => option
                .setName('kenh')
                .setDescription('Kênh chat để gửi')
                .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
                .setRequired(true)))
        .addSubcommand(sub => sub
            .setName('role')
            .setDescription('Bật/tắt role danh hiệu: người thắng giữ role tới Chủ nhật tuần sau')
            .addBooleanOption(option => option
                .setName('bat')
                .setDescription('Bật: bot tạo role và trao ngay. Tắt: bot xóa các role danh hiệu')
                .setRequired(true)))
        .addSubcommand(sub => sub
            .setName('tat')
            .setDescription('Tắt tự gửi bảng vinh danh hằng tuần')),

    async execute(interaction) {
        const sub = interaction.options.getSubcommand();
        if (sub === 'tudong') return handleAuto(interaction);
        if (sub === 'tat') return handleOff(interaction);
        if (sub === 'role') return handleRole(interaction);
        return handleShow(interaction);
    }
};

async function handleShow(interaction) {
    const period = interaction.options.getString('khoang') || 'week';
    const attachment = interaction.options.getAttachment('nen');
    const voiceChannel = interaction.options.getBoolean('doc') ? interaction.member.voice?.channel : null;

    if (attachment) {
        if (!attachment.contentType?.startsWith('image/')) {
            return interaction.reply({ content: '❌ Ảnh nền phải là file ảnh (png, jpg, webp...).', ephemeral: true });
        }
        if (attachment.size > MAX_BACKGROUND_BYTES) {
            return interaction.reply({ content: '❌ Ảnh nền tối đa 10MB thôi nhé.', ephemeral: true });
        }
    }

    if (interaction.options.getBoolean('doc')) {
        const error = checkCanRead(interaction, voiceChannel);
        if (error) return interaction.reply({ content: error, ephemeral: true });
    }

    await interaction.deferReply();

    let background = null;
    if (attachment) {
        background = await fetchImage(attachment.url);
        if (!background) {
            return interaction.editReply('❌ Không đọc được ảnh nền, thử ảnh khác nhé (png hoặc jpg).');
        }
    }

    const message = await buildMessage(interaction.guild, period, background);
    if (!message) {
        return interaction.editReply('😴 Chưa đủ số liệu để trao giải. Mọi người vào voice, bấm soundboard nhiều lên rồi quay lại nhé!');
    }
    let note = '';
    if (voiceChannel) {
        await interaction.editReply(`🎙️ Đang trao giải trong <#${voiceChannel.id}>, ảnh sẽ hiện sau khi đọc xong...`);
        const done = await runCeremony(voiceChannel, message.result);
        if (!done) note = '\n⚠️ Bot không đọc được trong voice, xem tạm ảnh nhé.';
    }
    await interaction.editReply({
        content: message.content + note,
        files: message.files,
        allowedMentions: { parse: [] }
    });
}

// Trả về câu báo lỗi nếu chưa đọc trao giải trong voice được
function checkCanRead(interaction, voiceChannel) {
    if (!voiceChannel) return '🔇 Bạn cần vào voice channel trước thì bot mới đọc được!';
    const pinError = checkPinnedChannel(interaction.member);
    if (pinError) return pinError;
    if (!canSpeakIn(voiceChannel)) return `❌ Bot không có quyền vào hoặc nói trong <#${voiceChannel.id}>.`;
    if (isKaraokeActive(interaction.guildId)) return '🎤 Đang karaoke, đợi hát xong rồi trao giải nhé!';
    if (isCeremonyActive(interaction.guildId)) return '🎙️ Đang có lễ trao giải rồi, đợi đọc xong nhé!';
    return null;
}

async function handleAuto(interaction) {
    const channel = interaction.options.getChannel('kenh');
    const me = interaction.guild.members.me;
    const perms = channel.permissionsFor(me);
    if (!perms?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.AttachFiles])) {
        return interaction.reply({ content: `❌ Bot không có quyền gửi tin nhắn kèm ảnh trong <#${channel.id}>.`, ephemeral: true });
    }

    const auto = store.get(AUTO_KEY, {});
    auto[interaction.guildId] = { channelId: channel.id, setBy: interaction.user.id };
    await store.set(AUTO_KEY, auto);
    await interaction.reply({
        content: `✅ Từ giờ bot sẽ gửi bảng vinh danh tuần vào <#${channel.id}> lúc ${AUTO_HOUR_VN}h tối Chủ nhật hằng tuần.\n` +
            '🎙️ Lúc đó có người trong voice thì bot vào đọc trao giải trước rồi mới gửi ảnh.',
        allowedMentions: { parse: [] }
    });
}

async function handleOff(interaction) {
    const auto = store.get(AUTO_KEY, {});
    if (!auto[interaction.guildId]) {
        return interaction.reply({ content: 'ℹ️ Chưa bật tự gửi bảng vinh danh.', ephemeral: true });
    }
    delete auto[interaction.guildId];
    await store.set(AUTO_KEY, auto);
    await interaction.reply('🛑 Đã tắt tự gửi bảng vinh danh hằng tuần.');
}

async function handleRole(interaction) {
    const { guild } = interaction;
    if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageRoles)) {
        return interaction.reply({ content: '❌ Bạn cần quyền **Manage Roles** để bật/tắt role danh hiệu.', ephemeral: true });
    }
    if (!awardRoles.canManageRoles(guild)) {
        return interaction.reply({
            content: '❌ Bot chưa có quyền **Manage Roles**. Vào Server Settings → Roles, bật quyền này cho role của bot rồi thử lại nhé.',
            ephemeral: true
        });
    }

    if (!interaction.options.getBoolean('bat')) {
        if (!awardRoles.isEnabled(guild.id)) {
            return interaction.reply({ content: 'ℹ️ Chưa bật role danh hiệu.', ephemeral: true });
        }
        await interaction.deferReply();
        const left = await awardRoles.removeRoles(guild);
        return interaction.editReply({
            content: left.length
                ? `🛑 Đã tắt role danh hiệu, nhưng không xóa được ${left.map(id => `<@&${id}>`).join(' ')}. Bạn xóa tay giúp nhé.`
                : '🛑 Đã tắt role danh hiệu và xóa các role bot đã tạo.',
            allowedMentions: { parse: [] }
        });
    }

    await interaction.deferReply();
    const { awards } = await computeAwards(guild, 'week');
    const { given, failed } = await awardRoles.applyRoles(guild, awards);
    const lines = [`👑 Đã bật role danh hiệu, trao lại lúc ${AUTO_HOUR_VN}h tối Chủ nhật hằng tuần.`];
    lines.push(given ? `Theo số liệu 7 ngày qua, đã trao ${given} role.` : 'Hiện chưa đủ số liệu để trao role nào.');
    if (failed) lines.push(`⚠️ ${failed} role bị lỗi. Kiểm tra role của bot có nằm trên các role danh hiệu không nhé.`);
    await interaction.editReply(lines.join('\n'));
}
