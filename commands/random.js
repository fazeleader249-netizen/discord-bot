const { SlashCommandBuilder } = require('discord.js');
const { enqueueSpeech, getDisplayName } = require('./repeatAfterMe');
const { isKaraokeActive } = require('./karaoke');
const { checkPinnedChannel } = require('../utils/voicePin');
const stats = require('../utils/stats');

// Thời gian "đánh trống" trước khi công bố người được chọn
const DRUMROLL_MS = 2000;
const MAX_REASON_LENGTH = 100;

module.exports = {
    data: new SlashCommandBuilder()
        .setName('random')
        .setDescription('Randomly pick one person in your voice channel')
        .addStringOption(option =>
            option.setName('reason')
                .setDescription('What are they picked for? (e.g. "rửa bát", "trả tiền trà sữa")')
                .setMaxLength(MAX_REASON_LENGTH)
        ),

    async execute(interaction) {
        const voiceChannel = interaction.member?.voice?.channel;
        if (!voiceChannel) {
            return interaction.reply({ content: '❌ Join a voice channel first!', ephemeral: true });
        }

        const candidates = [...voiceChannel.members.filter(m => !m.user.bot).values()];
        const chosen = candidates[Math.floor(Math.random() * candidates.length)];
        const reason = interaction.options.getString('reason')?.trim();
        stats.recordEvent(interaction.guildId, chosen.id, 'picked', 'random');

        await interaction.reply(`🥁 Picking someone in <#${voiceChannel.id}>${reason ? ` for **${reason}**` : ''}...`);
        await new Promise(resolve => setTimeout(resolve, DRUMROLL_MS));

        const lonely = candidates.length === 1 ? ' (you were the only one here 😏)' : '';
        await interaction.editReply({
            content: `🎯 <@${chosen.id}> got picked${reason ? ` for **${reason}**` : ''}!${lonely}`,
            allowedMentions: { users: [chosen.id] }
        });

        // Đọc tên trong voice (bỏ qua nếu đang karaoke hoặc bot đang ghim ở kênh khác)
        if (isKaraokeActive(interaction.guildId) || checkPinnedChannel(interaction.member)) return;
        const name = getDisplayName(chosen);
        const speech = reason ? `${reason}. Người được chọn là ${name}` : `Người được chọn là ${name}`;
        await enqueueSpeech(voiceChannel, interaction.member, speech);
    }
};
