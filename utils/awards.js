const path = require('path');
const { createCanvas, loadImage, GlobalFonts } = require('@napi-rs/canvas');
const stats = require('./stats');

// Bảng vinh danh: tính danh hiệu từ số liệu thật (utils/stats.js) rồi vẽ thành ảnh

// =========================
//  FONT + ICON
// =========================
const FONT_DIR = path.join(path.dirname(require.resolve('@fontsource/be-vietnam-pro/package.json')), 'files');
for (const weight of [400, 600, 800]) {
    for (const subset of ['vietnamese', 'latin-ext', 'latin']) {
        GlobalFonts.registerFromPath(path.join(FONT_DIR, `be-vietnam-pro-${subset}-${weight}-normal.woff2`), `BVP${weight}`);
    }
}
const font = (weight, size) => `${size}px BVP${weight}`;

// Icon emoji màu lấy từ Twemoji, tải lỗi thì bỏ qua icon
const TWEMOJI_URL = 'https://cdn.jsdelivr.net/gh/jdecked/twemoji@15.1.0/assets/72x72/';
const imageCache = new Map();

async function fetchImage(url, retries = 1) {
    if (!url) return null;
    if (imageCache.has(url)) return imageCache.get(url);
    try {
        const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const image = await loadImage(Buffer.from(await res.arrayBuffer()));
        if (url.startsWith(TWEMOJI_URL)) imageCache.set(url, image);
        return image;
    } catch (error) {
        if (retries > 0) return fetchImage(url, retries - 1);
        console.error('Không tải được ảnh cho bảng vinh danh:', url, error.message);
        return null;
    }
}

// =========================
//  DANH HIỆU
// =========================
const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;

function fmtDuration(ms) {
    const totalMin = Math.round(ms / MINUTE);
    const hours = Math.floor(totalMin / 60);
    const minutes = totalMin % 60;
    if (!hours) return `${minutes} phút`;
    return minutes ? `${hours} giờ ${minutes} phút` : `${hours} giờ`;
}

// Mỗi danh hiệu: chọn người có điểm cao nhất (vượt ngưỡng)
// Hòa điểm thì ưu tiên người đang có ít danh hiệu hơn, rồi tới người ngồi voice lâu hơn
const AWARDS = [
    {
        id: 'king', emoji: '1f451', title: 'Vua Voice', desc: 'Ngồi voice nhiều nhất',
        score: d => d.voice, min: 30 * MINUTE,
        stat: d => `Ngồi voice ${fmtDuration(d.voice)}`
    },
    {
        id: 'owl', emoji: '1f989', title: 'Cú Đêm', desc: 'Thức khuya ngồi voice (0h–5h)',
        score: d => d.night, min: 30 * MINUTE,
        stat: d => `${fmtDuration(d.night)} trong voice lúc 0h–5h`
    },
    {
        id: 'ghost', emoji: '1f910', title: 'Người Vô Hình', desc: 'Vào voice mà toàn tắt mic',
        // Tính theo tỉ lệ tắt mic, phải tắt mic ít nhất 1 giờ mới được xét
        score: d => (d.muted >= HOUR && d.voice > 0 ? d.muted / d.voice : 0), min: 0.3,
        stat: d => `Tắt mic ${Math.round(d.muted / d.voice * 100)}% thời gian (${fmtDuration(d.muted)})`
    },
    {
        id: 'daily', emoji: '1f525', title: 'Chuyên Cần', desc: 'Ngày nào cũng có mặt',
        score: d => d.days, min: 3,
        stat: (d, info) => `Có mặt ${d.days}/${info.days} ngày`
    },
    {
        id: 'spam', emoji: '1f4e3', title: 'Thánh Spam', desc: 'Bấm soundboard nhiều nhất',
        score: d => d.sounds, min: 5,
        stat: d => `Bấm soundboard ${d.sounds} lần`
    },
    {
        id: 'victim', emoji: '1f3af', title: 'Nạn Nhân Số Phận', desc: 'Bị /random chọn nhiều nhất',
        score: d => d.picked, min: 2,
        stat: d => `Bị /random chọn ${d.picked} lần`
    },
    {
        id: 'butterfly', emoji: '1f98b', title: 'Con Bướm', desc: 'Nhảy kênh liên tục',
        score: d => d.hops, min: 5,
        stat: d => `Nhảy kênh ${d.hops} lần`
    },
    {
        id: 'bot', emoji: '1f916', title: 'Nghiện Lệnh', desc: 'Gõ lệnh bot nhiều nhất',
        score: d => d.commands, min: 10,
        stat: d => `Gõ ${d.commands} lệnh`
    },
    {
        id: 'late', emoji: '23f0', title: 'Vua Trễ Hẹn', desc: 'Trễ hẹn hoặc bùng kèo /hen nhiều nhất',
        score: d => d.late, min: 5 * MINUTE,
        stat: d => `Trễ hẹn ${fmtDuration(d.late)} trong ${d.lateCount} kèo`
    },
    {
        id: 'missing', emoji: '1f47b', title: 'Kẻ Mất Tích', desc: 'Kỳ trước ngồi nhiều, kỳ này biến mất',
        // Kỳ trước ít nhất 3 giờ, kỳ này còn không quá 30%
        score: d => (d.prevVoice >= 3 * HOUR && d.voice <= d.prevVoice * 0.3 ? d.prevVoice - d.voice : 0), min: 1,
        stat: d => `Từ ${fmtDuration(d.prevVoice)} xuống còn ${fmtDuration(d.voice)}`
    }
];

