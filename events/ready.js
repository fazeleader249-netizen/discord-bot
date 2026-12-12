const { Events } = require('discord.js');
const { leaveIfNotAllowed } = require('../utils/guildAllowlist');
const { restorePins } = require('../utils/voicePin');
const stats = require('../utils/stats');
const { startAwardsSchedule } = require('../commands/vinhdanh');
const { startMeetupSchedule } = require('../utils/meetups');

module.exports = {
    name: Events.ClientReady,
    once: true,
    async execute(client) {
        // Rời các server không nằm trong danh sách cho phép (config.allowedGuildIds)
        for (const guild of [...client.guilds.cache.values()]) {
            await leaveIfNotAllowed(guild);
        }

        console.log(`✅ Bot đã sẵn sàng! Đăng nhập với tài khoản ${client.user.tag}`);

        // Bắt đầu ghi thống kê cho dashboard (tính cả người đang ngồi voice sẵn)
        try {
            stats.start(client);
        } catch (error) {
            console.error('Lỗi khi khởi động thống kê:', error);
        }
        startAwardsSchedule(client);
        startMeetupSchedule(client);

        // Ghim lại kênh thoại đang ghim trước khi bot khởi động lại
        try {
            restorePins(client);
        } catch (error) {
            console.error('Lỗi khi khôi phục ghim:', error);
        }
        
        // Đặt status cho bot
        client.user.setActivity('🎵 Soundboard Bot', { type: 'LISTENING' });
        console.log(`🟢 Bot đã đăng nhập thành công: ${client.user.tag}`);
        console.log(`📊 Đang phục vụ ${client.guilds.cache.size} server(s):`);
        for (const guild of client.guilds.cache.values()) {
            const joined = guild.joinedAt ? guild.joinedAt.toLocaleDateString('vi-VN') : '?';
            console.log(`   - ${guild.name} (id ${guild.id}) | ${guild.memberCount} thành viên | bot vào ngày ${joined}`);
        }
        console.log(`👤 Tổng cộng ${client.users.cache.size} user(s)`);
        console.log(`⏰ Thời gian khởi động: ${new Date().toLocaleString('vi-VN')}`);
        console.log('🔧 Sử dụng /test để kiểm tra bot hoạt động');
    },
};