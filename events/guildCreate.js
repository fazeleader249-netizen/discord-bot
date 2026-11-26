const { Events } = require('discord.js');
const { leaveIfNotAllowed } = require('../utils/guildAllowlist');

// Khi bot được mời vào server mới → rời ngay nếu server không được phép
module.exports = {
    name: Events.GuildCreate,
    async execute(guild) {
        console.log(`➕ Bot được thêm vào server: ${guild.name} (id ${guild.id})`);
        await leaveIfNotAllowed(guild);
    },
};
