const {
    SlashCommandBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    EmbedBuilder,
    ChannelType,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
    StringSelectMenuBuilder,
    PermissionsBitField,
    escapeMarkdown
} = require('discord.js');

const MIN_TEAMS = 2;
const MAX_TEAMS = 4;
const MAX_PLAYERS = 50;
const MAX_NAME_LENGTH = 32;
// Select menu của Discord tối đa 25 lựa chọn
const MAX_SELECT_OPTIONS = 25;
// Không ai bấm gì trong khoảng này thì tắt các nút
const IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const MODAL_TIMEOUT_MS = 5 * 60 * 1000;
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

// Người chơi là thành viên Discord (đang ở voice, chuyển kênh được) hoặc chỉ là tên gõ thêm
function memberPlayer(member) {
    return { key: member.id, name: member.displayName, member };
}

function namePlayer(name) {
    return { key: `name:${name.toLowerCase()}`, name, member: null };
}

function playerLabel(player) {
    return player.member ? `<@${player.member.id}>` : `📝 ${escapeMarkdown(player.name)}`;
}

function getVoiceMembers(voiceChannel) {
    return [...voiceChannel.members.filter(m => !m.user.bot).values()];
}

// Tách tên theo dòng hoặc dấu phẩy
function parseNames(text) {
    return text
        .split(/[\n,]+/)
        .map(name => name.trim().slice(0, MAX_NAME_LENGTH))
        .filter(Boolean);
}

// Thêm tên vào danh sách, bỏ tên trùng (không phân biệt hoa thường). Trả về số tên đã thêm
function addNames(players, names) {
    const taken = new Set(players.map(p => p.name.toLowerCase()));
    let added = 0;
    for (const name of names) {
        if (players.length >= MAX_PLAYERS) break;
        const lower = name.toLowerCase();
        if (taken.has(lower)) continue;
        taken.add(lower);
        players.push(namePlayer(name));
        added++;
    }
    return added;
}

