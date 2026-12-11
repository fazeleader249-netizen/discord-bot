const { SlashCommandBuilder } = require('discord.js');
const store = require('../utils/store');

// Ai bật TTS thì tin nhắn họ gõ trong chat của kênh voice sẽ được bot đọc to
// Lưu trên database theo server: { guildId: [userId, ...] }
function loadTtsUsers() {
    return store.get('tts_users', {});
}

function isTtsEnabled(guildId, userId) {
    return loadTtsUsers()[guildId]?.includes(userId) ?? false;
}

function setTtsEnabled(guildId, userId, enabled) {
    const ttsUsers = loadTtsUsers();
    const users = new Set(ttsUsers[guildId] ?? []);
    if (enabled) users.add(userId);
    else users.delete(userId);
    ttsUsers[guildId] = [...users];
    return store.set('tts_users', ttsUsers);
}

module.exports = {
    data: new SlashCommandBuilder()
        .setName('tts')
        .setDescription('Have the bot read your messages aloud in voice (for when you have no mic)')
        .addSubcommand(subcommand =>
            subcommand
                .setName('on')
                .setDescription("Read aloud what you type in a voice channel's chat")
        )
        .addSubcommand(subcommand =>
            subcommand
                .setName('off')
                .setDescription('Stop reading your messages aloud')
        )
        .addSubcommand(subcommand =>
            subcommand
                .setName('list')
                .setDescription('Show who has TTS turned on')
        ),

    isTtsEnabled,

    async execute(interaction) {
        const guildId = interaction.guildId;
        const userId = interaction.user.id;

        switch (interaction.options.getSubcommand()) {
            case 'on':
                await setTtsEnabled(guildId, userId, true);
                return interaction.reply({
                    content: "🔊 TTS is **on**. While you're in a voice channel, whatever you type in that channel's chat will be read aloud.\n" +
                        'Use `/tts off` to turn it off.',
                    ephemeral: true
                });

            case 'off':
                await setTtsEnabled(guildId, userId, false);
                return interaction.reply({ content: '🔇 TTS is **off**, your messages will no longer be read aloud.', ephemeral: true });

            case 'list': {
                const users = loadTtsUsers()[guildId] ?? [];
                const content = users.length
                    ? `🔊 TTS is on for: ${users.map(id => `<@${id}>`).join(', ')}`
                    : '🔇 Nobody has TTS turned on.';
                return interaction.reply({ content, ephemeral: true });
            }
        }
    }
};
