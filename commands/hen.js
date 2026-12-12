const { SlashCommandBuilder, ChannelType, PermissionFlagsBits, escapeMarkdown } = require('discord.js');
const { parseTime } = require('../utils/parseTime');
const meetups = require('../utils/meetups');

// /hen: tạo kèo hẹn giờ vào voice. Nút bấm được xử lý ở handleButton (index.js gọi)
// nên bot khởi động lại thì tin nhắn cũ vẫn bấm được

const MINUTE = 60 * 1000;
const MAX_AHEAD_MS = 30 * 24 * 60 * MINUTE;
const MAX_OPEN_PER_GUILD = 10;

module.exports = {
    data: new SlashCommandBuilder()
        .setName('hen')
        .setDescription('Tạo kèo hẹn giờ: nhắc trước 15 phút, tới giờ điểm danh ai trễ')
        .addStringOption(option => option
            .setName('gio')
            .setDescription('Ví dụ: 21h, 9h tối mai, t7 20h30, 20h 25/12, 30 phút nữa')
            .setMaxLength(40)
            .setRequired(true))
        .addStringOption(option => option
            .setName('viec')
            .setDescription('Hẹn làm gì, ví dụ: Valorant')
            .setMaxLength(80)
            .setRequired(true))
        .addChannelOption(option => option
            .setName('kenh')
            .setDescription('Kênh voice phải vào (bỏ trống: kênh voice nào cũng được)')
            .addChannelTypes(ChannelType.GuildVoice)),

    handleButton,

    async execute(interaction) {
        const now = Date.now();
        const at = parseTime(interaction.options.getString('gio'), now);
        const title = escapeMarkdown(interaction.options.getString('viec').replace(/\s+/g, ' ').trim()) || 'Kèo bí ẩn';
        const fail = content => interaction.reply({ content, ephemeral: true });

        if (at === null) {
            return fail('❌ Bot không hiểu giờ này. Thử kiểu: `21h`, `9h tối mai`, `t7 20h30`, `20h 25/12`, `30 phút nữa`.');
        }
        if (at < now + MINUTE) return fail(`❌ <t:${Math.floor(at / 1000)}:F> đã qua hoặc gần quá rồi, chọn giờ khác nhé.`);
        if (at > now + MAX_AHEAD_MS) return fail('❌ Chỉ hẹn được trong vòng 30 ngày tới thôi nhé.');
        if (meetups.countOpen(interaction.guildId) >= MAX_OPEN_PER_GUILD) {
            return fail(`❌ Server đang có ${MAX_OPEN_PER_GUILD} kèo rồi, hủy bớt rồi tạo tiếp nhé.`);
        }

        // Bot phải tự gửi được tin nhắn trong kênh thì mới nhắc giờ được
        const sendPermission = interaction.channel?.isThread() ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages;
        if (!interaction.appPermissions?.has([PermissionFlagsBits.ViewChannel, sendPermission])) {
            return fail('❌ Bot không có quyền gửi tin nhắn trong kênh này nên không nhắc giờ được.');
        }

        const meetup = {
            id: interaction.id,
            guildId: interaction.guildId,
            channelId: interaction.channelId,
            messageId: null,
            hostId: interaction.user.id,
            title,
            at,
            voiceChannelId: interaction.options.getChannel('kenh')?.id ?? null,
            people: { [interaction.user.id]: 'join' },
            // Hẹn sát giờ quá thì khỏi nhắc trước
            reminded: at - now < meetups.REMIND_BEFORE_MS + 5 * MINUTE,
            started: false,
            arrived: {}
        };
        await interaction.reply({ ...meetups.buildPayload(meetup), allowedMentions: { parse: [] } });
        const message = await interaction.fetchReply();
        meetup.messageId = message.id;
        await meetups.addMeetup(meetup);
    }
};

async function handleButton(interaction) {
    const [, action, id] = interaction.customId.split(':');
    const meetup = meetups.getMeetup(id);
    if (!meetup) return interaction.reply({ content: 'ℹ️ Kèo này đã kết thúc hoặc bị hủy rồi.', ephemeral: true });
    if (meetup.started || Date.now() >= meetup.at) {
        return interaction.reply({ content: '🔔 Tới giờ rồi, không đổi được nữa. Vào voice luôn đi!', ephemeral: true });
    }

    if (action === 'cancel') return cancelMeetup(interaction, meetup);

    const userId = interaction.user.id;
    if (meetup.people[userId] === action) return interaction.deferUpdate();
    const updated = meetups.updateMeetup(id, m => { m.people[userId] = action; });
    await interaction.update({ ...meetups.buildPayload(updated), allowedMentions: { parse: [] } });
}

async function cancelMeetup(interaction, meetup) {
    const isHost = interaction.user.id === meetup.hostId;
    if (!isHost && !interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
        return interaction.reply({ content: '❌ Chỉ chủ kèo hoặc quản lý server mới hủy được.', ephemeral: true });
    }
    meetups.removeMeetup(meetup.id);
    await interaction.update(meetups.buildPayload(meetup, 'Kèo đã bị hủy'));

    // Báo cho những người đã nhận lời
    const others = meetups.expectedIds(meetup).filter(id => id !== interaction.user.id);
    if (others.length) {
        await meetups.say(interaction.client, meetup,
            `🗑️ Kèo **${meetup.title}** đã bị hủy, khỏi chờ nhé ${others.map(id => `<@${id}>`).join(' ')}.`, others);
    }
}
