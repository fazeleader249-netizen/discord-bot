require('dotenv').config()

module.exports = {
    token: process.env.DISCORD_TOKEN,
    clientID: process.env.CLIENT_ID,
    guildId: null,
    // Bot chỉ được ở trong các server này, server khác sẽ tự rời
    // Ghi đè bằng ALLOWED_GUILD_IDS trong .env (nhiều ID cách nhau bởi dấu phẩy)
    allowedGuildIds: (process.env.ALLOWED_GUILD_IDS || '1347141241527341087')
        .split(',').map(id => id.trim()).filter(Boolean),
    logChannelID: process.env.LOG_CHANNEL_ID,
    geminiApiKey: process.env.GEMINI_API_KEY,
    geminiModel: process.env.GEMINI_MODEL || 'gemini-flash-lite-latest',
    geminiDailyLimit: Number(process.env.GEMINI_DAILY_LIMIT) || 200
}