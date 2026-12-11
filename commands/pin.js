const { SlashCommandBuilder, ChannelType, PermissionsBitField } = require('discord.js');
const { getPin, pinChannel, unpinChannel, PIN_DURATION_MS } = require('../utils/voicePin');
const { isKaraokeActive, getKaraokeChannelId } = require('./karaoke');

const PIN_HOURS = PIN_DURATION_MS / (60 * 60 * 1000);

function formatExpiry(expiresAt) {
    const seconds = Math.floor(expiresAt / 1000);
    return `<t:${seconds}:t> (<t:${seconds}:R>)`;
}

module.exports = {
    data: new SlashCommandBuilder()
        .setName('pin')
        .setDescription(`Pin the bot to a voice channel (auto-unpins after ${PIN_HOURS} hours)`)
        .addSubcommand(subcommand =>
            subcommand
                .setName('set')
                .setDescription('Pin the bot to a voice channel, it will only stay there')
                .addChannelOption(option =>
                    option.setName('channel')
                        .setDescription('Voice channel to pin the bot to')
                        .setRequired(true)
                        .addChannelTypes(ChannelType.GuildVoice)
                )
        )
        .addSubcommand(subcommand =>
            subcommand
                .setName('remove')
                .setDescription('Unpin the bot from its voice channel')
        )
        .addSubcommand(subcommand =>
            subcommand
                .setName('status')
                .setDescription('Show which voice channel the bot is pinned to')
        ),

    async execute(interaction) {
        switch (interaction.options.getSubcommand()) {
            case 'set':
                return handlePin(interaction);
            case 'remove':
                return handleUnpin(interaction);
            case 'status':
                return handleShow(interaction);
        }
    }
};

async function handlePin(interaction) {
    const channel = interaction.options.getChannel('channel');
    const guild = interaction.guild;

    const perms = channel.permissionsFor(guild.members.me);
    if (!perms?.has([PermissionsBitField.Flags.Connect, PermissionsBitField.Flags.Speak]) || !channel.joinable) {
        return interaction.reply({
            content: `❌ The bot can't join or speak in <#${channel.id}> (missing permissions or the channel is full).`,
            ephemeral: true
        });
    }

    if (isKaraokeActive(guild.id) && getKaraokeChannelId(guild.id) !== channel.id) {
        return interaction.reply({
            content: '🎤 Karaoke is running in another channel, wait until it ends before pinning!',
            ephemeral: true
        });
    }

    const renewing = getPin(guild.id)?.channelId === channel.id;

    await interaction.deferReply();
    let pin;
    try {
        pin = await pinChannel(channel, interaction.user, interaction.channel);
    } catch (error) {
        console.error('Lỗi khi ghim kênh thoại:', error);
        return interaction.editReply(`❌ Couldn't join <#${channel.id}>, please try again later!`);
    }

    const action = renewing ? 'renewed the pin of the bot in' : 'pinned the bot to';
    await interaction.editReply({
        content: `📌 <@${interaction.user.id}> ${action} <#${channel.id}> until ${formatExpiry(pin.expiresAt)}.\n` +
            'Use `/pin remove` to unpin.',
        allowedMentions: { parse: [] }
    });
}

async function handleUnpin(interaction) {
    const pin = unpinChannel(interaction.guild);
    if (!pin) {
        return interaction.reply({ content: '🆓 The bot is not pinned to any channel.', ephemeral: true });
    }

    await interaction.reply({
        content: `📌 <@${interaction.user.id}> unpinned the bot from <#${pin.channelId}>.`,
        allowedMentions: { parse: [] }
    });
}

async function handleShow(interaction) {
    const pin = getPin(interaction.guildId);
    if (!pin) {
        return interaction.reply({ content: '🆓 The bot is not pinned to any channel.', ephemeral: true });
    }

    await interaction.reply({
        content: `📌 The bot is pinned to <#${pin.channelId}>\n` +
            `👤 Pinned by: <@${pin.pinnedBy}>\n` +
            `⏰ Expires: ${formatExpiry(pin.expiresAt)}`,
        ephemeral: true
    });
}
