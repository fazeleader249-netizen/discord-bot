const { Events } = require('discord.js');
const { isTtsEnabled } = require('../commands/tts');
const { enqueueSpeech, expandAbbreviations, getDisplayName } = require('../commands/repeatAfterMe');
const { isKaraokeActive } = require('../commands/karaoke');
const { getPin } = require('../utils/voicePin');

// Tin nhắn dài quá thì chỉ đọc phần đầu
const MAX_SPEECH_LENGTH = 200;

// Người đã bật /tts gõ vào chat của kênh voice mình đang ngồi → bot đọc to trong kênh đó
module.exports = {
    name: Events.MessageCreate,
    async execute(message) {
        try {
            if (!message.guild || message.author.bot || message.system) return;
            if (!message.channel.isVoiceBased?.()) return;

            const member = message.member;
            if (!member || member.voice.channelId !== message.channelId) return;
            if (!isTtsEnabled(message.guild.id, member.id)) return;
            if (message.content.startsWith('m!')) return;

            // Đang karaoke thì không chen ngang, đang ghim thì chỉ đọc ở kênh ghim
            if (isKaraokeActive(message.guild.id)) return;
            const pin = getPin(message.guild.id);
            if (pin && pin.channelId !== message.channelId) return;

            const text = toSpeech(message);
            if (!text) return;

            await enqueueSpeech(message.channel, member, `${getDisplayName(member)} nói: ${text}`, {
                onError: () => message.react('⚠️').catch(() => {})
            });
        } catch (error) {
            console.error('Lỗi khi đọc tin nhắn TTS:', error);
        }
    },
    toSpeech
};

// Đổi tin nhắn Discord thành câu đọc được: mention → tên, bỏ emoji/markdown, link → "link"
function toSpeech(message) {
    const guild = message.guild;
    let text = message.content
        .replace(/```[\s\S]*?```/g, ' đoạn code ')
        .replace(/<@!?(\d+)>/g, (_, id) => {
            const target = guild.members.cache.get(id);
            return target ? getDisplayName(target) : '';
        })
        .replace(/<@&(\d+)>/g, (_, id) => guild.roles.cache.get(id)?.name ?? '')
        .replace(/<#(\d+)>/g, (_, id) => guild.channels.cache.get(id)?.name ?? '')
        .replace(/<a?:\w+:\d+>/g, '')
        .replace(/<t:\d+(:\w)?>/g, '')
        .replace(/https?:\/\/\S+/gi, ' link ')
        .replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}*_~`|>]/gu, '')
        .replace(/\s+/g, ' ')
        .trim();

    if (!text) return '';
    text = expandAbbreviations(text);
    return text.length > MAX_SPEECH_LENGTH ? `${text.slice(0, MAX_SPEECH_LENGTH)}...` : text;
}
