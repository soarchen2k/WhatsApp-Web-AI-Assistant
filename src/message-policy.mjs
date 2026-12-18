// Pure helpers for clock labels, missing dates, and message order. WhatsApp's
// bubbles only show minutes, and media-only bubbles usually omit the date.

const MERIDIEM_PREFIX = '上午|下午|凌晨|清晨|早上|中午|傍晚|晚上|半夜|오전|오후|午前|午後';
const MERIDIEM_SUFFIX = '[ap]\\.?\\s?m\\.?(?![a-z])|上午|下午';
const CLOCK_SOURCE = `(?:(${MERIDIEM_PREFIX})\\s*)?(\\d{1,2}):(\\d{2})(?::(\\d{2}))?(?:\\s*(${MERIDIEM_SUFFIX}))?`;
const EDITED_LABEL = /^(?:edited|已编辑|已編輯|editado|editada|modifié|bearbeitet|modificato)\s*/i;

// Messages that arrive late can show a clock slightly older than the bubble
// above them. Only a larger step backwards means that a new day has started.
const CLOCK_SKEW_MS = 10 * 60 * 1000;

export const DATE_CONFIDENCE = { none: 0, guess: 1, likely: 2, exact: 3 };

export function parseClock(value) {
  const match = String(value || '').match(new RegExp(CLOCK_SOURCE, 'i'));
  if (!match) return null;
  let hours = Number(match[2]);
  const meridiem = String(match[1] || match[5] || '').toLowerCase().replace(/[.\s]/g, '');
  if (/^(?:pm|下午|傍晚|晚上|오후|午後)$/.test(meridiem) && hours < 12) hours += 12;
  else if (meridiem === '中午' && hours < 11) hours += 12;
  else if (/^(?:am|上午|凌晨|清晨|早上|半夜|오전|午前)$/.test(meridiem) && hours === 12) hours = 0;
  return { hours, minutes: Number(match[3]), seconds: Number(match[4] || 0) };
}

// A bubble can concatenate a video's duration and the message time
// ("0:0311:31"). The final clock value is the message time.
export function getLastClock(value) {
  return Array.from(String(value || '').matchAll(new RegExp(CLOCK_SOURCE, 'gi'))).at(-1)?.[0].trim() || '';
}

// True only when the whole label is clock text. A sentence that mentions a time
// is message content.
export function isClockLabel(value) {
  const label = String(value || '').trim().replace(EDITED_LABEL, '');
  return new RegExp(`^(?:${CLOCK_SOURCE}\\s*)+$`, 'i').test(label);
}

function toIsoDate(date) {
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
}

export function replaceTimestampDate(timestamp, date) {
  return `${getLastClock(timestamp)}, ${toIsoDate(date)}`;
}

// Entries are in on-screen (chronological) order. Each undated entry is placed
// between its dated neighbours, so the first photo after midnight does not
// inherit yesterday's date.
export function inferMissingDates(entries, { getDatePart, parse }) {
  const nextDated = new Array(entries.length).fill(null);
  for (let index = entries.length - 1, next = null; index >= 0; index--) {
    nextDated[index] = next;
    const date = getDatePart(entries[index].timestamp);
    const ms = date ? parse(entries[index].timestamp) : null;
    if (ms !== null) next = { date, ms };
  }

  let previous = null;
  entries.forEach((entry, index) => {
    const knownDate = getDatePart(entry.timestamp);
    if (knownDate) {
      entry.dateConfidence = DATE_CONFIDENCE.exact;
      const ms = parse(entry.timestamp);
      if (ms !== null) previous = { date: knownDate, ms, confidence: DATE_CONFIDENCE.exact };
      return;
    }
    entry.dateConfidence = DATE_CONFIDENCE.none;
    if (!parseClock(entry.timestamp)) return;

    const next = nextDated[index];
    const place = date => {
      const timestamp = `${entry.timestamp}, ${date}`;
      const ms = parse(timestamp);
      const fits = ms !== null && (!previous || ms >= previous.ms - CLOCK_SKEW_MS) && (!next || ms <= next.ms + CLOCK_SKEW_MS);
      return fits ? { date, ms, timestamp } : null;
    };
    const sameDay = previous && place(previous.date);
    const nextDay = next && next.date !== previous?.date ? place(next.date) : null;

    let chosen = null;
    let confidence = DATE_CONFIDENCE.none;
    if (sameDay) {
      chosen = sameDay;
      if (next?.date === previous.date) confidence = DATE_CONFIDENCE.exact;
      else confidence = Math.min(previous.confidence, nextDay ? DATE_CONFIDENCE.guess : DATE_CONFIDENCE.likely);
    } else if (nextDay) {
      chosen = nextDay;
      confidence = previous ? DATE_CONFIDENCE.likely : DATE_CONFIDENCE.guess;
    } else if (previous) {
      const following = new Date(previous.ms);
      following.setDate(following.getDate() + 1);
      chosen = place(toIsoDate(following));
      confidence = DATE_CONFIDENCE.guess;
    }
    if (!chosen) return;
    entry.timestamp = chosen.timestamp;
    entry.dateConfidence = confidence;
    previous = { date: chosen.date, ms: chosen.ms, confidence };
  });
  return entries;
}

// Timestamps have minute precision, so items in the same minute keep their
// given order. Undated items stay beside their neighbour.
export function sortByTime(items, getTime) {
  const times = items.map(getTime);
  let carried = times.find(time => time !== null) ?? 0;
  return items
    .map((item, index) => {
      carried = times[index] ?? carried;
      return { item, index, time: carried };
    })
    .sort((a, b) => a.time - b.time || a.index - b.index)
    .map(entry => entry.item);
}

// Scrolling up discovers older messages later. Insert new keys next to the
// known keys they are rendered beside, so cache order stays oldest to newest.
export function mergeKeyOrder(existingKeys, visibleKeys, findUnanchoredIndex = keys => keys.length) {
  const known = new Set(existingKeys);
  const before = new Map();
  let pending = [];
  let lastKnown = null;
  for (const key of new Set(visibleKeys)) {
    if (known.has(key)) {
      if (pending.length) before.set(key, pending);
      pending = [];
      lastKnown = key;
    } else {
      pending.push(key);
    }
  }
  const merged = existingKeys.flatMap(key => [
    ...(before.get(key) || []),
    key,
    ...(key === lastKnown ? pending : [])
  ]);
  if (lastKnown === null && pending.length) merged.splice(findUnanchoredIndex(existingKeys, pending), 0, ...pending);
  return merged;
}
