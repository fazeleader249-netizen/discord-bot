const { PermissionFlagsBits } = require('discord.js');
const store = require('./store');
const { AWARDS } = require('./awards');

// Role danh hiệu: người thắng giữ role tới lần trao giải sau, có người khác thắng thì bị lấy lại
// Role do bot tự tạo, không kèm quyền gì. Chỉ Vua Voice được hiện nhóm riêng trên danh sách thành viên

const KEY = 'award_roles'; // { guildId: { roles: { awardId: roleId }, holders: { awardId: userId } } }
const REASON = 'Trao danh hiệu tuần';
const COLORS = {
    king: 0xffcf4a, owl: 0x8f7bff, ghost: 0x9aa3b5, daily: 0xff8a3d, spam: 0xff5c7a,
    victim: 0xe0483e, butterfly: 0x3fb8ff, bot: 0x4ed0b5, late: 0xb8843c, missing: 0xc9cbd6
};

function isEnabled(guildId) {
    return Boolean(store.get(KEY, {})[guildId]);
}

function enabledGuildIds() {
    return Object.keys(store.get(KEY, {}));
}

function getState(guildId) {
    return store.get(KEY, {})[guildId] ?? { roles: {}, holders: {} };
}

function saveState(guildId, state) {
    const all = store.get(KEY, {});
    if (state) all[guildId] = state;
    else delete all[guildId];
    return store.set(KEY, all);
}

function canManageRoles(guild) {
    return Boolean(guild.members.me?.permissions.has(PermissionFlagsBits.ManageRoles));
}

async function createRole(guild, award) {
    const emoji = String.fromCodePoint(parseInt(award.emoji, 16));
    const role = await guild.roles.create({
        name: `${emoji} ${award.title}`,
        colors: { primaryColor: COLORS[award.id] },
        hoist: award.id === 'king',
        permissions: [],
        reason: REASON
    });
    if (award.id === 'king') {
        // Đưa lên ngay dưới role của bot để nhóm Vua Voice nổi lên trên, không được thì thôi
        const position = guild.members.me.roles.highest.position - 1;
        if (position > 1) await role.setPosition(position, { reason: REASON }).catch(() => {});
    }
    return role;
}

// Trao role theo kết quả mới và lấy lại role của người thắng cũ
// Trả về số role trao được và số role bị lỗi
async function applyRoles(guild, awards) {
    const state = getState(guild.id);
    const winners = new Map(awards.map(a => [a.id, a.member]));
    let given = 0;
    let failed = 0;

    for (const award of AWARDS) {
        const winner = winners.get(award.id);
        let role = guild.roles.cache.get(state.roles[award.id]);
        if (!role && !winner) continue;
        try {
            if (!role) {
                role = await createRole(guild, award);
                state.roles[award.id] = role.id;
                // Lưu ngay để bot tắt giữa chừng cũng không tạo trùng role
                await saveState(guild.id, state);
            }

            const oldHolders = new Map(role.members);
            const savedHolder = state.holders[award.id];
            if (savedHolder && !oldHolders.has(savedHolder)) {
                const member = await guild.members.fetch(savedHolder).catch(() => null);
                if (member?.roles.cache.has(role.id)) oldHolders.set(savedHolder, member);
            }
            for (const [id, member] of oldHolders) {
                if (id !== winner?.id) await member.roles.remove(role, REASON);
            }

            if (winner) {
                if (!winner.roles.cache.has(role.id)) await winner.roles.add(role, REASON);
                state.holders[award.id] = winner.id;
                given++;
            } else {
                delete state.holders[award.id];
            }
        } catch (error) {
            console.error(`Không trao được role ${award.title}:`, error.message);
            failed++;
        }
    }
    await saveState(guild.id, state);
    return { given, failed };
}

// Tắt role danh hiệu: xóa các role bot đã tạo. Trả về id các role không xóa được
async function removeRoles(guild) {
    const state = getState(guild.id);
    const left = [];
    for (const roleId of Object.values(state.roles)) {
        const role = guild.roles.cache.get(roleId);
        if (!role) continue;
        try {
            await role.delete('Tắt role danh hiệu');
        } catch (error) {
            console.error('Không xóa được role danh hiệu:', error.message);
            left.push(role.id);
        }
    }
    await saveState(guild.id, null);
    return left;
}

module.exports = { isEnabled, enabledGuildIds, canManageRoles, applyRoles, removeRoles };