let data = new SlashCommandBuilder()
    .setName('team')
    .setDescription('List everyone in your voice channel, add missing names, then split into teams')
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
    parseNames,
    addNames,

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

        let players = getVoiceMembers(voiceChannel).map(memberPlayer);
        // null = đang ở bước chỉnh danh sách người chơi
        let teams = null;

        const footer = `From #${voiceChannel.name} • requested by ${interaction.member.displayName}`;

        const lobbyView = () => {
            const embed = new EmbedBuilder()
                .setTitle(`👥 Players (${players.length})`)
                .setColor('#ff9900')
                .setDescription(
                    (players.length
                        ? players.map((p, i) => `${i + 1}. ${playerLabel(p)}`).join('\n')
                        : '_Nobody yet, add some names!_') +
                    `\n\n➕ Add missing names, ➖ remove who's not playing, then press **Split into ${teamCount} teams**.`
                )
                .setFooter({ text: footer });

            const buttons = new ActionRowBuilder().addComponents(
                new ButtonBuilder()
                    .setCustomId('team_add')
                    .setLabel('Add names')
                    .setEmoji('➕')
                    .setStyle(ButtonStyle.Secondary)
                    .setDisabled(players.length >= MAX_PLAYERS),
                new ButtonBuilder()
                    .setCustomId('team_sync')
                    .setLabel('Sync voice')
                    .setEmoji('🔄')
                    .setStyle(ButtonStyle.Secondary),
                new ButtonBuilder()
                    .setCustomId('team_split')
                    .setLabel(`Split into ${teamCount} teams`)
                    .setEmoji('🎲')
                    .setStyle(ButtonStyle.Success)
                    .setDisabled(players.length < teamCount)
            );
            const components = [buttons];

            if (players.length > 0) {
                const options = players.slice(0, MAX_SELECT_OPTIONS).map(p => ({
                    label: p.name.slice(0, 100),
                    value: p.key,
                    emoji: p.member ? '🎧' : '📝'
                }));
                components.push(new ActionRowBuilder().addComponents(
                    new StringSelectMenuBuilder()
                        .setCustomId('team_remove')
                        .setPlaceholder('➖ Remove players...')
                        .setMinValues(1)
                        .setMaxValues(options.length)
                        .addOptions(options)
                ));
            }
            return { embeds: [embed], components };
        };

        const teamsView = () => {
            const embed = new EmbedBuilder()
                .setTitle('🎲 Teams')
                .setColor('#ff9900')
                .addFields(teams.map((team, i) => ({
                    name: `${TEAM_EMOJIS[i]} Team ${i + 1} (${team.length})${targets[i] ? ` → #${targets[i].name}` : ''}`,
                    value: team.map(playerLabel).join('\n'),
                    inline: true
                })))
                .setFooter({ text: footer });

            const row = new ActionRowBuilder().addComponents(
                new ButtonBuilder()
                    .setCustomId('team_reroll')
                    .setLabel('Reroll')
                    .setEmoji('🔀')
                    .setStyle(ButtonStyle.Primary),
                new ButtonBuilder()
                    .setCustomId('team_edit')
                    .setLabel('Edit players')
                    .setEmoji('✏️')
                    .setStyle(ButtonStyle.Secondary)
            );
            if (canMove) {
                row.addComponents(
                    new ButtonBuilder()
                        .setCustomId('team_move')
                        .setLabel('Move to channels')
                        .setEmoji('🚚')
                        .setStyle(ButtonStyle.Success)
                );
            }
            return { embeds: [embed], components: [row] };
        };

        const view = () => (teams ? teamsView() : lobbyView());

        const message = await interaction.reply({ ...view(), fetchReply: true });
        const collector = message.createMessageComponentCollector({ idle: IDLE_TIMEOUT_MS });

        collector.on('collect', async i => {
            try {
                if (i.user.id !== interaction.user.id) {
                    return await i.reply({ content: `❌ Only <@${interaction.user.id}> can use these controls.`, ephemeral: true });
                }

                switch (i.customId) {
                    case 'team_add':
                        return await handleAddNames(i);

                    case 'team_sync': {
                        // Thêm người mới vào voice mà chưa có trong danh sách
                        const known = new Set(players.map(p => p.key));
                        for (const member of getVoiceMembers(voiceChannel)) {
                            if (players.length >= MAX_PLAYERS) break;
                            if (!known.has(member.id)) players.push(memberPlayer(member));
                        }
                        return await i.update(view());
                    }

                    case 'team_remove': {
                        const removing = new Set(i.values);
                        players = players.filter(p => !removing.has(p.key));
                        return await i.update(view());
                    }

                    case 'team_split':
                    case 'team_reroll':
                        if (players.length < teamCount) {
                            return await i.reply({ content: `❌ Need at least ${teamCount} players!`, ephemeral: true });
                        }
                        teams = splitTeams(players, teamCount);
                        return await i.update(view());

                    case 'team_edit':
                        teams = null;
                        return await i.update(view());

                    case 'team_move':
                        return await handleMove(i);
                }
            } catch (error) {
                console.error('Lỗi khi xử lý /team:', error);
            }
        });

        collector.on('end', () => {
            interaction.editReply({ components: [] }).catch(() => {});
        });

        async function handleAddNames(i) {
            const modalId = `team_add_${i.id}`;
            const modal = new ModalBuilder()
                .setCustomId(modalId)
                .setTitle('Add players')
                .addComponents(new ActionRowBuilder().addComponents(
                    new TextInputBuilder()
                        .setCustomId('names')
                        .setLabel('Names (one per line or comma-separated)')
                        .setStyle(TextInputStyle.Paragraph)
                        .setPlaceholder('Tuấn\nHà, Trọng')
                        .setMaxLength(500)
                        .setRequired(true)
                ));
            await i.showModal(modal);

            const submitted = await i.awaitModalSubmit({
                filter: m => m.customId === modalId,
                time: MODAL_TIMEOUT_MS
            }).catch(() => null);
            if (!submitted) return;

            addNames(players, parseNames(submitted.fields.getTextInputValue('names')));
            await submitted.update(view());
        }

        async function handleMove(i) {
            if (!interaction.guild.members.me.permissions.has(PermissionsBitField.Flags.MoveMembers)) {
                return i.reply({ content: '❌ The bot needs the **Move Members** permission to do this.', ephemeral: true });
            }

            await i.deferUpdate();
            const moves = [];
            teams.forEach((team, index) => {
                const target = targets[index];
                if (!target) return;
                for (const player of team) {
                    // Chỉ chuyển được thành viên đang ở trong voice, tên gõ thêm thì bỏ qua
                    const channelId = player.member?.voice.channelId;
                    if (channelId && channelId !== target.id) {
                        moves.push(player.member.voice.setChannel(target));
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
    }
};
