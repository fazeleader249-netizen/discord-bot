// Đọc giờ hẹn gõ kiểu tự nhiên (giờ Việt Nam) thành timestamp
// Hiểu: 21h, 21h30, 21:30, 9h tối, 8 giờ rưỡi tối, mai 20h, t7 21h, 20h 25/12, 30p nữa, 2 tiếng nữa

const VN_OFFSET_MS = 7 * 60 * 60 * 1000;
const MINUTE = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE;

function normalize(text) {
    return text
        .toLowerCase()
        .normalize('NFD')
        .replace(/[̀-ͯ]/g, '')
        .replace(/đ/g, 'd')
        .replace(/\s+/g, ' ')
        .trim();
}

// Trả về timestamp, hoặc null nếu không hiểu
function parseTime(input, now = Date.now()) {
    let text = normalize(input);

    // Khoảng thời gian tính từ bây giờ
    let m = text.match(/^(\d{1,3}) ?(?:p|ph|phut|m|min)(?: nua)?$/);
    if (m) return now + Number(m[1]) * MINUTE;
    m = text.match(/^(\d{1,2}) ?(?:tieng|gio nua$|h nua$)(?: ?(ruoi|\d{1,2}) ?(?:p|phut)?)?(?: nua)?$/) ||
        text.match(/^(\d{1,2}) ?(?:tieng|gio|h) ?(ruoi|\d{1,2}) ?(?:p|phut)? nua$/);
    if (m) return now + Number(m[1]) * 60 * MINUTE + (m[2] === 'ruoi' ? 30 : Number(m[2] || 0)) * MINUTE;

    // Lấy dần từng phần ra khỏi câu, cuối cùng còn thừa chữ thì coi như không hiểu
    const take = regex => {
        const match = text.match(regex);
        if (match) text = text.replace(regex, ' ').replace(/\s+/g, ' ').trim();
        return match;
    };

    const date = take(/(?:\bngay )?\b(\d{1,2})\/(\d{1,2})\b/);
    const weekday = take(/\b(?:thu|t) ?([2-7])\b|\bthu (hai|ba|tu|nam|sau|bay)\b|\b(chu nhat|cn)\b/);
    const relativeDay = take(/\b(?:ngay )?(hom nay|mai|mot|kia)\b/);
    const period = take(/\b(sang|trua|chieu|toi|dem)\b/);
    if (!relativeDay) take(/\bnay\b/);
    take(/\bluc\b/);

    const clock = text.match(/^(\d{1,2}) ?(?:h|gio|:) ?(ruoi|\d{1,2})?(?: ?(?:p|phut))?$/);
    if (!clock) return null;
    let hour = Number(clock[1]);
    const minute = clock[2] === 'ruoi' ? 30 : Number(clock[2] || 0);
    if (hour > 24 || minute > 59) return null;

    if (period) {
        const p = period[1];
        if (p === 'sang' && hour === 12) hour = 0;
        if (p === 'trua' && hour < 10) hour += 12;
        if (p === 'chieu' && hour < 12) hour += 12;
        if (p === 'toi' && hour <= 12) hour += 12;
        if (p === 'dem' && hour >= 6 && hour <= 12) hour += 12;
    }

    // 0h hôm nay theo giờ Việt Nam
    const today = Math.floor((now + VN_OFFSET_MS) / DAY_MS) * DAY_MS - VN_OFFSET_MS;
    const time = (hour * 60 + minute) * MINUTE;

    if (date) {
        const [day, month] = [Number(date[1]), Number(date[2])];
        const year = new Date(now + VN_OFFSET_MS).getUTCFullYear();
        for (const y of [year, year + 1]) {
            const d = new Date(Date.UTC(y, month - 1, day));
            if (d.getUTCDate() !== day || d.getUTCMonth() !== month - 1) return null;
            const at = d.getTime() - VN_OFFSET_MS + time;
            // Ngày vừa qua thì giữ nguyên để báo lỗi, qua lâu rồi thì hiểu là năm sau
            if (at > now - 30 * DAY_MS) return at;
        }
    }
    if (weekday) {
        const names = { hai: 1, ba: 2, tu: 3, nam: 4, sau: 5, bay: 6 };
        const target = weekday[1] ? Number(weekday[1]) - 1 : weekday[2] ? names[weekday[2]] : 0;
        const current = new Date(now + VN_OFFSET_MS).getUTCDay();
        const at = today + ((target - current + 7) % 7) * DAY_MS + time;
        return at > now ? at : at + 7 * DAY_MS;
    }
    if (relativeDay) {
        const offset = { 'hom nay': 0, mai: 1, mot: 2, kia: 2 }[relativeDay[1]];
        return today + offset * DAY_MS + time;
    }

    const at = today + time;
    if (at > now) return at;
    // Đang chiều mà gõ "9h" thì hiểu là 21h tối nay, chứ không phải 9h sáng mai
    if (!period && hour >= 1 && hour < 12 && at + DAY_MS / 2 > now) return at + DAY_MS / 2;
    return at + DAY_MS;
}

module.exports = { parseTime };
