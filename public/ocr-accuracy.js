const IDENTITY_FIELDS = ['GRANTOR', 'GRANTEE', 'DATE EXECUTED', 'DATE RECORDED', 'RECORDING REF'];
const OPTIONAL_FIELDS = ['LEGAL DESC', 'FRACTION CONVEYED', 'RESERVATIONS'];
const MONTHS = {
  jan: 'january', feb: 'february', mar: 'march', apr: 'april', jun: 'june',
  jul: 'july', aug: 'august', sep: 'september', oct: 'october', nov: 'november', dec: 'december',
};
const ABSTAIN = /illegible|not visible|verify manually|unclear|^n\/a$|^none$|^none stated$|^not stated$|^unrecorded$|not applicable/i;

export function normalizeForMatch(value) {
  if (typeof value !== 'string') return '';
  return value
    .toLowerCase()
    .replace(/[\u2018\u2019\u201B\u02BC]/g, "'")
    .replace(/[\u2010-\u2015]/g, '-')
    .replace(/\b(\d+)(st|nd|rd|th)\b/g, '$1')
    .replace(/\b(jan|feb|mar|apr|jun|jul|aug|sep|oct|nov|dec)\b/g, month => MONTHS[month])
    .replace(/a\.d\./g, '')
    .replace(/\bvolume\b/g, 'vol')
    .replace(/\bpg\b/g, 'page')
    .replace(/[.,;:'"]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const WORD = '[\\p{L}\\p{N}]';

function containsField(haystack, needle) {
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const lead = /^[\p{L}\p{N}]/u.test(needle) ? `(?<!${WORD})(?<!${WORD}-)` : '';
  const trail = /[\p{L}\p{N}]$/u.test(needle) ? `(?!${WORD})(?!-${WORD})` : '';
  try {
    return new RegExp(lead + escaped + trail, 'u').test(haystack);
  } catch {
    return false;
  }
}

function modelFailed(model) {
  return typeof model?.error === 'string' && model.error.length > 0;
}

function consider(model, name, required, haystack, tally) {
  const raw = model?.fields?.[name];
  if (typeof raw !== 'string' || raw.trim() === '') {
    if (required) tally.scored += 1;
    return;
  }
  if (ABSTAIN.test(raw.trim())) return;
  tally.scored += 1;
  const needle = normalizeForMatch(raw);
  if (needle && containsField(haystack, needle)) tally.matched += 1;
}

export function scoreModel(documentText, model) {
  if (typeof documentText !== 'string' || documentText.trim() === '') return { status: 'none', reason: 'no-document-text' };
  if (modelFailed(model)) return { status: 'none', reason: 'model-failed' };
  const haystack = normalizeForMatch(documentText);
  const tally = { matched: 0, scored: 0 };
  for (const name of IDENTITY_FIELDS) consider(model, name, true, haystack, tally);
  for (const name of OPTIONAL_FIELDS) consider(model, name, false, haystack, tally);
  if (tally.scored === 0) return { status: 'none', reason: 'no-fields' };
  return { status: 'scored', matched: tally.matched, scored: tally.scored, percent: Math.floor(100 * tally.matched / tally.scored) };
}

function rankable(file) {
  return typeof file.documentText === 'string' && file.documentText.trim() !== '' && Array.isArray(file.models) && file.models.every(model => !modelFailed(model));
}

export function assessAccuracy(files) {
  const byFile = new Map();
  const totals = new Map();
  const order = [];
  let documentCount = 0;
  for (const file of files) {
    const models = Array.isArray(file.models) ? file.models.map(model => ({
      id: model.id,
      label: model.label,
      accuracy: scoreModel(file.documentText, model),
    })) : [];
    byFile.set(file.filename, { models });
    if (!rankable(file)) continue;
    documentCount += 1;
    file.models.forEach((model, index) => {
      if (!totals.has(model.id)) {
        totals.set(model.id, { id: model.id, label: model.label, matched: 0, scored: 0 });
        order.push(model.id);
      }
      const accuracy = models[index].accuracy;
      if (accuracy.status !== 'scored') return;
      const total = totals.get(model.id);
      total.matched += accuracy.matched;
      total.scored += accuracy.scored;
    });
  }
  const sorted = order.map(id => ({ ...totals.get(id) })).filter(row => row.scored > 0);
  sorted.sort((a, b) => b.matched * a.scored - a.matched * b.scored);
  let rank = 0;
  let previous = null;
  const rows = sorted.map((row, index) => {
    const tied = previous && previous.matched * row.scored === row.matched * previous.scored;
    if (!tied) rank = index + 1;
    previous = row;
    return { id: row.id, label: row.label, matched: row.matched, scored: row.scored, percent: Math.floor(100 * row.matched / row.scored), rank };
  });
  return { byFile, ranking: { documentCount, fieldCount: rows[0]?.scored ?? 0, rows } };
}

const REQUIRED_IDENTITY_FIELDS = ['GRANTOR', 'GRANTEE', 'DATE EXECUTED', 'RECORDING REF', 'LEGAL DESC'];
const ILLEGIBLE_MARKER_RE = /ILLEGIBLE\s*[-—]\s*VERIFY MANUALLY/i;
const KEY_ILLEGIBLE_FIELDS = new Set([
  'DOC TYPE',
  'GRANTOR',
  'GRANTEE',
  'DATE EXECUTED',
  'DATE RECORDED',
  'RECORDING REF',
  'LEGAL DESC',
  'MINERALS',
  'ROYALTY/NPRI',
  'FRACTION CONVEYED',
  'RESERVATIONS',
]);
const UNRECORDED_VALUE = /^(?:unrecorded|not recorded)(?:\s*(?:\([^)]*\)|[-—:].*))?$/i;
const DATE_MONTHS = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};
const FULL_MONTH_NAMES = [
  '', 'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december',
];
const MONTH_PATTERN = 'jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?';
const HARD_ABSTAIN_MARKER = /\b(illegible|not visible|verify manually|unreadable|not legible|cannot be determined)\b/i;
const STRONG_SOFT_ABSTAIN = /\b(?:unclear|unknown|not stated|not shown|not given|omitted|missing)\b/i;
const ABSENCE_ONLY_SOFT_ABSTAIN = /\b(?:not stated|not shown|not given|omitted|missing)\b/i;
const STATED_YEAR = /\b(?:1[7-9]|20|21)\d{2}\b/;
const DATE_FIELDS = new Set(['DATE EXECUTED', 'DATE RECORDED']);
const BLANK_LEADING = /^[\s\[(\-—–:]*blank\b/i;
const BLANK_TRAILING = /(?:^|[-—–:,(\[])\s*(?:[\p{L}]+\s+){0,4}blank[\s)\].]*$/iu;
const UNKNOWN_HEIR_NOUN = '(?:heirs?|devisees?|successors?|assigns?|claimants?|creditors?|beneficiaries|legatees?|lienholders?)';
const UNKNOWN_OWNER_NOUN = '(?:owners?|part(?:y|ies)|persons?|interests?|spouses?|trustees?|lessees?|lessors?)';
const UNKNOWN_PARTY_PHRASE = new RegExp(`\\bunknown\\s+(${UNKNOWN_HEIR_NOUN}|${UNKNOWN_OWNER_NOUN})\\b`, 'gi');
const UNKNOWN_HEIR_ONLY = new RegExp(`^${UNKNOWN_HEIR_NOUN}$`, 'i');
const UNFILLED_BLANK = /(?:_{2,}|\[[\s_.\-]*\]|\.{3,})/g;
const NAMING_STOPWORDS = new Set(['of', 'and', 'or', 'the', 'deceased', 'their', 'his', 'her', 'unknown', 'if', 'any']);
const ABSTAIN_EXACT_VALUE = /^(n\/a|na|none|none stated|none noted|none specified|not specified|not recorded|unrecorded)$/i;
const NOT_APPLICABLE_VALUE = /^(?:not applicable)(?:\s*(?:\([^)]*\)|[-—:].*))?$/i;
const NA_ABBREVIATION_VALUE = /^(?:n\/a|na)\.?$/i;
const NONE_VALUE = /^(?:none|none stated|none noted|none specified)\.?$/i;
const PLACEHOLDER_ONLY_VALUE = /^(?:\s*\[[^\]]+\]\s*|[-—–_?.]+)$/;
const UNCERTAIN_RECORDED_DATE = /\b(illegible|not visible|verify manually|unclear|unreadable|unknown|not legible)\b/i;

const BILATERAL_NOUNS = /\b(deed|lease|assignment|conveyance|bill of sale|grant)\b/gi;
const NON_LAND_NOUNS = /\b(release|affidavit|notice|order|decree|certificate|plat|termination|revocation|ratification|power of attorney|judgment|will|probate|death|memorandum)\b/gi;
const CONVEYING_WORD = /\b(?:convey\w*|sale|transfer\w*|quitclaim\w*|assign\w*|grant\w*|warranty)\b/i;
const NO_FRACTION_INSTRUMENT = /\b(?:lease|mortgage|deed of trust|lien|declaration of pool\w*|pooling|pooled unit|unit declaration|farm-?out|memorandum)\b/i;
const FRACTION_CONVEYING_NOUN = /\b(?:assignment|deed|conveyance|bill of sale)\b/i;

function firstIndex(regex, text) {
  regex.lastIndex = 0;
  const match = regex.exec(text);
  return match ? match.index : Infinity;
}

function nameBearingText(text) {
  return text.replace(UNFILLED_BLANK, ' ').replace(/\b(?:illegible|verify manually)\b/gi, ' ');
}

function hasNamingText(tail) {
  const words = nameBearingText(tail).match(/[\p{L}\p{N}]+/gu) || [];
  return words.some(word => !NAMING_STOPWORDS.has(word.toLowerCase()));
}

function maskUnknownParties(value) {
  return value.replace(UNKNOWN_PARTY_PHRASE, (phrase, noun, offset) => {
    const tail = value.slice(offset + phrase.length);
    if (/(?:_{2,}|\[[\s_.\-]*\]|\.{3,}|illegible[\s\]).]*)\s*$/i.test(tail)) return phrase;
    if (UNKNOWN_HEIR_ONLY.test(noun)) return hasNamingText(tail) ? ' ' : phrase;
    return /^\s+of\s+\S/i.test(tail) && hasNamingText(tail) ? ' ' : phrase;
  });
}