const PERIODS = {
    week: { days: 7, label: 'Tuần' },
    month: { days: 30, label: 'Tháng' }
};

// Bỏ emoji khỏi tên (font không có emoji), tên toàn emoji thì thử tên khác
function cleanName(...names) {
    for (const name of names) {
        const cleaned = String(name || '')
            .replace(/[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{FE0F}\u{200D}\u{20E3}]/gu, '')
            .replace(/\s+/g, ' ')
            .trim();
        if (cleaned) return cleaned;
    }
    return 'Ẩn danh';
}

async function computeAwards(guild, period = 'week') {
    const { days } = PERIODS[period];
    const now = Date.now();
    const toDay = stats.dayKey(now);
    const fromDay = stats.dayKey(now - (days - 1) * stats.DAY_MS);
    const prevTo = stats.dayKey(now - days * stats.DAY_MS);
    const prevFrom = stats.dayKey(now - (2 * days - 1) * stats.DAY_MS);

    // Ghi hết số liệu đang chờ để tính trên số mới nhất
    await stats.flush();
    const sources = {
        voice: 'voice', night: 'metric:night_ms', muted: 'metric:muted_ms', days: 'days',
        sounds: 'event:sound', picked: 'event:picked', hops: 'event:hop', commands: 'event:command',
        late: 'metric:late_ms', lateCount: 'event:meetup'
    };
    const entries = await Promise.all(Object.entries(sources).map(async ([key, source]) =>
        [key, await stats.sumByUser(guild.id, source, fromDay, toDay)]));
    const maps = Object.fromEntries(entries);
    maps.prevVoice = await stats.sumByUser(guild.id, 'voice', prevFrom, prevTo);

    const userIds = new Set();
    for (const map of Object.values(maps)) for (const id of map.keys()) userIds.add(id);
    const missing = [...userIds].filter(id => !guild.members.cache.has(id));
    if (missing.length) await guild.members.fetch({ user: missing.slice(0, 100) }).catch(() => {});

    // Chỉ xét thành viên còn trong server và không phải bot
    const people = [];
    for (const id of userIds) {
        const member = guild.members.cache.get(id);
        if (!member || member.user.bot) continue;
        const data = { id };
        for (const key of Object.keys(maps)) data[key] = maps[key].get(id) || 0;
        people.push({ member, data });
    }

    const info = { days };
    const awards = [];
    const titleCount = new Map();
    const better = (a, b) => {
        if (a.score !== b.score) return a.score > b.score;
        const ta = titleCount.get(a.person.data.id) || 0;
        const tb = titleCount.get(b.person.data.id) || 0;
        if (ta !== tb) return ta < tb;
        return a.person.data.voice > b.person.data.voice;
    };
    for (const award of AWARDS) {
        let best = null;
        for (const person of people) {
            const score = award.score(person.data);
            if (score < award.min) continue;
            const candidate = { person, score };
            if (!best || better(candidate, best)) best = candidate;
        }
        if (!best) continue;
        titleCount.set(best.person.data.id, (titleCount.get(best.person.data.id) || 0) + 1);
        awards.push({
            ...award,
            member: best.person.member,
            name: cleanName(best.person.member.displayName, best.person.member.user.username),
            statText: award.stat(best.person.data, info)
        });
    }

    let totalVoice = 0;
    let activeUsers = 0;
    for (const { data } of people) {
        totalVoice += data.voice;
        if (data.voice > 0) activeUsers++;
    }
    const series = await stats.getVoiceSeries(guild.id, days);
    const busiest = series.reduce((a, b) => (b.ms > a.ms ? b : a), series[0]);

    return { period, fromDay, toDay, awards, totalVoice, activeUsers, busiest };
}

