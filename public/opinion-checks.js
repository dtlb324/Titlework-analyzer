// Checks a finished opinion against the documents it was written from. The server and the page both load this file,
// so it has no imports or exports.
globalThis.TitleOpinionChecks = (() => {
  // "Doc 7", "Document 7", "Docs 8, 9 and 10". A bare number joins the list only after a plural, so "Doc 1, 2 acres"
  // cites one document. "Doc 2-54321" is a county filing number, and a range is not a citation.
  const NUMBER = String.raw`0*(\d{1,4})(?![\d/%]|[.,–-]\d|[a-z])`;
  const UNIT = String.raw`(?!\s*(?:net|gross|mineral|royalty|surface|acres?|ac\b|tracts?|lots?|sections?|years?|feet|ft\b|percent|%|x\b|×|(?:producing\s+)?wells?\b|leases?\b|parcels?|blocks?\b|heirs?\b|children|persons?\b|part(?:y|ies)\b|shares?\b|units?\b|miles?\b|varas?\b|rods?\b|months?\b|days?\b|deeds?\b|instruments?\b))`;
  const CITATION = new RegExp(String.raw`\b(doc(?:ument)?)(s?)\.?\s*#?\s*${NUMBER}`, 'gi');
  const NEXT = new RegExp(String.raw`^\s*(?:,\s*(?:and|&)?|and|&)\s*#?\s*${NUMBER}${UNIT}`, 'i');

  // "Docs 2 – 3" and "Docs 2 through 1000" name no document. In "Docs 1 and 2 — 80 acres" the dash starts a new thought.
  const LABEL = String.raw`(?:doc(?:ument)?s?\.?\s*)?#?\s*`;
  const RANGE = new RegExp(String.raw`^\s*(?:(?:to|thru|through)\s*${LABEL}\d{1,4}|[–—-]\s*${LABEL}\d{1,3})(?![\d/]|[.,-]\d)${UNIT}`, 'i');

  const unstyled = text => String(text || '').replace(/[*_`]/g, '');

  function citedDocumentNumbers(text) {
    const cited = new Set();
    const source = unstyled(text);
    for (const match of source.matchAll(CITATION)) {
      if (!match[2]) {
        cited.add(Number(match[3]));
        continue;
      }
      let number = match[3];
      let rest = source.slice(match.index + match[0].length, match.index + match[0].length + 40_000);
      while (number) {
        if (!RANGE.test(rest)) cited.add(Number(number));
        const next = rest.match(NEXT);
        number = next?.[1];
        rest = rest.slice(next?.[0].length);
      }
    }
    return cited;
  }

  // Saved warnings are cut at 1,000 characters, so a long list becomes several warnings and keeps every name.
  function listWarnings(lead, items) {
    const warnings = [];
    let line = '';
    for (const item of items) {
      if (line && lead.length + line.length + item.length > 900) {
        warnings.push(`${lead}${line}.`);
        line = '';
      }
      line += `${line ? ', ' : ''}${item}`;
    }
    if (line) warnings.push(`${lead}${line}.`);
    return warnings;
  }

  const numbered = abstracts => abstracts.map((item, index) => ({
    number: item.docNumber || index + 1, filename: item.filename, abstract: String(item.abstract || ''),
  }));
  const label = item => `${item.filename} (Doc ${item.number})`;

  function documentCoverageWarnings(abstracts, opinion) {
    const cited = citedDocumentNumbers(opinion);
    return listWarnings('The opinion never cites these documents, so check them by hand: ',
      numbered(abstracts).filter(item => !cited.has(item.number)).map(label));
  }

  const REVIEW_REASONS = {
    fraction_mismatch: 'fraction conveyed',
    reservation_fraction_mismatch: 'reserved fraction',
    minerals_without_fraction: 'fraction conveyed',
    legal_desc_mismatch: 'legal description',
    low_text_match: 'details',
    inverted_dates: 'dates',
  };

  function abstractReviewWarnings(abstracts) {
    const items = numbered(abstracts).flatMap(item => {
      const reasons = [...item.abstract.matchAll(/^REVIEW REQUIRED: [^(\n]*\(([^)\n]*)\)/gm)].flatMap(match => match[1].split(', '));
      const names = reasons.map(reason => REVIEW_REASONS[reason] || reason.replace(/^identity_field_mismatch:/, '').replace(/_/g, ' '));
      return names.length ? [`${label(item)}: ${[...new Set(names)].join(' and ')}`] : [];
    });
    return listWarnings('Parts of these summaries could not be confirmed in the document text, so check them by hand: ', items);
  }

  const UNREADABLE_MARK = /ILLEGIBLE\s*[-—]\s*VERIFY MANUALLY/i;
  const KEY_FIELDS = {
    'DOC TYPE': 'document type', GRANTOR: 'grantor', GRANTEE: 'grantee', 'DATE EXECUTED': 'date executed', 'DATE RECORDED': 'date recorded',
    'RECORDING REF': 'recording reference', 'LEGAL DESC': 'legal description', MINERALS: 'minerals', 'ROYALTY/NPRI': 'royalty',
    'FRACTION CONVEYED': 'fraction conveyed', RESERVATIONS: 'reservations',
  };

  // Other labels of the abstract template. Known labels count in any case; other lines only in capitals, so prose is not a label.
  const OTHER_FIELDS = new Set(['SURFACE', 'TERM', 'AFTER-ACQUIRED TITLE', 'WARRANTY', 'ACKNOWLEDGMENT', 'ISSUES', 'CONFIDENCE']);

  // The key fields an abstract marks as unreadable. An abstract that does not use the field layout reports "details".
  function unreadableFields(text) {
    const value = String(text || '');
    if (!UNREADABLE_MARK.test(value)) return [];
    const found = new Set();
    let sawField = false;
    let field = null;
    for (const rawLine of value.replace(/\r\n?/g, '\n').split('\n')) {
      const line = rawLine.trim();
      if (!line || /^```/.test(line)) continue;
      if (/^DOCUMENT\s*#\d+(?:\s*\([^)]*\))?\s*:?/i.test(line) || (/^\[[^\]]+\]$/.test(line) && !UNREADABLE_MARK.test(line))) {
        field = null;
        continue;
      }
      const match = line.replace(/^(?:[-*•]\s+)/, '').replace(/^\*\*([^*:]+?)\*\*:/, '$1:').replace(/^\*\*([^*:]+?:)\*\*\s*/, '$1 ')
        .match(/^([A-Z][A-Z /-]*[A-Z]):\s*(.*)$/i);
      const name = match ? match[1].toUpperCase() : '';
      const isLabel = Boolean(match) && (match[1] === name || Object.hasOwn(KEY_FIELDS, name) || OTHER_FIELDS.has(name));
      if (isLabel) {
        sawField = true;
        field = name;
      }
      if (Object.hasOwn(KEY_FIELDS, field) && UNREADABLE_MARK.test(isLabel ? match[2] : line)) found.add(KEY_FIELDS[field]);
    }
    return sawField ? [...found] : ['details'];
  }

  function unreadableDetailWarnings(abstracts) {
    const items = numbered(abstracts).flatMap(item => {
      const names = unreadableFields(item.abstract);
      return names.length ? [`${label(item)}: ${names.join(' and ')}`] : [];
    });
    return listWarnings('Key details could not be read in these documents, so check them by hand: ', items);
  }

  // --- Chain rows against the abstract they cite. A value that is missing, unreadable or ambiguous is never a conflict.

  const UNREADABLE = /illegible|unclear|not (?:stated|visible|applicable|legible)|unrecorded|unknown|verify manually|\[\s*\?|\?\?|^\s*(?:n\/?a|none|-+|—|–)?\s*$/i;
  const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const MONTH = String.raw`(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]{0,6}\.?`;

  function calendarDays(text) {
    const days = new Set();
    const add = (year, month, day) => days.add(`${Number(year)}-${Number(month)}-${Number(day)}`);
    for (const m of text.matchAll(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/g)) add(m[1], m[2], m[3]);
    for (const m of text.matchAll(/\b(\d{1,2})[/-](\d{1,2})[/-](\d{4})\b/g)) add(m[3], m[1], m[2]);
    for (const m of text.matchAll(new RegExp(String.raw`\b${MONTH}\s{1,3}(\d{1,2})(?:st|nd|rd|th)?,?\s{1,3}(?:a\.?\s?d\.?\s?)?(\d{4})\b`, 'gi'))) add(m[3], MONTHS.indexOf(m[1].toLowerCase()) + 1, m[2]);
    for (const m of text.matchAll(new RegExp(String.raw`\b(\d{1,2})(?:st|nd|rd|th)?\s{1,3}(?:day of\s{1,3})?${MONTH},?\s{1,3}(?:a\.?\s?d\.?\s?)?(\d{4})\b`, 'gi'))) add(m[3], MONTHS.indexOf(m[2].toLowerCase()) + 1, m[1]);
    return days;
  }

  // A column headed "Date Recorded" or "Date Executed" is held to that date; a plain "Date" may show either.
  function dateConflict({ text, header }, fields) {
    const row = calendarDays(text);
    const recorded = /\b(?:rec|recorded|recording|filed|filing)\b/.test(header);
    const executed = /\b(?:exec|executed|execution|signed)\b/.test(header);
    const sources = recorded === executed ? [fields.executed, fields.recorded] : [recorded ? fields.recorded : fields.executed];
    if (!row.size || sources.some(text => /illegible|unclear|\?/i.test(text))) return false;
    const known = new Set(sources.flatMap(text => [...calendarDays(text)]));
    return known.size > 0 && [...row].some(day => !known.has(day));
  }

  const plain = number => number.replace(/^0+(?=\d)/, '');

  function volumePages(text) {
    const pairs = [...text.matchAll(/\b(?:vol(?:ume)?|v|book|bk|b)\b\.?\s*(\d{1,6})\b[^\d]{0,40}?\b(?:pages?|pgs?|pp?)\b\.?\s*(\d{1,6})/gi)];
    if (pairs.length) return pairs.map(m => `${plain(m[1])}/${plain(m[2])}`);
    return [...text.matchAll(/(?<![\d/-])(\d{1,6})\s*\/\s*(\d{1,6})(?![\d/-])/g)].map(m => `${plain(m[1])}/${plain(m[2])}`);
  }

  function instrumentNumbers(text) {
    return [...text.matchAll(/\b(?:instr(?:ument)?|inst|doc(?:ument)?|file|clerk'?s file|no)\b\.?\s*(?:no\b\.?|number|#)?\s*:?\s*(\d[\d-]{4,20})/gi)]
      .map(m => plain(m[1].replace(/-/g, '')));
  }

  function referenceConflict(cell, fields) {
    if (UNREADABLE.test(fields.reference) || /\d\s?\?|\?\s?\d/.test(`${cell} ${fields.reference}`)) return false;
    for (const read of [volumePages, instrumentNumbers]) {
      const row = read(cell);
      const source = read(fields.reference);
      if (row.length && source.length) return !row.some(value => source.includes(value));
    }
    return false;
  }

  const NAME_NOISE = new Set(['the', 'and', 'et', 'ux', 'vir', 'al', 'als', 'aka', 'fka', 'nka', 'dba', 'inc', 'llc', 'lp', 'ltd', 'co', 'company',
    'corp', 'corporation', 'jr', 'sr', 'ii', 'iii', 'iv', 'mr', 'mrs', 'ms', 'dr', 'husband', 'wife', 'spouse', 'his', 'her', 'their', 'a', 'an', 'of', 'as',
    'by', 'for', 'to', 'in', 'widow', 'widower', 'single', 'man', 'woman', 'person', 'feme', 'sole', 'trustee', 'trustees', 'trust', 'estate', 'executor',
    'executrix', 'administrator', 'administratrix', 'independent', 'heirs', 'heir', 'deceased', 'dec', 'individually', 'agent', 'attorney', 'fact',
    'guardian', 'successor', 'county', 'texas', 'tx', 'formerly', 'joined', 'pro', 'forma', 'community', 'property', 'surviving', 'doc']);

  const nameWords = text => (text.toLowerCase().replace(/['’]/g, '').match(/\p{L}+/gu) || []).filter(word => !NAME_NOISE.has(word));
  const parties = text => text.split(/;|&|\/|\band\b|\bet\s+(?:ux|vir|al)\b/i).map(nameWords).filter(words => words.some(word => word.length > 2));

  function sameWord(a, b) {
    if (a === b) return true;
    const [short, long] = a.length <= b.length ? [a, b] : [b, a];
    if (short[0] === long[0]) {
      if (short.length === 1 || (short.length >= 5 && long.startsWith(short))) return true;
      // Wm for William, Chas for Charles, Natl for National.
      if (short.length < 5 || long.length - short.length > 2) {
        let at = 0;
        for (const letter of long) if (letter === short[at]) at += 1;
        if (at === short.length && short.length < long.length && !/[aeiou]$/.test(short)) return true;
      }
    }
    if (short.length < 5 || long.length - short.length > 1) return false;
    // One misread letter in a longer word.
    let i = 0;
    while (i < short.length && short[i] === long[i]) i += 1;
    return short.slice(long.length === short.length ? i + 1 : i) === long.slice(i + 1);
  }

  function partyMatches(words, party) {
    const strange = words.filter(word => !party.some(other => sameWord(word, other)));
    if (strange.length === words.length || strange.length > 1) return false;
    if (!words.some(word => word.length > 2 && party.some(other => other.length > 2 && sameWord(word, other)))) return false;
    if (!strange.length) return true;
    return !party.some(other => !words.some(word => sameWord(word, other)));
  }

  function partyConflict(cell, source) {
    if (UNREADABLE.test(cell) || UNREADABLE.test(source)) return false;
    const known = parties(source);
    if (!known.length) return false;
    return parties(cell).some(words => !known.some(party => partyMatches(words, party)));
  }

  const WORD_NUMBERS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9 };
  const WORD_PARTS = { half: 2, third: 3, fourth: 4, quarter: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10, twelfth: 12, sixteenth: 16, thirtysecond: 32, sixtyfourth: 64 };
  const VALUE = /(\d{1,7}(?:,\d{3})*)\s?\/\s?(\d{1,7}(?:,\d{3})*)(?:ths?|nds?|rds?|sts?)?(?![\d/])|(\d{1,3}(?:\.\d{1,8})?)\s?%|\b(one|two|three|four|five|six|seven|eight|nine)[ -](half|third|fourth|quarter|fifth|sixth|seventh|eighth|ninth|tenth|twelfth|sixteenth|thirty-second|sixty-fourth)s?\b/gi;

  const HAS_VALUE = new RegExp(VALUE.source, 'i');

  // The interest a phrase states: "1/2 of 1/8" and "1/2 x 1/8 = 1/16" are both 0.0625. Null when it is not one clear number.
  function statedInterest(text) {
    if (String(text || '').includes(';')) {
      const parts = String(text).split(';').map(part => part.trim()).filter(part => part && HAS_VALUE.test(part));
      if (!parts.length) return null;
      if (parts.length > 1) {
        const parsed = parts.map(statedInterest);
        if (parsed.some(item => !item || !item.consistent)) return null;
        const first = parsed[0].value;
        return parsed.every(item => Math.abs(item.value - first) < 5e-4 * Math.max(first, 0.02))
          ? { value: first, consistent: true }
          : null;
      }
      return statedInterest(parts[0]);
    }
    const phrase = String(text || '').slice(0, 600);
    const found = [...phrase.matchAll(VALUE)].map(m => ({
      start: m.index,
      end: m.index + m[0].length,
      value: m[3] ? Number(m[3]) / 100
        : m[4] ? WORD_NUMBERS[m[4].toLowerCase()] / WORD_PARTS[m[5].toLowerCase().replace('-', '')]
          : Number(m[1].replace(/,/g, '')) / Number(m[2].replace(/,/g, '')),
    })).filter(item => Number.isFinite(item.value));
    if (!found.length || found.length > 8) return null;
    const totals = [];
    let total = found[0].value;
    for (let i = 1; i < found.length; i += 1) {
      const between = phrase.slice(found[i - 1].end, found[i].start);
      if (/^[\s(]*(?:interest\s+)?(?:of|x|×|\*)\s+(?:an?\s+|the\s+|undivided\s+|usual\s+|all\s+)*[\s(]*$/i.test(between) || /^\s*[x×*]\s*$/i.test(between)) {
        total *= found[i].value;
      } else if (/^[\s()=,]*(?:or\s+)?$/i.test(between)) {
        // "one-half (1/2)" and "1/2 x 1/8 = 1/16" repeat a value; the last statement is the result.
        totals.push(total);
        total = found[i].value;
      } else return null;
    }
    totals.push(total);
    return { value: totals.at(-1), consistent: totals.every(value => Math.abs(value - totals[0]) < 5e-4) };
  }

  // Only kinds that change what the row means are compared. Assignments, amendments and mixed instruments are left alone.
  function instrumentKind(value) {
    const text = value.replace(/\([^)]*\)|\bwith\b.*$/gi, ' ');
    if (UNREADABLE.test(text) || /assign|amend|ratif|correct|affidavit|memorandum|extension|option/i.test(text)) return null;
    const release = /\b(?:releases?|rel|rogl|rol|surrender|termination|satisfaction)\b/i.test(text);
    const trust = /\b(?:deed of trust|dot|mortgage)\b/i.test(text);
    const deed = !trust && /\b(?:deed|quitclaim|md|rd|wd|swd|gwd|qcd)\b/i.test(text);
    if (release) return deed ? null : 'release';
    if (trust) return 'deed of trust';
    const lease = /\b(?:leases?|ogl|ogml)\b/i.test(text);
    if (lease) return deed ? null : 'lease';
    return deed ? 'deed' : null;
  }

  function typeConflict(cell, source) {
    const [row, known] = [instrumentKind(cell), instrumentKind(source)];
    return Boolean(row && known && row !== known);
  }

  const FULL_INTEREST = /\bfull fee\b|\bentire fee\b|\b(?:all|whole|entire)\b[^\d|]{0,30}\bminerals?\b[^\d|]{0,20}\btract\b/i;

  // "All of grantor's minerals" is whatever share the grantor held.
  const OWNED_SHARE = /\bgrantors?\b|\b(?:his|her|their|its)\b|\bown(?:s|ed)\b|\bright,? title\b/i;

  // The estate a number is about: "0% mineral interest; surface only" is about minerals.
  function estateOf(text) {
    const near = text.match(/\d\s*%?[^\d;]*?\b(surface|minerals?|royalty)\b/i) || text.match(/\b(surface|minerals?|royalty)\b/i);
    return near && /surface/i.test(near[1]) ? 'surface' : 'minerals';
  }

  const ROYALTY = /royalt|\bn?pri\b|\borri\b|\bri\b/i;

  function interestConflict(cell, fields) {
    if (UNREADABLE.test(cell) || UNREADABLE.test(fields.fraction)) return false;
    const source = statedInterest(fields.fraction);
    const row = statedInterest(cell) || (!/\d/.test(cell) && FULL_INTEREST.test(cell) && !OWNED_SHARE.test(cell) ? { value: 1, consistent: true } : null);
    if (row && !row.consistent) return true;
    if (/\broyalty deed\b/i.test(fields.type) && /\bminerals?\b|\bmi\b/i.test(cell) && !ROYALTY.test(cell)) return true;
    if (!source || !source.consistent || !row) return false;
    if (estateOf(cell) !== estateOf(fields.fraction)) return false;
    if (row.value === 0 && instrumentKind(fields.type) !== 'deed') return false;
    if (Math.abs(row.value - source.value) < 5e-4 * Math.max(source.value, 0.02)) return false;
    // "All, less a reserved 1/4" may be shown as 3/4.
    const reserved = UNREADABLE.test(fields.reservations) ? null : statedInterest(fields.reservations);
    return !(reserved && [source.value - reserved.value, source.value * (1 - reserved.value)].some(value => Math.abs(value - row.value) < 5e-4));
  }

  const FIELD = /^[\s*]*(DOC TYPE|DATE EXECUTED|DATE RECORDED|RECORDING REF|GRANTOR|GRANTEE|FRACTION CONVEYED|RESERVATIONS)[\s*]*:[\s*]*([^\n]*)/gim;

  function abstractFields(abstract) {
    const values = {};
    for (const [, name, value] of abstract.matchAll(FIELD)) {
      const key = name.toUpperCase();
      values[key] = values[key] ? `${values[key]}; ${value.slice(0, 2000)}` : value.slice(0, 2000);
    }
    return {
      type: values['DOC TYPE'] || '', executed: values['DATE EXECUTED'] || '', recorded: values['DATE RECORDED'] || '',
      reference: values['RECORDING REF'] || '', grantor: values.GRANTOR || '', grantee: values.GRANTEE || '',
      fraction: values['FRACTION CONVEYED'] || '', reservations: values.RESERVATIONS || '',
    };
  }

  function rowConflicts(row, fields) {
    return [
      typeConflict(row.type, fields.type) && 'document type',
      row.dates.some(cell => dateConflict(cell, fields)) && 'date',
      referenceConflict(row.recording, fields) && 'recording reference',
      partyConflict(row.grantor, fields.grantor) && 'grantor',
      partyConflict(row.grantee, fields.grantee) && 'grantee',
      interestConflict(row.interest, fields) && 'interest conveyed',
    ].filter(Boolean);
  }

  function chainRows(opinion) {
    const rows = [];
    let inChain = false;
    let header = null;
    for (const raw of String(opinion || '').split('\n')) {
      const line = raw.trim();
      const isRow = line.startsWith('|') || (line.match(/\|/g) || []).length >= 2;
      if (!isRow) {
        const heading = line.replace(/^[#*\s\d.]+/, '').replace(/[*:\s]+$/, '');
        if (/^(?:chain of title|title chain)\b/i.test(heading) && heading.length < 60) { inChain = true; header = null; }
        else if (/^#{1,6}\s/.test(line) || /^\*\*[^*]+\*\*:?$/.test(line)) inChain = false;
        continue;
      }
      if (!inChain || /^[\s|:-]+$/.test(line)) continue;
      const cells = line.replace(/\\\|/g, '\u0000').replace(/^\||\|$/g, '').split('|')
        .map(cell => cell.replace(/\u0000/g, '|').replace(/[*_`]/g, '').trim().slice(0, 2000));
      if (!header || cells.some(cell => /^grantor(?:s|\(s\))?$/i.test(cell))) { header = cells.map(cell => cell.toLowerCase()); continue; }
      const at = pattern => cells[header.findIndex(name => pattern.test(name))] || '';
      rows.push({
        text: cells.join(' | '), type: at(/^(?:(?:doc|document|instrument)\.? type|type|instrument)$/),
        dates: header.flatMap((name, i) => (/\bdated?\b|^(?:executed|recorded|filed)$/.test(name) && !/\beffective\b/.test(name) ? [{ header: name, text: cells[i] || '' }] : [])),
        recording: at(/^(?:recording(?!\s+date)|vol|book)/), grantor: at(/^grantor/), grantee: at(/^grantee/), interest: at(/^interest/),
      });
    }
    return rows;
  }

  function opinionConflictWarnings(abstracts, opinion) {
    const documents = new Map(numbered(abstracts).map(item => [item.number, item]));
    const fields = new Map();
    const conflicts = new Map();
    for (const row of chainRows(opinion)) {
      const numbers = [...citedDocumentNumbers(row.text)].filter(number => documents.has(number));
      if (numbers.length !== 1) continue;
      const [number] = numbers;
      if (!fields.has(number)) fields.set(number, abstractFields(documents.get(number).abstract));
      const found = rowConflicts(row, fields.get(number));
      if (found.length) conflicts.set(number, new Set([...(conflicts.get(number) || []), ...found]));
    }
    const contradicted = [...conflicts].map(([number, found]) => `${label(documents.get(number))}: ${[...found].join(' and ')}`);
    const unknown = [...citedDocumentNumbers(opinion)].filter(number => !documents.has(number));
    return [
      ...listWarnings('The opinion may contradict these documents, so check them by hand: ', contradicted),
      ...listWarnings('The opinion cites documents that are not in this job: ', [...new Set(unknown)].map(number => `Doc ${number}`)),
    ];
  }

  return { citedDocumentNumbers, listWarnings, documentCoverageWarnings, abstractReviewWarnings, unreadableFields, unreadableDetailWarnings, opinionConflictWarnings };
})();