function hasSoftAbstention(value, field) {
  const rest = maskUnknownParties(value.replace(/\s+/g, ' ').trim()).replace(/\s+/g, ' ').trim();
  if (!rest) return false;
  if (DATE_FIELDS.has(field) && STATED_YEAR.test(rest)) {
    if (/\b(?:unclear|unknown)\b/i.test(rest)) return true;
    return false;
  }
  if (STRONG_SOFT_ABSTAIN.test(rest)) return true;
  if (!/\bblank\b/i.test(rest)) return false;
  if (BLANK_LEADING.test(rest) || BLANK_TRAILING.test(rest)) return true;
  return rest.split(' ').length <= 4;
}

function isNotApplicableValue(value) {
  return NOT_APPLICABLE_VALUE.test(value) || NA_ABBREVIATION_VALUE.test(value);
}

function isBilateralDocType(docType) {
  if (CONVEYING_WORD.test(docType)) return true;
  return firstIndex(BILATERAL_NOUNS, docType) < firstIndex(NON_LAND_NOUNS, docType);
}

function isNonLandDocType(docType) {
  return !isBilateralDocType(docType) && firstIndex(NON_LAND_NOUNS, docType) < Infinity;
}

function acceptsNoFraction(docType) {
  if (isNonLandDocType(docType)) return true;
  const withoutTrustDeed = docType.replace(/\bdeed of trust\b/gi, ' ');
  return NO_FRACTION_INSTRUMENT.test(docType)
    && !FRACTION_CONVEYING_NOUN.test(withoutTrustDeed)
    && !CONVEYING_WORD.test(withoutTrustDeed);
}

function acceptsNotApplicable(field, docType) {
  if (field === 'GRANTEE') return !isBilateralDocType(docType);
  if (field === 'GRANTOR' || field === 'LEGAL DESC') return isNonLandDocType(docType);
  return false;
}