// =========================
//  VẼ ẢNH
// =========================
const W = 1200;
const PAD = 56;
const GAP = 20;
const HERO_H = 260;
const CARD_H = 206;
const COLORS = {
    bg1: '#141629', bg2: '#0c0d14', card: 'rgba(255,255,255,0.06)', cardLine: 'rgba(255,255,255,0.10)',
    text: '#f2f3f7', muted: '#a3a8b8', faint: '#6f7486', gold: '#ffcf4a', goldDeep: '#e0a100', accent: '#8f9cff', roast: '#ffdf8a'
};

function fmtDay(day) {
    const [, m, d] = day.split('-').map(Number);
    return `${String(d).padStart(2, '0')}/${String(m).padStart(2, '0')}`;
}

function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
}

function fitText(ctx, text, maxWidth) {
    if (ctx.measureText(text).width <= maxWidth) return text;
    let cut = text;
    while (cut.length > 1 && ctx.measureText(`${cut}…`).width > maxWidth) cut = cut.slice(0, -1);
    return `${cut.trimEnd()}…`;
}

// Vẽ chữ tự xuống dòng, dòng cuối còn thừa chữ thì cắt bằng dấu …
function drawWrapped(ctx, text, x, y, maxWidth, lineHeight, maxLines) {
    const words = text.split(' ');
    for (let line = 1; line <= maxLines && words.length; line++) {
        let current = words.shift();
        if (line === maxLines) {
            current = [current, ...words].join(' ');
        } else {
            while (words.length && ctx.measureText(`${current} ${words[0]}`).width <= maxWidth) current += ` ${words.shift()}`;
        }
        ctx.fillText(fitText(ctx, current, maxWidth), x, y + (line - 1) * lineHeight);
        if (line === maxLines) return;
    }
}

function drawAvatar(ctx, image, x, y, size, ring) {
    ctx.save();
    if (ring) {
        ctx.beginPath();
        ctx.arc(x + size / 2, y + size / 2, size / 2 + 5, 0, Math.PI * 2);
        const g = ctx.createLinearGradient(x, y, x + size, y + size);
        g.addColorStop(0, ring[0]);
        g.addColorStop(1, ring[1]);
        ctx.fillStyle = g;
        ctx.fill();
    }
    ctx.beginPath();
    ctx.arc(x + size / 2, y + size / 2, size / 2, 0, Math.PI * 2);
    ctx.clip();
    if (image) {
        ctx.drawImage(image, x, y, size, size);
    } else {
        ctx.fillStyle = '#2a2e3d';
        ctx.fillRect(x, y, size, size);
    }
    ctx.restore();
}

