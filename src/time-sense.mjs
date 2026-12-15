/**
 * TideMem P1：时间感知信号（Time Sense）
 *
 * 原则：不在后台空转烧 Token，只在用户开口那一刻，把
 * 「距离上次对话的真实间隔 + 当前时段 + 是否跨夜」翻译成轻量心境方向。
 * 连续聊天（< 10 分钟）不注入，避免啰嗦。
 */

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

function toLocalParts(tsMs, tzOffsetMinutes = 480) {
  const shifted = new Date(tsMs + tzOffsetMinutes * MIN);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    weekday: WEEKDAYS[shifted.getUTCDay()],
    dayKey: `${shifted.getUTCFullYear()}-${String(shifted.getUTCMonth() + 1).padStart(2, '0')}-${String(shifted.getUTCDate()).padStart(2, '0')}`
  };
}

export function describeTimeOfDay(hour) {
  if (hour >= 5 && hour < 9) return '清晨';
  if (hour >= 9 && hour < 12) return '上午';
  if (hour >= 12 && hour < 14) return '中午';
  if (hour >= 14 && hour < 18) return '下午';
  if (hour >= 18 && hour < 22) return '晚上';
  if (hour >= 22 || hour < 1) return '深夜';
  return '凌晨';
}

export function formatDurationZh(ms) {
  if (ms < HOUR) {
    const m = Math.max(1, Math.round(ms / MIN));
    return `${m} 分钟`;
  }
  if (ms < DAY) {
    const h = Math.round((ms / HOUR) * 10) / 10;
    return Number.isInteger(h) ? `${h} 小时` : `${h.toFixed(1)} 小时`;
  }
  const d = Math.round((ms / DAY) * 10) / 10;
  return Number.isInteger(d) ? `${d} 天` : `${d.toFixed(1)} 天`;
}

/**
 * 计算时间感知信号
 * @param {object} params
 * @param {number|null} params.lastUserAtMs 上次用户发言时间戳（ms）
 * @param {number} params.nowMs 当前时间戳（ms）
 * @param {string} [params.lastSummary] 上次结束时的简短状态
 * @param {number} [params.tzOffsetMinutes=480] 时区偏移（默认东八区 +480）
 */
export function buildTimeSenseSignal({
  lastUserAtMs,
  nowMs,
  lastSummary = '',
  tzOffsetMinutes = 480
}) {
  const nowParts = toLocalParts(nowMs, tzOffsetMinutes);
  const period = describeTimeOfDay(nowParts.hour);
  const hhmm = `${String(nowParts.hour).padStart(2, '0')}:${String(nowParts.minute).padStart(2, '0')}`;

  if (lastUserAtMs === null || lastUserAtMs === undefined) {
    return {
      shouldInject: false,
      tier: 'first_turn',
      gapMs: 0,
      crossedNight: false,
      cue: '',
      rendered: ''
    };
  }

  const gapMs = Math.max(0, nowMs - lastUserAtMs);
  const prevParts = toLocalParts(lastUserAtMs, tzOffsetMinutes);
  const crossedNight = prevParts.dayKey !== nowParts.dayKey;

  // < 10 分钟：连续对话，不注入时间信号
  if (gapMs < 10 * MIN) {
    return {
      shouldInject: false,
      tier: 'continuous',
      gapMs,
      crossedNight,
      cue: '顺着刚才的话接',
      rendered: ''
    };
  }

  let tier;
  let cue;
  if (gapMs < 2 * HOUR) {
    tier = 'short_break';
    cue = crossedNight
      ? '刚跨过零点，刚才的事还在，可以自然接也可以换话题'
      : '刚才的事还在，可以接也可以换';
  } else if (gapMs < 12 * HOUR) {
    tier = crossedNight ? 'overnight' : 'half_day';
    cue = crossedNight
      ? '新的一天，先自然问候，再看上次的事有没有下文'
      : '隔了半天，先轻轻接住他现在的状态';
  } else if (gapMs < 3 * DAY) {
    tier = 'few_days';
    cue = '有点没见了，自然关心一下这段时间过得怎么样';
  } else if (gapMs < 14 * DAY) {
    tier = 'long_break';
    cue = '好久不见，他可能刚忙完一阵事，温和接住即可';
  } else {
    tier = 'reunion';
    cue = '久别重逢，允许一点点生疏，不责怪、不逼问';
  }

  const gapLabel = formatDurationZh(gapMs) + (crossedNight ? '（跨夜）' : '');
  const parts = [
    `距离上次对话：${gapLabel}`,
    `现在：${nowParts.weekday} ${hhmm}（${period}）`
  ];
  if (lastSummary && lastSummary.trim()) {
    parts.push(`上次结束时：${lastSummary.trim()}`);
  }
  parts.push(`心境方向：${cue}`);

  return {
    shouldInject: true,
    tier,
    gapMs,
    crossedNight,
    cue,
    rendered: `[时间感知] ${parts.join('｜')}`
  };
}