export function parseAbstractFields(text) {
  const fields = Object.create(null);
  const cleaned = String(text || '')
    .replace(/\r\n?/g, '\n')
    .trim()
    .replace(/^DOCUMENT\s*#\d+(?:\s*\([^)]*\))?\s*:?\s*/i, '');
  if (!cleaned) return fields;

  let field = null;
  for (const line of cleaned.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || /^```/.test(trimmed)) continue;
    const candidate = trimmed
      .replace(/^(?:[-*•]\s+)/, '')
      .replace(/^\*\*([^*:]+?)\*\*:/, '$1:')
      .replace(/^\*\*([^*:]+?:)\*\*\s*/, '$1 ');
    const match = candidate.match(/^([A-Z][A-Z /-]*[A-Z]):\s*(.*)$/);
    if (match) {
      field = match[1].trim();
      fields[field] = match[2].trim();
    } else if (field) {
      fields[field] = fields[field] ? `${fields[field]}\n${trimmed}` : trimmed;
    }
  }
  return fields;
}

function validCalendarDate(year, month, day) {
  if (!Number.isInteger(year) || year < 1700 || year > 2100) return false;
  if (month !== null && (!Number.isInteger(month) || month < 1 || month > 12)) return false;
  if (day !== null && (!Number.isInteger(day) || day < 1 || day > 31)) return false;
  return true;
}

export function extractCalendarDates(raw) {
  const value = String(raw || '').trim();
  if (!value) return [];

  const matches = [];
  const collect = (regex, extract) => {
    for (const match of value.matchAll(regex)) {
      const parsed = extract(match);
      if (parsed && validCalendarDate(parsed.year, parsed.month, parsed.day)) {
        matches.push({ index: match.index ?? 0, length: match[0].length, ...parsed });
      }
    }
  };

  collect(/\b((?:1[7-9]|20|21)\d{2})[/-](\d{1,2})[/-](\d{1,2})\b/g, m => ({
    year: Number(m[1]),
    month: Number(m[2]),
    day: Number(m[3]),
  }));
  collect(/\b(\d{1,2})[/-](\d{1,2})[/-]((?:1[7-9]|20|21)\d{2})\b/g, m => ({
    year: Number(m[3]),
    month: Number(m[1]),
    day: Number(m[2]),
  }));
  collect(
    new RegExp(`\\b(${MONTH_PATTERN})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:\\s*,)?\\s+(?:a\\.?\\s*d\\.?\\s*,?\\s*)?((?:1[7-9]|20|21)\\d{2})\\b`, 'gi'),
    m => ({
      year: Number(m[3]),
      month: DATE_MONTHS[m[1].toLowerCase()] ?? null,
      day: Number(m[2]),
    }),
  );
  collect(
    new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:day\\s+of\\s+)?(${MONTH_PATTERN})\\.?(?:\\s*,)?\\s+(?:a\\.?\\s*d\\.?\\s*,?\\s*)?((?:1[7-9]|20|21)\\d{2})\\b`, 'gi'),
    m => ({
      year: Number(m[3]),
      month: DATE_MONTHS[m[2].toLowerCase()] ?? null,
      day: Number(m[1]),
    }),
  );

  if (matches.length) {
    matches.sort((a, b) => a.index - b.index || b.length - a.length);
    const deduped = [];
    let lastEnd = -1;
    for (const item of matches) {
      if (item.index < lastEnd) continue;
      lastEnd = item.index + item.length;
      deduped.push({ year: item.year, month: item.month, day: item.day });
    }
    return deduped;
  }

  collect(
    new RegExp(`\\b(${MONTH_PATTERN})\\.?(?:\\s*,)?\\s+(?:a\\.?\\s*d\\.?\\s*,?\\s*)?((?:1[7-9]|20|21)\\d{2})\\b`, 'gi'),
    m => ({
      year: Number(m[2]),
      month: DATE_MONTHS[m[1].toLowerCase()] ?? null,
      day: null,
    }),
  );
  if (matches.length) {
    matches.sort((a, b) => a.index - b.index);
    return matches.map(({ year, month, day }) => ({ year, month, day }));
  }

  const bareYear = value.match(/^\s*((?:1[7-9]|20|21)\d{2})\s*$/);
  if (bareYear) {
    const year = Number(bareYear[1]);
    if (validCalendarDate(year, null, null)) {
      return [{ year, month: null, day: null }];
    }
  }
  return [];
}

export function isDateEarlier(recorded, executed) {
  if (!recorded || !executed) return false;
  if (recorded.year !== executed.year) return recorded.year < executed.year;
  if (recorded.month == null || executed.month == null) return false;
  if (recorded.month !== executed.month) return recorded.month < executed.month;
  if (recorded.day == null || executed.day == null) return false;
  return recorded.day < executed.day;
}

function compareDatePrecisionOrder(a, b) {
  return (a.year - b.year) || ((a.month ?? 0) - (b.month ?? 0)) || ((a.day ?? 0) - (b.day ?? 0));
}

function isGroundingAbstention(raw, field) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return true;
  if (PLACEHOLDER_ONLY_VALUE.test(trimmed)) return true;
  if (HARD_ABSTAIN_MARKER.test(trimmed)) return true;
  if (hasSoftAbstention(trimmed, field)) return true;
  if (ABSTAIN_EXACT_VALUE.test(trimmed)) return true;
  if (/not applicable/i.test(trimmed)) return true;
  return false;
}

