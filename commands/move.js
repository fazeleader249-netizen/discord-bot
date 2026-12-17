const {
    SlashCommandBuilder,
    ChannelType,
    PermissionFlagsBits,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle
} = require('discord.js');
const { getPin } = require('../utils/voicePin');

// /move: chuyển người từ kênh voice bạn đang ngồi sang kênh khác
// - chon: hiện tên mọi người trong kênh thành nút, bấm ai thì chuyển người đó
// - tatca: chuyển hết mọi người trong kênh (kể cả bot), có nút trả về chỗ cũ
// Chỉ ai có quyền Move Members mới dùng được

const IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const UNDO_TIMEOUT_MS = 5 * 60 * 1000;
// 5 hàng nút: 4 hàng tên người, hàng cuối là nút điều khiển
const MAX_NAME_BUTTONS = 20;
const VOICE_TYPES = [ChannelType.GuildVoice, ChannelType.GuildStageVoice];

const targetOption = option => option
    .setName('den')
    .setDescription('Kênh voice muốn chuyển tới')
    .addChannelTypes(...VOICE_TYPES)
    .setRequired(true);

module.exports = {
    data: new SlashCommandBuilder()
        .setName('move')
        .setDescription('Chuyển người trong kênh voice bạn đang ngồi sang kênh khác')
        // Discord tự ẩn lệnh với ai không có quyền Move Members
        .setDefaultMemberPermissions(PermissionFlagsBits.MoveMembers)
        .setDMPermission(false)
        .addSubcommand(sub => sub
            .setName('chon')
            .setDescription('Hiện tên mọi người trong kênh, bấm vào ai thì chuyển người đó')
            .addChannelOption(targetOption))
        .addSubcommand(sub => sub
            .setName('tatca')
            .setDescription('Chuyển tất cả mọi người trong kênh này (kể cả bot) sang kênh khác')
            .addChannelOption(targetOption)),

    execute
};

function hasPerms(channel, member, perms) {
    return Boolean(channel?.permissionsFor(member)?.has(perms));
}

// Trả về câu báo lỗi nếu không chuyển được từ kênh source sang kênh target
function checkPermissions(source, target, caller, me) {
    if (source.id === target.id) return '❌ Bạn đang ở chính kênh đó rồi, chọn kênh khác nhé.';
    if (!hasPerms(source, caller, PermissionFlagsBits.MoveMembers)) {
        return `❌ Bạn không có quyền **Move Members** ở <#${source.id}>.`;
    }
    if (!hasPerms(target, caller, [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect])) {
        return `❌ Bạn không có quyền vào <#${target.id}> nên không chuyển người vào đó được.`;
    }
    if (!hasPerms(source, me, PermissionFlagsBits.MoveMembers)) {
        return '❌ Bot chưa có quyền **Move Members**. Vào Server Settings → Roles, bật quyền này cho role của bot nhé.';
    }
    if (!hasPerms(target, me, [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect])) {
        return `❌ Bot không có quyền vào <#${target.id}>.`;
    }
    return null;
}

// Người trong kênh: người thật trước, bot sau, theo tên
function membersIn(channel) {
    return [...channel.members.values()].sort((a, b) =>
        Number(a.user.bot) - Number(b.user.bot) || a.displayName.localeCompare(b.displayName, 'vi'));
}

async function moveOne(member, channel) {
    try {
        await member.voice.setChannel(channel, 'Chuyển bằng /move');
        return true;
    } catch (error) {
        console.error(`Không chuyển được ${member.user.tag}:`, error.message);
        return false;
    }
}

// Bot đang ghim ở kênh khác thì sẽ tự quay về kênh ghim
function pinNote(guild, movedIds, target) {
    const pin = getPin(guild.id);
    if (!pin || pin.channelId === target.id || !movedIds.includes(guild.members.me.id)) return '';
    return `\n📌 Bot đang ghim ở <#${pin.channelId}> nên sẽ tự quay về đó.`;
}

async function execute(interaction) {
    const { guild, member: caller } = interaction;
    const source = caller.voice?.channel;
    const target = interaction.options.getChannel('den');

    if (!source) {
        return interaction.reply({ content: '❌ Bạn cần vào một kênh voice trước.', ephemeral: true });
    }
    const error = checkPermissions(source, target, caller, guild.members.me);
    if (error) return interaction.reply({ content: error, ephemeral: true });

    if (interaction.options.getSubcommand() === 'tatca') return moveEveryone(interaction, source, target);
    return pickPeople(interaction, source, target);
}

