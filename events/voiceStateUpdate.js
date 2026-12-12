const {Events} = require('discord.js')
const path = require('path')
const { EventEmitter } = require('stream')
const axios = require('axios');
const fs = require('fs');
const { isKaraokeActive } = require('../commands/karaoke');
const { getPin, isPinnedChannel, handleBotVoiceChange } = require('../utils/voicePin');
const { isCeremonyActive } = require('../utils/ceremony');
const stats = require('../utils/stats');

const {
    joinVoiceChannel,
    createAudioPlayer,
    createAudioResource,
    AudioPlayerStatus,
    entersState,
    VoiceConnectionStatus,
    getVoiceConnection
} = require('@discordjs/voice');

module.exports = {
    name: Events.VoiceStateUpdate,
    async execute(oldState, newState) {
        const member = newState.member;

        // Ghi thời gian ngồi voice cho dashboard
        stats.handleVoiceState(oldState, newState);

        // Bot bị chuyển kênh / bị ngắt trong lúc đang ghim → kéo về kênh ghim
        if (member && member.id === newState.client.user.id) {
            handleBotVoiceChange(newState);
            return;
        }

        // Bỏ qua bot
        if (!member || member.user.bot) return;

        // ID bot chào nếu có
        const botId = 1391897786210979911;
        if (botId === member.id) return;

        // Khi ai đó vào voice
        if (!oldState.channel && newState.channel) {
            console.log(`${member.user.tag} đã vào kênh voice: ${newState.channel.name}`);
            // Đang karaoke hoặc đang trao giải thì không chào để khỏi cắt ngang
            // Đang ghim thì chỉ chào người vào đúng kênh ghim
            const pin = getPin(newState.guild.id);
            const allowedByPin = !pin || pin.channelId === newState.channelId;
            const busy = isKaraokeActive(newState.guild.id) || isCeremonyActive(newState.guild.id);
            if (!busy && allowedByPin) welcomeToChannel(member);
        }

        // Khi ai đó rời voice
        else if (oldState.channel && !newState.channel) {
            console.log(`${member.user.tag} đã rời khỏi kênh voice: ${oldState.channel.name}`);

            const channel = oldState.channel;

            // Kiểm tra xem kênh chỉ còn bot
            const nonBotMembers = channel.members.filter(m => !m.user.bot);

            // Nếu không còn ai ngoài bot → destroy connection (trừ kênh đang ghim)
            if (nonBotMembers.size === 0 && !isPinnedChannel(channel.guild.id, channel.id)) {
                // Lấy connection của bot trong guild này
                const connection = getVoiceConnection(channel.guild.id);

                // Chỉ rời nếu bot đang ở đúng kênh vừa trống
                if (connection && connection.joinConfig.channelId === channel.id) {
                    connection.destroy();
                    console.log("Bot đã tự thoát vì không còn ai trong kênh.");
                }
            }
        }
    }
};

// =========================
//  WELCOME FUNCTION
// =========================
async function welcomeToChannel(member) {
    const voiceChannel = member.voice.channel;
    const nickname = member.nickname || member.user.globalName || member.user.username;
    
    if (!voiceChannel) return;

    try {
        const connection = joinVoiceChannel({
            channelId: voiceChannel.id,
            guildId: voiceChannel.guild.id,
            adapterCreator: voiceChannel.guild.voiceAdapterCreator
        });

        await entersState(connection, VoiceConnectionStatus.Ready, 20_000);

        const player = createAudioPlayer();
        const gTTS = require('gtts');

        // Tạo file mp3
        const text = `Con vợ ${nickname} chào anh em nhé hẹ hẹ hẹ`;
        const gtts = new gTTS(text, 'vi');

        const soundsDir = path.join(__dirname, '../sounds');
        if (!fs.existsSync(soundsDir)) {
            fs.mkdirSync(soundsDir, { recursive: true });
        }

        const filePath = path.join(soundsDir, `hello_${member.id}_${Date.now()}.mp3`);

        gtts.save(filePath, function (err) {
            if (err) {
                console.error('Lỗi tạo file:', err);
                connection.destroy();
                return;
            }

            console.log(`Đã tạo file chào: ${filePath}`);

            // Lỗi ném ra trong callback này không bị try/catch bên ngoài bắt được
            // → phải tự bắt, nếu không sẽ làm crash cả bot (vd: thiếu FFmpeg)
            try {
                const resource = createAudioResource(filePath);
                player.play(resource);
                connection.subscribe(player);
            } catch (playErr) {
                console.error('Lỗi khi phát file chào:', playErr);
                if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
                return;
            }

            // Bot tự out sau khi chào xong
            player.on(AudioPlayerStatus.Idle, () => {
                console.log('Đã phát xong lời chào');
                
                // setTimeout(() => {
                //     connection.destroy();
                //     console.log('Bot đã out sau khi chào xong');
                // }, 500);

                // Xóa file sau khi phát xong
                setTimeout(() => {
                    if (fs.existsSync(filePath)) {
                        try {
                            fs.unlinkSync(filePath);
                            console.log(`Đã xóa file: ${filePath}`);
                        } catch (err) {
                            console.error('Lỗi khi xóa file:', err);
                        }
                    }
                }, 2000);
            });

            // Xử lý lỗi
            player.on('error', error => {
                console.error('Lỗi audio player:', error);
                connection.destroy();
                if (fs.existsSync(filePath)) {
                    fs.unlinkSync(filePath);
                }
            });
        });

    } catch (error) {
        console.error('Lỗi khi phát file chào:', error);
    }
}