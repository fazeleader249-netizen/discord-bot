const { allowedGuildIds } = require('../config/config.js');

function isAllowedGuild(guildId) {
    return allowedGuildIds.includes(guildId);
}

// Rời server không nằm trong danh sách cho phép. Trả về true nếu đã rời.
async function leaveIfNotAllowed(guild) {
    if (isAllowedGuild(guild.id)) return false;
    try {
        await guild.leave();
        console.log(`🚪 Đã rời server không được phép: ${guild.name} (id ${guild.id})`);
        return true;
    } catch (err) {
        console.error(`Không rời được server ${guild.name} (id ${guild.id}):`, err);
        return false;
    }
}

module.exports = { isAllowedGuild, leaveIfNotAllowed };