// =========================
//  CHUYỂN TẤT CẢ
// =========================
async function moveEveryone(interaction, source, target) {
    const { guild, member: caller } = interaction;
    const members = membersIn(source);
    await interaction.deferReply();

    const results = await Promise.all(members.map(member => moveOne(member, target)));
    const moved = members.filter((_, i) => results[i]);
    const failed = members.length - moved.length;

    let content = `🚚 <@${caller.id}> đã chuyển **${moved.length}** người từ <#${source.id}> sang <#${target.id}>.`;
    if (failed) content += `\n⚠️ ${failed} người không chuyển được (có thể vừa rời voice).`;
    content += pinNote(guild, moved.map(m => m.id), target);

    const undo = new ButtonBuilder()
        .setCustomId('move_undo')
        .setLabel('Trả về chỗ cũ')
        .setEmoji('↩️')
        .setStyle(ButtonStyle.Secondary);
    const message = await interaction.editReply({
        content,
        components: moved.length ? [new ActionRowBuilder().addComponents(undo)] : [],
        allowedMentions: { parse: [] }
    });
    if (!moved.length) return;

    const collector = message.createMessageComponentCollector({
        time: UNDO_TIMEOUT_MS,
        max: 1,
        filter: i => onlyCaller(i, caller)
    });
    collector.on('collect', async i => {
        try {
            await i.deferUpdate();
            // Chỉ trả về những ai vẫn còn ngồi ở kênh đích
            const back = moved.filter(m => m.voice.channelId === target.id);
            const ok = (await Promise.all(back.map(m => moveOne(m, source)))).filter(Boolean).length;
            await i.editReply({ content: `${content}\n↩️ Đã trả **${ok}** người về <#${source.id}>.`, components: [], allowedMentions: { parse: [] } });
        } catch (err) {
            console.error('Lỗi khi trả người về chỗ cũ:', err);
        }
    });
    collector.on('end', (_, reason) => {
        if (reason === 'time') interaction.editReply({ components: [] }).catch(() => {});
    });
}

// =========================
//  BẤM TÊN TỪNG NGƯỜI
// =========================
async function pickPeople(interaction, source, target) {
    const { guild, member: caller } = interaction;
    const moved = [];
    // Discord báo người đã sang kênh mới chậm hơn một chút, nên tạm ẩn người vừa chuyển
    const justMoved = new Map();
    let note = '';

    const view = (closed = false) => {
        const members = membersIn(source).filter(m => !(justMoved.get(m.id) > Date.now() - 5000));
        const lines = [`🚚 Chuyển người từ <#${source.id}> sang <#${target.id}>`];
        lines.push(closed ? '' : members.length ? 'Bấm vào tên ai thì người đó được chuyển ngay.' : 'Trong kênh không còn ai.');
        if (moved.length) lines.push(`✅ Đã chuyển (${moved.length}): ${moved.map(id => `<@${id}>`).join(' ')}`);
        if (members.length > MAX_NAME_BUTTONS && !closed) {
            lines.push(`ℹ️ Kênh có ${members.length} người, chỉ hiện ${MAX_NAME_BUTTONS} người đầu. Bấm 🔄 sau khi chuyển bớt để thấy thêm.`);
        }
        if (note) lines.push(note);
        const content = lines.filter(Boolean).join('\n').slice(0, 2000);
        if (closed) return { content, components: [], allowedMentions: { parse: [] } };

        const rows = [];
        members.slice(0, MAX_NAME_BUTTONS).forEach((member, i) => {
            if (i % 5 === 0) rows.push(new ActionRowBuilder());
            rows[rows.length - 1].addComponents(new ButtonBuilder()
                .setCustomId(`move_user:${member.id}`)
                .setLabel(member.displayName.slice(0, 80))
                .setEmoji(member.user.bot ? '🤖' : '🎧')
                .setStyle(member.id === caller.id ? ButtonStyle.Success : ButtonStyle.Primary));
        });
        rows.push(new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId('move_all').setLabel('Chuyển hết').setEmoji('🚚')
                .setStyle(ButtonStyle.Danger).setDisabled(members.length === 0),
            new ButtonBuilder().setCustomId('move_refresh').setLabel('Làm mới').setEmoji('🔄').setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId('move_close').setLabel('Xong').setEmoji('✖️').setStyle(ButtonStyle.Secondary)
        ));
        return { content, components: rows, allowedMentions: { parse: [] } };
    };

    const message = await interaction.reply({ ...view(), fetchReply: true });
    const collector = message.createMessageComponentCollector({
        idle: IDLE_TIMEOUT_MS,
        filter: i => onlyCaller(i, caller)
    });

    collector.on('collect', async i => {
        try {
            note = '';
            if (i.customId === 'move_close') {
                collector.stop('closed');
                return await i.update(view(true));
            }
            if (i.customId === 'move_refresh') return await i.update(view());

            await i.deferUpdate();
            let picked;
            if (i.customId === 'move_all') {
                picked = membersIn(source);
            } else {
                const member = source.members.get(i.customId.split(':')[1]);
                if (!member) note = '⚠️ Người này không còn ở kênh nữa.';
                picked = member ? [member] : [];
            }
            const results = await Promise.all(picked.map(member => moveOne(member, target)));
            const ok = picked.filter((_, idx) => results[idx]).map(m => m.id);
            moved.push(...ok.filter(id => !moved.includes(id)));
            for (const id of ok) justMoved.set(id, Date.now());
            if (ok.length < picked.length) note = `⚠️ ${picked.length - ok.length} người không chuyển được.`;
            note += pinNote(guild, ok, target);
            await i.editReply(view());
        } catch (err) {
            console.error('Lỗi khi xử lý /move:', err);
        }
    });
    collector.on('end', (_, reason) => {
        if (reason !== 'closed') interaction.editReply(view(true)).catch(() => {});
    });
}

function onlyCaller(i, caller) {
    if (i.user.id === caller.id) return true;
    i.reply({ content: `❌ Chỉ <@${caller.id}> mới bấm được các nút này.`, ephemeral: true }).catch(() => {});
    return false;
}