function normalizeRecordingRef(value) {
  return normalizeForMatch(value)
    .replace(/#/g, ' ')
    .replace(/\b(?:book|bk)\b/g, 'vol')
    .replace(/\b(?:pages|pp|p)\b/g, 'page')
    .replace(/\b(?:instrument|instr|inst|document|doc|reception|clerks?\s+file|file)\b/g, 'inst')
    .replace(/\b(?:number|num|no)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function twoDigitYearDates(rawDate) {
  const dates = [];
  const regex = /(?<![\d/-])(\d{1,2})[/-](\d{1,2})[/-](\d{2})(?![\d/-])/g;
  for (const match of String(rawDate || '').matchAll(regex)) {
    const month = Number(match[1]);
    const day = Number(match[2]);
    for (const century of [18, 19, 20]) {
      const year = century * 100 + Number(match[3]);
      if (validCalendarDate(year, month, day)) dates.push({ year, month, day });
    }
  }
  return dates;
}

function dateMatchesDocumentText(rawDate, haystack, documentText) {
  const parsed = [...extractCalendarDates(rawDate), ...twoDigitYearDates(rawDate)];
  for (const date of parsed) {
    if (date.month == null || date.day == null) continue;
    const monthName = FULL_MONTH_NAMES[date.month];
    if (!monthName) continue;
    const phrasings = [
      `${monthName} ${date.day} ${date.year}`,
      `${date.day} day of ${monthName} ${date.year}`,
      `${date.day} ${monthName} ${date.year}`,
    ];
    if (phrasings.some(phrase => containsField(haystack, phrase))) return true;
    const mdy = new RegExp(`(?<!\\d)0?${date.month}[/-]0?${date.day}[/-]${date.year}(?!\\d)`);
    const ymd = new RegExp(`(?<!\\d)${date.year}[/-]0?${date.month}[/-]0?${date.day}(?!\\d)`);
    if (mdy.test(documentText) || ymd.test(documentText)) return true;
  }
  if (!parsed.some(date => date.month != null && date.day != null)) {
    const monthYear = parsed.find(date => date.month != null && date.day == null);
    if (monthYear) {
      const monthName = FULL_MONTH_NAMES[monthYear.month];
      if (
        monthName
        && (
          containsField(haystack, `${monthName} ${monthYear.year}`)
          || new RegExp(`(?<!${WORD})${monthName}\\s+_+\\s+${monthYear.year}(?!${WORD})`, 'u').test(haystack)
        )
      ) {
        return true;
      }
    } else {
      const approxYear = String(rawDate || '').trim().match(/^(?:ca\.?|circa|about|approx\.?|approximately|~)?\s*((?:1[7-9]|20|21)\d{2})\b(?:\s*\([^()]{0,120}\))?\s*\.?$/i);
      if (approxYear && containsField(haystack, approxYear[1])) return true;
    }
  }
  return false;
}

const MAX_DECORATED_LENGTH = 2000;
const SIMPLE_ROLE = '(?:an?\\s+(?:single|married|unmarried|widowed|divorced|legally separated)?\\s*(?:man|woman|widow|widower|person|individual|minor)|(?:his|her)\\s+(?:wife|husband)|husband\\s+and\\s+wife|wife\\s+and\\s+husband|wife|husband|spouses?|affiant|principal|testator|testatrix|decedent|deceased|(?:successor\\s+)?trustee|executor|executrix|administrator|administratrix)';
const CAPACITY_NOUN = '(?:(?:successor|independent|substitute|special|co)[\\s-]+)*(?:trustee|executor|executrix|administrator|administratrix|guardian|attorney-in-fact|agent|personal\\s+representative)';
const ROLE_TAG = '(?:lessors?|lessees?|assignors?|assignees?|grantors?|grantees?|mortgagors?|mortgagees?|trustors?|beneficiary|beneficiaries|obligors?|obligees?|optionors?|optionees?|borrowers?|lenders?|vendors?|vendees?|sellers?|buyers?|owners?|surviving\\s+spouse|et\\s+ux|et\\s+vir)';
const ROLE_WORD = `(?:the\\s+)?(?:${ROLE_TAG}|${SIMPLE_ROLE}|${CAPACITY_NOUN}|individually)`;
const ROLE_PARENTHETICAL = new RegExp(`^${ROLE_WORD}(?:\\s*(?:,|/|&|and)\\s*${ROLE_WORD})*\\.?$`, 'i');
const ALIAS_PARENTHETICAL = /^(?:a\/k\/a|f\/k\/a|n\/k\/a|aka|fka|also\s+known\s+as|formerly(?:\s+known\s+as)?|now\s+known\s+as)\s+(.+)$/i;
const PARENTHETICAL = /\(([^()]{0,200})\)/g;
const NAME_WORDS = "[\\p{L}][\\p{L}.'\u2019-]*";
const AS_CAPACITY = new RegExp(
  `(?:\\s*,)?\\s+as\\s+(?:the\\s+)?${CAPACITY_NOUN}`
  + `(?:\\s+(?:of|for)\\s+(?:the\\s+)?(?:estate\\s+of\\s+(?<estate>${NAME_WORDS}(?:\\s+(?!and\\b|deceased\\b)${NAME_WORDS}){0,3})`
  + `|(?<trust>(?:(?!and\\b)${NAME_WORDS}\\s+){0,5}?(?:trust|estate|will)\\b)))?`,
  'giu',
);
const INDIVIDUALLY = /(?:\s*,)?\s+individually\b(?:\s+and(?=\s+as\b))?/gi;
const CAPACITY_CLAUSE = new RegExp(`\\s*,\\s*${SIMPLE_ROLE}\\s*\\.?\\s*$`, 'i');
const ET_ABBREVIATION = /,?\s+et\s+(?:ux|al|vir)\.?/gi;
const LEADING_SPOUSE = /^(?:and\s+)?(?:(?:his|her)\s+)?(?:wife|husband)\s*,?\s+/i;
const PARTY_SEPARATOR = /\s+and\s+|\s*&\s*/i;

function stripPartyDecorations(raw) {
  let value = String(raw || '').replace(/\s+/g, ' ').trim();
  const requires = [];
  const aliases = [];
  if (value.length > MAX_DECORATED_LENGTH) return { name: value, requires, aliases };

  value = value.replace(PARENTHETICAL, (_, inner) => {
    const text = inner.trim();
    if (!text || ROLE_PARENTHETICAL.test(text)) return ' ';
    const alias = text.match(ALIAS_PARENTHETICAL);
    if (alias) aliases.push(alias[1].trim());
    else requires.push(text);
    return ' ';
  });
  value = value.replace(INDIVIDUALLY, ' ');
  value = value.replace(AS_CAPACITY, (...args) => {
    const groups = args.at(-1);
    const entity = groups.estate || groups.trust;
    if (entity) requires.push(entity.replace(/^the\s+/i, ''));
    return ' ';
  });
  value = value.replace(ET_ABBREVIATION, ' ').replace(/\s+/g, ' ').trim();
  for (let i = 0; i < 3; i += 1) {
    const next = value.replace(/[,;]+$/, '').replace(CAPACITY_CLAUSE, '').replace(LEADING_SPOUSE, '').trim();
    if (next === value) break;
    value = next;
  }
  return { name: value.replace(/[,;]+$/, '').trim(), requires, aliases };
}

function nameInText(name, haystack) {
  const needle = normalizeForMatch(name);
  return Boolean(needle) && containsField(haystack, needle);
}

function decoratedPresent(decorated, haystack) {
  if (!decorated.requires.every(required => nameInText(required, haystack))) return false;
  return nameInText(decorated.name, haystack) || decorated.aliases.some(alias => nameInText(alias, haystack));
}

function partyNamePresent(part, haystack) {
  return nameInText(part, haystack) || decoratedPresent(stripPartyDecorations(part), haystack);
}

function allPartiesPresent(raw, haystack) {
  const segments = String(raw)
    .split(/[;\n]+/)
    .map(seg => seg.replace(/^(?:[-*•]\s+)/, '').trim())
    .filter(Boolean);
  if (!segments.length) return false;
  return segments.every(segment => {
    if (partyNamePresent(segment, haystack)) return true;
    const whole = stripPartyDecorations(segment);
    if (segment.length > MAX_DECORATED_LENGTH || !whole.requires.every(required => nameInText(required, haystack))) return false;
    const fragments = whole.name.split(PARTY_SEPARATOR).map(p => p.trim()).filter(Boolean).map(stripPartyDecorations);
    if (fragments.length < 2) return false;
    const tokens = fragments.map(fragment => fragment.name.split(' ').filter(Boolean));
    return fragments.every((fragment, i) => {
      let name = fragment.name;
      if (tokens[i].length === 1) {
        const neighbor = [tokens[i + 1], tokens[i - 1]].find(t => t && t.length > 1);
        if (neighbor) name = `${name} ${neighbor.at(-1)}`;
      }
      return decoratedPresent({ ...fragment, name }, haystack);
    });
  });
}

const STAMP_IDENTITY_FIELDS = new Set(['RECORDING REF', 'DATE RECORDED']);
const FRACTION_WORD_PATTERNS = new Map([
  ['1/2', /(?:\bone[\s-]+half\b|½|\b50(?:\.0+)?\s*%|(?<!\d)0?\.50*(?!\d|\s*%))/i],
  ['1/4', /(?:\bone[\s-]+(?:fourth|quarter)\b|¼|\b25(?:\.0+)?\s*%|(?<!\d)0?\.250*(?!\d|\s*%))/i],
  ['3/4', /(?:\bthree[\s-]+(?:fourths?|quarters?)\b|¾|\b75(?:\.0+)?\s*%|(?<!\d)0?\.750*(?!\d|\s*%))/i],
  ['1/3', /(?:\bone[\s-]+third\b|⅓|\b33\.3+\s*%|(?<!\d)0?\.333+(?!\d|\s*%))/i],
  ['2/3', /(?:\btwo[\s-]+thirds?\b|⅔|\b66\.(?:6+7?|7)\s*%|(?<!\d)0?\.(?:666+7?|667)(?!\d|\s*%))/i],
  ['1/5', /(?:\bone[\s-]+fifth\b|\b20(?:\.0+)?\s*%|(?<!\d)0?\.20*(?!\d|\s*%))/i],
  ['1/6', /(?:\bone[\s-]+sixth\b|\b16\.(?:6+7?|7)\s*%|(?<!\d)0?\.(?:166+7?|167)(?!\d|\s*%))/i],
  ['1/8', /(?:\bone[\s-]+eighth\b|⅛|\b12\.50*\s*%|(?<!\d)0?\.1250*(?!\d|\s*%))/i],
  ['3/8', /(?:\bthree[\s-]+eighths?\b|⅜|\b37\.50*\s*%|(?<!\d)0?\.3750*(?!\d|\s*%))/i],
  ['5/8', /(?:\bfive[\s-]+eighths?\b|⅝|\b62\.50*\s*%|(?<!\d)0?\.6250*(?!\d|\s*%))/i],
  ['7/8', /(?:\bseven[\s-]+eighths?\b|⅞|\b87\.50*\s*%|(?<!\d)0?\.8750*(?!\d|\s*%))/i],
  ['1/10', /(?:\bone[\s-]+tenth\b|\b10(?:\.0+)?\s*%|(?<!\d)0?\.10*(?!\d|\s*%))/i],
  ['1/12', /(?:\bone[\s-]+twelfth\b)/i],
  ['1/16', /(?:\bone[\s-]+sixteenth\b|\b6\.250*\s*%|(?<!\d)0?\.06250*(?!\d|\s*%))/i],
  ['3/16', /(?:\bthree[\s-]+sixteenths?\b|\b18\.750*\s*%|(?<!\d)0?\.18750*(?!\d|\s*%))/i],
  ['5/16', /(?:\bfive[\s-]+sixteenths?\b|\b31\.250*\s*%|(?<!\d)0?\.31250*(?!\d|\s*%))/i],
  ['7/16', /(?:\bseven[\s-]+sixteenths?\b|\b43\.750*\s*%|(?<!\d)0?\.43750*(?!\d|\s*%))/i],
  ['1/24', /(?:\bone[\s-]+twenty[\s-]+fourth\b)/i],
  ['1/32', /(?:\bone[\s-]+thirty[\s-]+second\b|\b3\.1250*\s*%|(?<!\d)0?\.031250*(?!\d|\s*%))/i],
  ['3/32', /(?:\bthree[\s-]+thirty[\s-]+seconds?\b|\b9\.3750*\s*%|(?<!\d)0?\.093750*(?!\d|\s*%))/i],
  ['1/64', /(?:\bone[\s-]+sixty[\s-]+fourth\b|\b1\.56250*\s*%|(?<!\d)0?\.0156250*(?!\d|\s*%))/i],
  ['1/128', /(?:\b(?:one[\s-]+)?one[\s-]+hundred[\s-]+(?:and[\s-]+)?twenty[\s-]+eighth\b|(?<!\d)0?\.78125\d*\s*%|(?<!\d)0?\.0078125\d*(?!\d|\s*%))/i],
]);

function extractNumericFractions(value) {
  const text = String(value || '');
  const found = new Set();
  for (const match of text.matchAll(/(?<!\d\s*\/\s*)(?<!\d)(\d{1,4})\s*\/\s*(\d{1,4})(?!\s*\/\s*\d)(?!\d)/g)) {
    const fraction = `${match[1]}/${match[2]}`;
    if (
      (fraction === '1/2' || fraction === '1/4')
      && /\b(?:n|s|e|w|ne|nw|se|sw|n\.e|n\.w|s\.e|s\.w)\.?\s+$/i.test(text.slice(0, match.index))
    ) {
      continue;
    }
    found.add(fraction);
  }
  return [...found];
}

function fractionMatchesDocumentText(fraction, rawDocumentText) {
  const [num, den] = fraction.split('/');
  const numericPattern = new RegExp(`(?<!\\d\\s*\\/\\s*)(?<!\\d)${num}\\s*\\/\\s*${den}(?!\\s*\\/\\s*\\d)(?!\\d)`);
  if (numericPattern.test(rawDocumentText)) return true;
  const wordPattern = FRACTION_WORD_PATTERNS.get(fraction);
  return Boolean(wordPattern && wordPattern.test(rawDocumentText));
}

const BLOCK_ID_STOPWORDS = new Set([
  'no', 'number', 'of', 'in', 'on', 'at', 'to', 'by', 'as', 'is', 'the', 'and',
  'or', 'not', 'for', 'from', 'with', 'per', 'map', 'plat', 'line', 'corner',
  'tract', 'survey', 'section', 'sec',
]);
const NON_ABSTRACT_A_PREFIX = /\b(?:block|blk\.?|lot|tract|unit|parcel|survey|well|lease|exhibit|schedule|part|section|sec\.?)\s*(?:no\.?\s*|#\s*)?$/i;

function extractLegalIdentifiers(value) {
  const text = String(value || '');
  const ids = [];
  const seen = new Set();
  const push = (kind, rawVal) => {
    const val = rawVal.toLowerCase();
    const key = `${kind}:${val}`;
    if (seen.has(key)) return;
    seen.add(key);
    ids.push({ kind, value: val });
  };
  for (const match of text.matchAll(/\b(?:section|sec\.?)\s*(?:no\.?\s*|#\s*)?(\d+[a-z]?)\b/gi)) {
    push('section', match[1]);
  }
  for (const match of text.matchAll(/\b(?:block|blk\.?)\s*(?:no\.?\s*|#\s*)?([a-z0-9]+(?:-[a-z0-9]+)?)\b/gi)) {
    if (BLOCK_ID_STOPWORDS.has(match[1].toLowerCase())) continue;
    push('block', match[1]);
  }
  for (const match of text.matchAll(/\b(?:abstract|abst\.?)\s*(?:no\.?\s*|#\s*)?(\d+)\b/gi)) {
    push('abstract', match[1]);
  }
  for (const match of text.matchAll(/\ba-(\d+)\b/gi)) {
    if (NON_ABSTRACT_A_PREFIX.test(text.slice(0, match.index))) continue;
    push('abstract', match[1]);
  }
  for (const match of text.matchAll(/\b(?:township|twp\.?)\s*(?:no\.?\s*|#\s*)?(\d+)(?:\s*[ns]\b)?/gi)) {
    push('township', match[1]);
  }
  for (const match of text.matchAll(/\b(?:range|rng\.?)\s*(?:no\.?\s*|#\s*)?(\d+)(?:\s*[ew]\b)?/gi)) {
    push('range', match[1]);
  }
  return ids;
}

function legalIdentifiersGrounded(legalDesc, haystack) {
  const ids = extractLegalIdentifiers(legalDesc);
  if (!ids.length) return true;
  return ids.every(({ kind, value }) => {
    const normalized = normalizeForMatch(value);
    if (containsField(haystack, normalized)) return true;
    if (kind === 'abstract') return containsField(haystack, `a-${normalized}`);
    if (kind === 'township') return new RegExp(`(?<!${WORD})t-?${normalized}-?[ns](?!${WORD})`, 'u').test(haystack);
    if (kind === 'range') return new RegExp(`(?<!${WORD})r-?${normalized}-?[ew](?!${WORD})`, 'u').test(haystack);
    return false;
  });
}

function analyzeAbstractAgainstText(documentText, fields) {
  if (typeof documentText !== 'string' || !documentText.trim()) {
    return { status: 'none', reason: 'no-document-text', unmatchedIdentityFields: [], unmatchedNonStampFields: [] };
  }
  const haystack = normalizeForMatch(documentText);
  let refHaystack = null;
  let matched = 0;
  let scored = 0;
  const unmatchedIdentityFields = [];
  const unmatchedNonStampFields = [];

  for (const name of IDENTITY_FIELDS) {
    const raw = fields?.[name];
    if (typeof raw !== 'string' || !raw.trim()) continue;
    if (isGroundingAbstention(raw, name)) continue;

    scored += 1;
    let isMatch = false;
    const needle = normalizeForMatch(raw);
    if (needle && containsField(haystack, needle)) {
      isMatch = true;
    } else if (name === 'DATE EXECUTED' || name === 'DATE RECORDED') {
      isMatch = dateMatchesDocumentText(raw, haystack, documentText);
    } else if (name === 'GRANTOR' || name === 'GRANTEE') {
      isMatch = allPartiesPresent(raw, haystack);
    } else if (name === 'RECORDING REF') {
      if (refHaystack === null) refHaystack = normalizeRecordingRef(documentText);
      const refNeedle = normalizeRecordingRef(raw);
      if (refNeedle && containsField(refHaystack, refNeedle)) {
        isMatch = true;
      } else {
        const refParts = raw
          .split(/;\s*|,\s*(?=(?:book|bk|vol|volume|inst|instr|instrument|doc|document|case|file|reception|clerk)\b)/i)
          .map(part => part.trim())
          .filter(Boolean);
        if (refParts.length >= 2) {
          isMatch = refParts.every(part => {
            const normalizedPart = normalizeRecordingRef(part);
            return Boolean(normalizedPart && containsField(refHaystack, normalizedPart));
          });
        }
      }
    }

    if (isMatch) {
      matched += 1;
    } else {
      unmatchedIdentityFields.push(name);
      if (!STAMP_IDENTITY_FIELDS.has(name)) unmatchedNonStampFields.push(name);
    }
  }

  if (scored === 0) {
    return { status: 'none', reason: 'no-fields', unmatchedIdentityFields, unmatchedNonStampFields };
  }
  return {
    status: 'scored',
    matched,
    scored,
    percent: Math.floor(100 * matched / scored),
    unmatchedIdentityFields,
    unmatchedNonStampFields,
  };
}

export function scoreAbstractAgainstText(documentText, fields) {
  const analysis = analyzeAbstractAgainstText(documentText, fields);
  if (analysis.status !== 'scored') {
    return { status: analysis.status, reason: analysis.reason };
  }
  return { status: 'scored', matched: analysis.matched, scored: analysis.scored, percent: analysis.percent };
}

export function isFieldAbstained(value, field) {
  const trimmed = String(value || '').trim();
  if (!trimmed) return true;
  if (PLACEHOLDER_ONLY_VALUE.test(trimmed)) return true;
  if (HARD_ABSTAIN_MARKER.test(trimmed)) return true;
  if (hasSoftAbstention(trimmed, field)) return true;
  if (ABSTAIN_EXACT_VALUE.test(trimmed)) return true;
  return false;
}

export function hasKeyIllegibleMarker(text) {
  const value = String(text || '').trim();
  if (!value || !ILLEGIBLE_MARKER_RE.test(value)) return false;

  let sawTemplateField = false;
  let currentField = null;
  for (const rawLine of value.replace(/\r\n?/g, '\n').split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed || /^```/.test(trimmed)) continue;
    if (/^DOCUMENT\s*#\d+(?:\s*\([^)]*\))?\s*:?/i.test(trimmed) || /^\[[^\]]+\]$/.test(trimmed)) {
      currentField = null;
      continue;
    }
    const candidate = trimmed
      .replace(/^(?:[-*•]\s+)/, '')
      .replace(/^\*\*([^*:]+?)\*\*:/, '$1:')
      .replace(/^\*\*([^*:]+?:)\*\*\s*/, '$1 ');
    const match = candidate.match(/^([A-Z][A-Z /-]*[A-Z]):\s*(.*)$/);
    if (match) {
      sawTemplateField = true;
      currentField = match[1].trim();
      if (KEY_ILLEGIBLE_FIELDS.has(currentField) && ILLEGIBLE_MARKER_RE.test(match[2])) {
        return true;
      }
    } else if (currentField && KEY_ILLEGIBLE_FIELDS.has(currentField) && ILLEGIBLE_MARKER_RE.test(trimmed)) {
      return true;
    }
  }
  return !sawTemplateField;
}

export function validateAbstractQuality(text, options = {}) {
  const { documentText = null, minTextMatchPercent = 65, textCoverage = 'full' } = options || {};
  const isPartialText = textCoverage === 'partial';
  const fields = parseAbstractFields(text);
  const reasons = [];
  const docType = String(fields['DOC TYPE'] || '').trim();
  const dateRecorded = fields['DATE RECORDED'];
  const dateRecordedUncertain = typeof dateRecorded === 'string' && UNCERTAIN_RECORDED_DATE.test(dateRecorded);
  const recordedDates = extractCalendarDates(dateRecorded);

  for (const field of REQUIRED_IDENTITY_FIELDS) {
    const raw = fields[field];
    if (typeof raw !== 'string' || !raw.trim()) {
      reasons.push(`missing_required_field:${field}`);
      continue;
    }
    const trimmed = raw.trim();
    const statesNotApplicable = !HARD_ABSTAIN_MARKER.test(trimmed)
      && (isNotApplicableValue(trimmed) || (field === 'GRANTEE' && NONE_VALUE.test(trimmed)));
    if (statesNotApplicable) {
      if (!acceptsNotApplicable(field, docType)) reasons.push(`abstained_required_field:${field}`);
      continue;
    }
    if (field === 'RECORDING REF' && UNRECORDED_VALUE.test(trimmed) && !recordedDates.length && !dateRecordedUncertain) {
      continue;
    }
    if (isFieldAbstained(trimmed, field)) {
      reasons.push(`abstained_required_field:${field}`);
    }
  }

  if (dateRecordedUncertain) {
    reasons.push('abstained_key_field:DATE RECORDED');
  }

  const executedDates = extractCalendarDates(fields['DATE EXECUTED']);
  if (executedDates.length && recordedDates.length) {
    const earliestExecuted = executedDates.slice().sort(compareDatePrecisionOrder)[0];
    const latestRecorded = recordedDates.slice().sort(compareDatePrecisionOrder).at(-1);
    if (isDateEarlier(latestRecorded, earliestExecuted)) {
      reasons.push('inverted_dates');
    }
  }

  const minerals = String(fields['MINERALS'] || '').trim();
  if (/^yes\b/i.test(minerals)) {
    const fraction = String(fields['FRACTION CONVEYED'] || '').trim();
    const statesNone = !HARD_ABSTAIN_MARKER.test(fraction) && (isNotApplicableValue(fraction) || NONE_VALUE.test(fraction));
    const invalidFraction = !fraction
      || (statesNone ? !acceptsNoFraction(docType) : isFieldAbstained(fraction, 'FRACTION CONVEYED'));
    if (invalidFraction) {
      reasons.push('minerals_without_fraction');
    }
  }

  let textMatch = null;
  if (typeof documentText === 'string' && documentText.trim()) {
    const analysis = analyzeAbstractAgainstText(documentText, fields);
    textMatch = analysis.status === 'scored'
      ? { status: 'scored', matched: analysis.matched, scored: analysis.scored, percent: analysis.percent }
      : { status: analysis.status, reason: analysis.reason };
    if (isPartialText) {
      if (
        analysis.status === 'scored'
        && (analysis.unmatchedNonStampFields.length >= 2 || analysis.unmatchedIdentityFields.length >= 3)
      ) {
        reasons.push('low_text_match');
      }
    } else {
      if (analysis.status === 'scored' && analysis.scored >= 2 && analysis.percent < minTextMatchPercent) {
        reasons.push('low_text_match');
      }
      for (const field of analysis.unmatchedIdentityFields) {
        reasons.push(`identity_field_mismatch:${field}`);
      }
      const fractionConveyed = fields['FRACTION CONVEYED'];
      if (typeof fractionConveyed === 'string' && fractionConveyed.trim() && !isGroundingAbstention(fractionConveyed, 'FRACTION CONVEYED')) {
        const fractions = extractNumericFractions(fractionConveyed);
        if (fractions.length && !fractions.every(fraction => fractionMatchesDocumentText(fraction, documentText))) {
          reasons.push('fraction_mismatch');
        }
      }
      const reservations = fields['RESERVATIONS'];
      if (typeof reservations === 'string' && reservations.trim() && !isGroundingAbstention(reservations, 'RESERVATIONS')) {
        const resFractions = extractNumericFractions(reservations);
        if (resFractions.length && !resFractions.every(fraction => fractionMatchesDocumentText(fraction, documentText))) {
          reasons.push('reservation_fraction_mismatch');
        }
      }
      const legalDesc = fields['LEGAL DESC'];
      if (typeof legalDesc === 'string' && legalDesc.trim() && !isGroundingAbstention(legalDesc, 'LEGAL DESC')) {
        if (!legalIdentifiersGrounded(legalDesc, normalizeForMatch(documentText))) {
          reasons.push('legal_desc_mismatch');
        }
      }
    }
  }

  return {
    valid: reasons.length === 0,
    reasons,
    fields,
    textMatch,
  };
}

const REFUSED_STOP_REASON = /^(?:refusal|content_filter|safety|recitation|prohibited_content|blocklist|spii)$/i;
const NO_CONTENT_REPLY = /^\W*no abstractable content\b/i;
const CHECK_LABEL = 'AUTOMATIC CHECK';
const CHECK_LINE = new RegExp(`^${CHECK_LABEL}: (.+)$`, 'gm');

const FAILED_CLAUSE = /\b(?:illegible|unreadable|indecipherable|verify manually|unable to|cannot|can['’]t|could not|couldn['’]t|too faint|obscured|no text|not (?:visible|legible|readable|decipherable|discernible|determinable|stated|shown|given|provided|specified|available|found))\b/i;

// A field is answered when something is left after its remarks and failed clauses are removed: a number, or a
// capitalized word that is not just the start of the sentence.
function isAnswered(value) {
  const rest = String(value || '').replace(/\([^)]*\)|\[[^\]]*\]/g, ' ').split(/[;,\n]|\s[-—–]\s/)
    .filter(clause => clause.trim() && !FAILED_CLAUSE.test(clause)).join(', ');
  return /\d/.test(rest) || /\S\s+\W*\p{Lu}/u.test(rest);
}

function readsAgree(field, first, second) {
  const a = String(first[field] || '').trim();
  const b = String(second[field] || '').trim();
  if (!a || !b) return false;
  if (normalizeForMatch(a) === normalizeForMatch(b)) return true;
  if (DATE_FIELDS.has(field)) {
    const dates = extractCalendarDates(a);
    return dates.length > 0 && JSON.stringify(dates) === JSON.stringify(extractCalendarDates(b));
  }
  if (field !== 'RECORDING REF') return false;
  const numbers = value => (value.match(/\d+/g) || []).join(' ');
  return numbers(a) !== '' && numbers(a) === numbers(b);
}

const CHECK_REASONS = {
  fraction_mismatch: [['FRACTION CONVEYED'], 'FRACTION CONVEYED (not found in the document text)'],
  reservation_fraction_mismatch: [['RESERVATIONS'], 'RESERVATIONS (fraction not found in the document text)'],
  legal_desc_mismatch: [['LEGAL DESC'], 'LEGAL DESC (not found in the document text)'],
  inverted_dates: [['DATE EXECUTED', 'DATE RECORDED'], 'DATE RECORDED (earlier than the execution date)'],
  minerals_without_fraction: [['FRACTION CONVEYED'], 'FRACTION CONVEYED (minerals conveyed but no fraction given)'],
  low_text_match: [['GRANTOR', 'GRANTEE', 'DATE EXECUTED', 'RECORDING REF'], 'several details (not found in the document text)'],
};

function describeCheckReason(reason) {
  const [name, field] = String(reason).split(/:(.*)/);
  if (name === 'identity_field_mismatch') return [[field], `${field} (not found in the document text)`];
  if (name === 'missing_required_field') return [[field], `${field} (missing)`];
  return CHECK_REASONS[name] || null;
}

// Chooses between a first abstract that failed its checks and the second read of the same document. ILLEGIBLE and
// low-confidence findings are already visible in the abstract, so only silent problems get a note. A second read that
// loses two answers, or most of them, is dropped; if it loses one, its corrections are kept and the note gives both values. A value both
// reads give independently counts as confirmed, because the text checks also reject some correct wording.
export function reviewAbstractReread({
  initialText, initialReasons = [], rereadText = null, stopReason = null, documentText = null, textCoverage = 'full', isCsv = false,
}) {
  const initial = parseAbstractFields(initialText);
  const reread = parseAbstractFields(rereadText);
  const hasFields = fields => REQUIRED_IDENTITY_FIELDS.some(field => field in fields);
  const isAbstract = fields => 'DOC TYPE' in fields || hasFields(fields);
  const received = Boolean(String(rereadText || '').trim());
  const refused = !received || REFUSED_STOP_REASON.test(String(stopReason || ''));
  const doubted = new Set(initialReasons.flatMap(reason => describeCheckReason(reason)?.[0] || []));
  const answeredAtFirst = REQUIRED_IDENTITY_FIELDS.filter(field => isAnswered(initial[field]));
  const answeredAgain = REQUIRED_IDENTITY_FIELDS.filter(field => isAnswered(reread[field]) || readsAgree(field, initial, reread));
  const lost = refused || isCsv ? [] : answeredAtFirst.filter(field => !answeredAgain.includes(field) && !doubted.has(field));
  const readable = isCsv
    ? isAbstract(reread) || !FAILED_CLAUSE.test(String(rereadText || '').slice(0, 300))
    : (isAbstract(reread) || (!isAbstract(initial) && NO_CONTENT_REPLY.test(rereadText)))
      && lost.length < 2 && answeredAgain.length * 2 >= answeredAtFirst.length;
  const usedReread = !refused && readable;
  const text = String((usedReread ? rereadText : initialText) || '');
  if (isCsv || !hasFields(usedReread ? reread : initial)) return { text, usedReread, note: null };

  // A field that says it has no answer cannot be looked up in the text.
  const reasons = usedReread
    ? validateAbstractQuality(text, { documentText, textCoverage }).reasons
      .filter(reason => !reason.startsWith('identity_field_mismatch:') || isAnswered(reread[reason.split(/:(.*)/)[1]]))
    : initialReasons;
  const open = reasons
    .map(describeCheckReason)
    .filter(item => item && !(usedReread && item[0].every(field => readsAgree(field, initial, reread))))
    .map(item => item[1]);
  const quote = value => (value ? `"${String(value).replace(/\s+/g, ' ').slice(0, 120)}"` : 'nothing');
  if (answeredAgain.length) open.push(...lost.map(field => `${field} (first read: ${quote(initial[field])}; second read: ${quote(reread[field])})`));
  if (!open.length) return { text, usedReread, note: null };
  const why = usedReread
    ? 'A second read did not settle this.'
    : received ? 'A second read could not be used.' : 'A second read was not available.';
  const note = `Unconfirmed: ${[...new Set(open)].join('; ')}. ${why} Compare with the original document.`;
  return { text: `${text.trimEnd()}\n${CHECK_LABEL}: ${note}`, usedReread, note };
}

export function abstractCheckNotes(text) {
  return [...new Set([...String(text || '').matchAll(CHECK_LINE)].map(match => match[1].trim()))];
}