function drawCover(ctx, image, w, h) {
    const scale = Math.max(w / image.width, h / image.height);
    const dw = image.width * scale;
    const dh = image.height * scale;
    ctx.drawImage(image, (w - dw) / 2, (h - dh) / 2, dw, dh);
}

async function renderAwards(guild, result, { background } = {}) {
    const [hero, ...rest] = result.awards[0]?.id === 'king' ? result.awards : [null, ...result.awards];
    const rows = Math.ceil(rest.length / 2);
    const headerH = 190;
    const footerH = 110;
    const H = headerH + (hero ? HERO_H + GAP : 0) + rows * (CARD_H + GAP) + footerH;

    const canvas = createCanvas(W, H);
    const ctx = canvas.getContext('2d');

    // Nền: ảnh đính kèm (làm tối đi để chữ dễ đọc) hoặc nền gradient mặc định
    const bg = ctx.createLinearGradient(0, 0, W, H);
    bg.addColorStop(0, COLORS.bg1);
    bg.addColorStop(1, COLORS.bg2);
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);
    if (background) {
        drawCover(ctx, background, W, H);
        ctx.fillStyle = 'rgba(8,9,16,0.72)';
        ctx.fillRect(0, 0, W, H);
    } else {
        const glow = ctx.createRadialGradient(W / 2, -80, 0, W / 2, -80, 700);
        glow.addColorStop(0, 'rgba(255,207,74,0.22)');
        glow.addColorStop(1, 'rgba(255,207,74,0)');
        ctx.fillStyle = glow;
        ctx.fillRect(0, 0, W, H);
    }

    const icons = await Promise.all(result.awards.map(a => fetchImage(`${TWEMOJI_URL}${a.emoji}.png`)));
    const iconOf = new Map(result.awards.map((a, i) => [a.id, icons[i]]));
    const avatarOf = new Map();
    await Promise.all(result.awards.map(async a => {
        avatarOf.set(a.id, await fetchImage(a.member.displayAvatarURL({ extension: 'png', size: 256 })));
    }));
    const trophy = await fetchImage(`${TWEMOJI_URL}1f3c6.png`);

    // Tiêu đề
    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'center';
    if (trophy) ctx.drawImage(trophy, W / 2 - 26, 34, 52, 52);
    ctx.fillStyle = COLORS.gold;
    ctx.font = font(800, 54);
    ctx.fillText('BẢNG VINH DANH', W / 2, 136);
    ctx.fillStyle = COLORS.muted;
    ctx.font = font(400, 22);
    const { label } = PERIODS[result.period];
    ctx.fillText(fitText(ctx, `${label} ${fmtDay(result.fromDay)} – ${fmtDay(result.toDay)} · ${cleanName(guild.name)}`, W - PAD * 2), W / 2, 172);

    let y = headerH;

    // Danh hiệu chính: Vua Voice
    if (hero) {
        ctx.save();
        roundRect(ctx, PAD, y, W - PAD * 2, HERO_H, 24);
        const g = ctx.createLinearGradient(PAD, y, W - PAD, y + HERO_H);
        g.addColorStop(0, 'rgba(255,207,74,0.20)');
        g.addColorStop(1, 'rgba(255,207,74,0.04)');
        ctx.fillStyle = g;
        ctx.fill();
        ctx.strokeStyle = 'rgba(255,207,74,0.45)';
        ctx.lineWidth = 2;
        ctx.stroke();
        ctx.restore();

        const size = 150;
        const ax = PAD + 44;
        const ay = y + (HERO_H - size) / 2;
        drawAvatar(ctx, avatarOf.get(hero.id), ax, ay, size, [COLORS.gold, COLORS.goldDeep]);
        const crown = iconOf.get(hero.id);
        if (crown) ctx.drawImage(crown, ax + size - 50, ay - 26, 64, 64);

        const tx = ax + size + 44;
        const maxW = W - PAD - 40 - tx;
        ctx.textAlign = 'left';
        ctx.fillStyle = COLORS.gold;
        ctx.font = font(800, 22);
        ctx.fillText(hero.title.toUpperCase(), tx, y + 58);
        ctx.fillStyle = COLORS.text;
        ctx.font = font(800, 48);
        ctx.fillText(fitText(ctx, hero.name, maxW), tx, y + 112);
        ctx.fillStyle = COLORS.muted;
        ctx.font = font(400, 24);
        ctx.fillText(fitText(ctx, hero.statText, maxW), tx, y + 152);
        if (hero.roast) {
            ctx.fillStyle = COLORS.roast;
            ctx.font = font(600, 22);
            drawWrapped(ctx, hero.roast, tx, y + 192, maxW, 30, 2);
        }
        y += HERO_H + GAP;
    }

    // Các danh hiệu còn lại, 2 cột
    const cardW = (W - PAD * 2 - GAP) / 2;
    rest.forEach((award, i) => {
        const x = PAD + (i % 2) * (cardW + GAP);
        const cy = y + Math.floor(i / 2) * (CARD_H + GAP);
        ctx.save();
        roundRect(ctx, x, cy, cardW, CARD_H, 20);
        // Có ảnh nền thì thẻ đậm hơn để chữ không lẫn vào nền
        ctx.fillStyle = background ? 'rgba(14,16,26,0.62)' : COLORS.card;
        ctx.fill();
        ctx.strokeStyle = COLORS.cardLine;
        ctx.lineWidth = 1.5;
        ctx.stroke();
        ctx.restore();

        const size = 88;
        const ax = x + 26;
        const ay = cy + (CARD_H - size) / 2;
        drawAvatar(ctx, avatarOf.get(award.id), ax, ay, size, ['#a9b4ff', '#6f5cff']);
        const icon = iconOf.get(award.id);
        if (icon) ctx.drawImage(icon, ax + size - 30, ay + size - 34, 42, 42);

        const tx = ax + size + 28;
        const maxW = x + cardW - 22 - tx;
        ctx.textAlign = 'left';
        ctx.fillStyle = COLORS.accent;
        ctx.font = font(800, 17);
        ctx.fillText(fitText(ctx, award.title.toUpperCase(), maxW), tx, cy + 46);
        ctx.fillStyle = COLORS.text;
        ctx.font = font(600, 30);
        ctx.fillText(fitText(ctx, award.name, maxW), tx, cy + 86);
        ctx.fillStyle = COLORS.muted;
        ctx.font = font(400, 18);
        ctx.fillText(fitText(ctx, award.statText, maxW), tx, cy + 116);
        if (award.roast) {
            ctx.fillStyle = COLORS.roast;
            ctx.font = font(600, 17);
            drawWrapped(ctx, award.roast, tx, cy + 148, maxW, 25, 2);
        }
    });
    y += rows * (CARD_H + GAP);

    // Tổng kết cả server
    ctx.strokeStyle = 'rgba(255,255,255,0.10)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(PAD, y + 14);
    ctx.lineTo(W - PAD, y + 14);
    ctx.stroke();
    const parts = [`Cả server ngồi voice ${fmtDuration(result.totalVoice)}`, `${result.activeUsers} người tham gia`];
    if (result.busiest && result.busiest.ms > 0) {
        parts.push(`Ngày đông nhất ${fmtDay(result.busiest.day)} (${fmtDuration(result.busiest.ms)})`);
    }
    ctx.textAlign = 'center';
    ctx.fillStyle = COLORS.muted;
    ctx.font = font(400, 20);
    ctx.fillText(fitText(ctx, parts.join('  ·  '), W - PAD * 2), W / 2, y + 60);

    return canvas.toBuffer('image/png');
}

module.exports = { computeAwards, renderAwards, fetchImage, PERIODS, AWARDS };
