const {
    SlashCommandBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    EmbedBuilder,
    ChannelType,
    ComponentType,
    PermissionsBitField
} = require('discord.js');

const MIN_TEAMS = 2;
const MAX_TEAMS = 4;
// Hết thời gian này thì các nút bấm bị tắt
const BUTTON_TIMEOUT_MS = 3 * 60 * 1000;
const TEAM_EMOJIS = ['🔴', '🔵', '🟢', '🟡'];

function shuffle(items) {
    const result = [...items];
    for (let i = result.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [result[i], result[j]] = [result[j], result[i]];
    }
    return result;
}

// Chia ngẫu nhiên thành teamCount đội, số người mỗi đội chênh nhau tối đa 1
function splitTeams(players, teamCount) {
    const teams = Array.from({ length: teamCount }, () => []);
    shuffle(players).forEach((player, index) => teams[index % teamCount].push(player));
    return teams;
}

function getPlayers(voiceChannel) {
    return [...voiceChannel.members.filter(m => !m.user.bot).values()];
}

let data = new SlashCommandBuilder()
    .setName('team')
    .setDescription('Randomly split everyone in your voice channel into teams')
    .addIntegerOption(option =>
        option.setName('teams')
            .setDescription(`Number of teams (${MIN_TEAMS}-${MAX_TEAMS}, default ${MIN_TEAMS})`)
            .setMinValue(MIN_TEAMS)
            .setMaxValue(MAX_TEAMS)
    );
for (let i = 1; i <= MAX_TEAMS; i++) {
    data = data.addChannelOption(option =>
        option.setName(`channel_${i}`)
            .setDescription(`Voice channel to move team ${i} into (optional)`)
            .addChannelTypes(ChannelType.GuildVoice)
    );
}

module.exports = {
    data,
    splitTeams,

    async execute(interaction) {
        const voiceChannel = interaction.member?.voice?.channel;
        if (!voiceChannel) {
            return interaction.reply({ content: '❌ Join a voice channel first!', ephemeral: true });
        }

        const teamCount = interaction.options.getInteger('teams') ?? MIN_TEAMS;
        const targets = Array.from({ length: teamCount }, (_, i) =>
            interaction.options.getChannel(`channel_${i + 1}`) ?? null
        );
        const canMove = targets.some(Boolean);

        let teams = splitTeams(getPlayers(voiceChannel), teamCount);
        if (teams.at(-1).length === 0) {
            return interaction.reply({
                content: `❌ Need at least ${teamCount} people in <#${voiceChannel.id}> to make ${teamCount} teams!`,
                ephemeral: true
            });
        }

        const buildEmbed = () => new EmbedBuilder()
            .setTitle('🎲 Teams')
            .setColor('#ff9900')
            .addFields(teams.map((team, i) => ({
                name: `${TEAM_EMOJIS[i]} Team ${i + 1} (${team.length})${targets[i] ? ` → #${targets[i].name}` : ''}`,
                value: team.map(m => `<@${m.id}>`).join('\n'),
                inline: true
            })))
            .setFooter({ text: `From #${voiceChannel.name} • requested by ${interaction.member.displayName}` });

        const buildButtons = (disabled = false) => {
            const row = new ActionRowBuilder().addComponents(
                new ButtonBuilder()
                    .setCustomId('team_reroll')
                    .setLabel('Reroll')
                    .setEmoji('🔀')
                    .setStyle(ButtonStyle.Primary)
                    .setDisabled(disabled)
            );
            if (canMove) {
                row.addComponents(
                    new ButtonBuilder()
                        .setCustomId('team_move')
                        .setLabel('Move to channels')
                        .setEmoji('🚚')
                        .setStyle(ButtonStyle.Success)
                        .setDisabled(disabled)
                );
            }
            return [row];
        };

        const message = await interaction.reply({
            embeds: [buildEmbed()],
            components: buildButtons(),
            fetchReply: true
        });

        const collector = message.createMessageComponentCollector({
            componentType: ComponentType.Button,
            time: BUTTON_TIMEOUT_MS
        });

        collector.on('collect', async i => {
            if (i.user.id !== interaction.user.id) {
                return i.reply({ content: `❌ Only <@${interaction.user.id}> can use these buttons.`, ephemeral: true });
            }

            if (i.customId === 'team_reroll') {
                // Lấy lại danh sách người đang ngồi (có thể có người mới vào / vừa ra)
                const players = getPlayers(voiceChannel);
                if (players.length < teamCount) {
                    return i.reply({ content: `❌ Not enough people left to make ${teamCount} teams!`, ephemeral: true });
                }
                teams = splitTeams(players, teamCount);
                return i.update({ embeds: [buildEmbed()], components: buildButtons() });
            }

            if (i.customId === 'team_move') {
                if (!interaction.guild.members.me.permissions.has(PermissionsBitField.Flags.MoveMembers)) {
                    return i.reply({ content: '❌ The bot needs the **Move Members** permission to do this.', ephemeral: true });
                }

                await i.deferUpdate();
                const moves = [];
                teams.forEach((team, index) => {
                    const target = targets[index];
                    if (!target) return;
                    for (const member of team) {
                        // Chỉ chuyển được người đang ở trong voice
                        if (member.voice.channelId && member.voice.channelId !== target.id) {
                            moves.push(member.voice.setChannel(target));
                        }
                    }
                });
                const results = await Promise.allSettled(moves);
                const failed = results.filter(r => r.status === 'rejected').length;

                collector.stop('moved');
                await i.followUp({
                    content: `🚚 Moved ${results.length - failed} people${failed ? ` (${failed} failed)` : ''}. Good luck! 🍀`
                });
            }
        });

        collector.on('end', () => {
            interaction.editReply({ components: buildButtons(true) }).catch(() => {});
        });
    }
};
