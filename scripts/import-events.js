#!/usr/bin/env node

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const EVENTS_PATH = path.join(ROOT, 'data', 'events.csv');
const SOURCES_PATH = path.join(ROOT, 'data', 'event-sources.csv');
const LOOKBACK_DAYS = 14;
const LOOKAHEAD_DAYS = 365;
const EXCLUDED_TEXT_PATTERNS = [
  /\bcanceled\b/i,
  /\bcancelled\b/i,
  /\bpostponed\b/i,
  /\bpostponement\b/i,
  /\bautomatically refunded\b/i
];

const EVENT_HEADERS = [
  'Name',
  'Tags',
  'StartDate',
  'EndDate',
  'StartTime',
  'EndTime',
  'AllDay',
  'Location',
  'Address',
  'Website',
  'Source',
  'Notes'
];

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    const next = text[i + 1];

    if (char === '"') {
      if (inQuotes && next === '"') {
        field += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }

    if (char === ',' && !inQuotes) {
      row.push(field);
      field = '';
      continue;
    }

    if ((char === '\n' || char === '\r') && !inQuotes) {
      if (char === '\r' && next === '\n') {
        i += 1;
      }
      row.push(field);
      field = '';
      if (row.some((value) => value !== '')) {
        rows.push(row);
      }
      row = [];
      continue;
    }

    field += char;
  }

  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  const [headers, ...records] = rows;
  return records.map((record) => {
    const entry = {};
    headers.forEach((header, index) => {
      entry[header] = record[index] ?? '';
    });
    return entry;
  });
}

function stringifyCsv(rows, headers) {
  const escape = (value) => {
    const stringValue = `${value ?? ''}`;
    if (/[",\n\r]/.test(stringValue)) {
      return `"${stringValue.replace(/"/g, '""')}"`;
    }
    return stringValue;
  };

  const lines = [
    headers.join(','),
    ...rows.map((row) => headers.map((header) => escape(row[header])).join(','))
  ];

  return `${lines.join('\n')}\n`;
}

function readCsv(filePath) {
  return parseCsv(fs.readFileSync(filePath, 'utf8'));
}

function readSources() {
  return readCsv(SOURCES_PATH)
    .filter((row) => row.Status.trim().toLowerCase() === 'active')
    .map((row) => ({
      name: row.Name.trim(),
      sourceType: row['Source Type'].trim(),
      scope: row.Scope.trim(),
      eventsUrl: row['Events URL'].trim(),
      subscriptionUrl: row['Subscription URL'].trim(),
      fetchMethod: row['Fetch Method'].trim(),
      notes: row.Notes.trim()
    }));
}

function isFetchableSource(source) {
  if (source.fetchMethod === 'ics_import') {
    return Boolean(source.subscriptionUrl);
  }

  if (source.fetchMethod === 'html_scrape') {
    return Boolean(source.eventsUrl);
  }

  return false;
}

async function fetchText(url) {
  const normalizedUrl = url.replace(/^webcal:\/\//, 'https://');
  const response = await fetch(normalizedUrl, {
    headers: {
      'user-agent': 'PortRoyalSounderEventsImporter/1.0 (+https://portroyalsounder.com)'
    }
  });

  if (!response.ok) {
    throw new Error(`Failed to fetch ${normalizedUrl}: ${response.status}`);
  }

  return response.text();
}

function unfoldIcalLines(text) {
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const unfolded = [];

  for (const line of lines) {
    if (!unfolded.length) {
      unfolded.push(line);
      continue;
    }

    if (line.startsWith(' ') || line.startsWith('\t')) {
      unfolded[unfolded.length - 1] += line.slice(1);
    } else {
      unfolded.push(line);
    }
  }

  return unfolded.filter(Boolean);
}

function parseIcal(text) {
  const events = [];
  const lines = unfoldIcalLines(text);
  let current = null;

  for (const line of lines) {
    if (line === 'BEGIN:VEVENT') {
      current = {};
      continue;
    }

    if (line === 'END:VEVENT') {
      if (current) {
        events.push(current);
      }
      current = null;
      continue;
    }

    if (!current || !line.includes(':')) {
      continue;
    }

    const separatorIndex = line.indexOf(':');
    const key = line.slice(0, separatorIndex);
    const value = line.slice(separatorIndex + 1);
    current[key] = current[key] || [];
    current[key].push(value);
  }

  return events;
}

function getFirstValue(event, prefix) {
  const key = Object.keys(event).find((candidate) => candidate === prefix || candidate.startsWith(`${prefix};`));
  return key ? event[key][0] : '';
}

function getFirstKey(event, prefix) {
  return Object.keys(event).find((candidate) => candidate === prefix || candidate.startsWith(`${prefix};`)) || '';
}

function cleanIcalText(value) {
  return `${value || ''}`
    .replace(/\\[nN]/g, ' ')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function decodeHtmlEntities(value) {
  return String(value || '')
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)));
}

function stripHtmlTags(value) {
  return String(value || '').replace(/<[^>]+>/g, ' ');
}

function cleanHtmlText(value) {
  return decodeHtmlEntities(`${value || ''}`)
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&ndash;/gi, '–')
    .replace(/&mdash;/gi, '—')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseDateTime(key, value) {
  if (!key || !value) {
    return { date: '', time: '', allDay: false };
  }

  if (key.includes('VALUE=DATE')) {
    const isoDate = `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`;
    return { date: isoDate, time: '', allDay: true };
  }

  const normalized = value.endsWith('Z') ? value.slice(0, -1) : value;
  const isoDate = `${normalized.slice(0, 4)}-${normalized.slice(4, 6)}-${normalized.slice(6, 8)}`;
  const time = `${normalized.slice(9, 11)}:${normalized.slice(11, 13)}`;
  return { date: isoDate, time, allDay: false };
}

function subtractOneDay(isoDate) {
  const value = new Date(`${isoDate}T12:00:00`);
  value.setDate(value.getDate() - 1);
  return value.toISOString().slice(0, 10);
}

function addDays(isoDate, days) {
  const value = new Date(`${isoDate}T12:00:00`);
  value.setDate(value.getDate() + days);
  return value.toISOString().slice(0, 10);
}

function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

function monthNumberFromLabel(label) {
  const map = {
    january: 1,
    february: 2,
    march: 3,
    april: 4,
    apri: 4,
    may: 5,
    june: 6,
    july: 7,
    august: 8,
    september: 9,
    october: 10,
    november: 11,
    december: 12
  };
  return map[label.toLowerCase()] || 0;
}

function inferYear(monthNumber) {
  const today = new Date();
  const currentMonth = today.getMonth() + 1;
  const currentYear = today.getFullYear();
  return monthNumber < currentMonth - 1 ? currentYear + 1 : currentYear;
}

function parseMonthDayYearLabel(value) {
  const match = cleanHtmlText(value).match(/([A-Za-z]+)\s+(\d{1,2})(?:,\s*(\d{4}))?/);
  if (!match) {
    return { startDate: '', endDate: '', label: cleanHtmlText(value) };
  }

  const monthNumber = monthNumberFromLabel(match[1]);
  if (!monthNumber) {
    return { startDate: '', endDate: '', label: cleanHtmlText(value) };
  }

  const year = Number(match[3] || inferYear(monthNumber));
  const month = String(monthNumber).padStart(2, '0');
  const day = String(Number(match[2])).padStart(2, '0');

  return {
    startDate: `${year}-${month}-${day}`,
    endDate: `${year}-${month}-${day}`,
    label: cleanHtmlText(value)
  };
}

function parseMonthDayCommaYearLabel(value) {
  const match = cleanHtmlText(value).match(/(\d{1,2})\s+([A-Za-z]+),\s*(\d{4})/);
  if (!match) {
    return { startDate: '', endDate: '', label: cleanHtmlText(value) };
  }

  const monthNumber = monthNumberFromLabel(match[2]);
  if (!monthNumber) {
    return { startDate: '', endDate: '', label: cleanHtmlText(value) };
  }

  const year = Number(match[3]);
  const month = String(monthNumber).padStart(2, '0');
  const day = String(Number(match[1])).padStart(2, '0');

  return {
    startDate: `${year}-${month}-${day}`,
    endDate: `${year}-${month}-${day}`,
    label: cleanHtmlText(value)
  };
}

function parseClockTimeLabel(value) {
  const match = cleanHtmlText(value).match(/(\d{1,2}):(\d{2})\s*(am|pm)/i);
  if (!match) {
    return '';
  }

  let hour = Number(match[1]);
  const minute = match[2];
  const meridiem = match[3].toLowerCase();
  if (meridiem === 'pm' && hour !== 12) hour += 12;
  if (meridiem === 'am' && hour === 12) hour = 0;
  return `${String(hour).padStart(2, '0')}:${minute}`;
}

function parseLooseDateLabel(value) {
  const match = cleanHtmlText(value).match(/([A-Za-z]+)\s+(\d{1,2})(?:\s*-\s*(\d{1,2}))?/);
  if (!match) {
    return { startDate: '', endDate: '', label: cleanHtmlText(value) };
  }

  const monthNumber = monthNumberFromLabel(match[1]);
  if (!monthNumber) {
    return { startDate: '', endDate: '', label: cleanHtmlText(value) };
  }

  const year = inferYear(monthNumber);
  const startDay = String(Number(match[2])).padStart(2, '0');
  const endDay = String(Number(match[3] || match[2])).padStart(2, '0');
  const month = String(monthNumber).padStart(2, '0');

  return {
    startDate: `${year}-${month}-${startDay}`,
    endDate: `${year}-${month}-${endDay}`,
    label: cleanHtmlText(value)
  };
}

function htmlToLines(text) {
  const stripped = text
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|section|article|li|h1|h2|h3|h4|h5|h6)>/gi, '\n')
    .replace(/<[^>]+>/g, '\n');

  return stripped
    .split(/\r?\n/)
    .map(cleanHtmlText)
    .filter(Boolean);
}

function inferHtmlEventTag(source, title, subtitle) {
  const text = `${title} ${subtitle}`.toLowerCase();

  if (source.sourceType === 'music_events') {
    return 'Live Music';
  }

  if (/\bconcert\b|\bmusic\b|\bsoundtrack\b|\bjazz\b|\borchestra\b|\bsymphony\b|\bensemble\b|\bband\b/.test(text)) {
    return 'Live Music';
  }

  return 'Culture';
}

function parseUscbCenterForTheArtsEvents(text, source) {
  const lines = htmlToLines(text);
  const startIndex = lines.findIndex((line) => line.toLowerCase() === 'upcoming events');
  if (startIndex === -1) {
    return [];
  }

  const events = [];
  const section = lines.slice(startIndex + 1);
  const datePattern = /^[A-Za-z]+\s+\d{1,2}(?:\s*-\s*\d{1,2})?$/;

  for (let index = 0; index < section.length; index += 1) {
    const line = section[index];
    if (/^all shows$/i.test(line) || /^thank you/i.test(line)) {
      break;
    }
    if (!datePattern.test(line)) {
      continue;
    }

    const title = section[index + 1] || '';
    const subtitle = section[index + 2] || '';
    const parsedDate = parseLooseDateLabel(line);
    if (!parsedDate.startDate || !title) {
      continue;
    }

    events.push({
      Name: title,
      Tags: inferHtmlEventTag(source, title, subtitle),
      StartDate: parsedDate.startDate,
      EndDate: parsedDate.endDate,
      StartTime: '',
      EndTime: '',
      AllDay: parsedDate.startDate !== parsedDate.endDate ? 'yes' : '',
      Location: source.scope,
      Address: 'USCB Center for the Arts, 805 Carteret Street, Beaufort, SC 29902',
      Website: source.eventsUrl,
      Source: source.name,
      Notes: subtitle || source.notes || ''
    });
  }

  return events;
}

function parseMusicFarmEvents(text, source) {
  const events = [];
  const articlePattern = /<article class="event-card(?! event-ad)[^"]*[\s\S]*?<\/article>/gi;
  const blocks = text.match(articlePattern) || [];

  blocks.forEach((block) => {
    const titleMatch = block.match(/<div class="event-title">[\s\S]*?<a href="([^"]+)">([\s\S]*?)<\/a>/i);
    const dateMatch = block.match(/<div class="event-date">([\s\S]*?)<\/div>/i);
    const timesMatch = block.match(/<div class="event-times">([\s\S]*?)<\/div>/i);
    const presentedByMatch = block.match(/<div class="event-presented-by">([\s\S]*?)<\/div>/i);
    const supportingActsMatch = block.match(/<div class="event-supporting-acts">([\s\S]*?)<\/div>/i);

    const detailUrl = titleMatch ? cleanHtmlText(titleMatch[1]) : '';
    const title = titleMatch ? cleanHtmlText(stripHtmlTags(titleMatch[2])) : '';
    const parsedDate = parseMonthDayYearLabel(dateMatch ? stripHtmlTags(dateMatch[1]) : '');
    const timesLabel = cleanHtmlText(stripHtmlTags(timesMatch ? timesMatch[1] : ''));
    const showTimeMatch = timesLabel.match(/Show:\s*(\d{1,2}:\d{2}\s*(?:am|pm))/i);
    const doorsTimeMatch = timesLabel.match(/Doors:\s*(\d{1,2}:\d{2}\s*(?:am|pm))/i);
    const notes = [
      presentedByMatch ? cleanHtmlText(stripHtmlTags(presentedByMatch[1])) : '',
      supportingActsMatch ? cleanHtmlText(stripHtmlTags(supportingActsMatch[1])) : '',
      timesLabel
    ].filter(Boolean).join(' | ');

    if (!title || !parsedDate.startDate) {
      return;
    }

    events.push({
      Name: title,
      Tags: 'Live Music',
      StartDate: parsedDate.startDate,
      EndDate: parsedDate.endDate,
      StartTime: parseClockTimeLabel(showTimeMatch ? showTimeMatch[1] : (doorsTimeMatch ? doorsTimeMatch[1] : '')),
      EndTime: '',
      AllDay: '',
      Location: source.scope,
      Address: '32 Ann Street, Charleston, SC 29403',
      Website: detailUrl || source.eventsUrl,
      Source: source.name,
      Notes: notes || source.notes || ''
    });
  });

  return dedupeRows(events);
}

function mapCharlestonMusicHallTag(block) {
  const className = (block.match(/<article class="([^"]+)"/i) || [])[1] || '';
  const normalized = className.toLowerCase();

  if (/\btm_classifications-(rock|metal|nu-metal|folk|classical|symphonic|alternative-rock)\b/.test(normalized)) {
    return 'Live Music';
  }

  if (/\btm_classifications-charleston-jazz\b/.test(normalized)) {
    return 'Live Music';
  }

  if (/\btm_classifications-comedy\b/.test(normalized)) {
    return 'Comedy';
  }

  if (/\btm_classifications-lecture-seminar\b/.test(normalized)) {
    return 'Education';
  }

  if (/\btm_classifications-(arts-theatre|miscellaneous|spoleto-festival-usa)\b/.test(normalized)) {
    return 'Culture';
  }

  return 'Live Music';
}

function parseCharlestonMusicHallEvents(text, source) {
  const events = [];
  const articlePattern = /<article class="event-card(?! event-ad)[^"]*[\s\S]*?<\/article>/gi;
  const blocks = text.match(articlePattern) || [];

  blocks.forEach((block) => {
    const titleMatch = block.match(/<div class="event-title">[\s\S]*?<a href="([^"]+)">([\s\S]*?)<\/a>/i);
    const dateMatch = block.match(/<div class="event-date">([\s\S]*?)<\/div>/i);
    const timesMatch = block.match(/<div class="event-times">([\s\S]*?)<\/div>/i);
    const ticketMatch = block.match(/<div class="event-link">[\s\S]*?<a[^>]*href="([^"]+)"/i);

    const detailUrl = titleMatch ? cleanHtmlText(titleMatch[1]) : '';
    const title = titleMatch ? cleanHtmlText(stripHtmlTags(titleMatch[2])) : '';
    const parsedDate = parseMonthDayYearLabel(dateMatch ? stripHtmlTags(dateMatch[1]) : '');
    const timesLabel = cleanHtmlText(stripHtmlTags(timesMatch ? timesMatch[1] : ''));
    const showTimeMatch = timesLabel.match(/Show:\s*(\d{1,2}:\d{2}\s*(?:am|pm))/i);
    const doorsTimeMatch = timesLabel.match(/Doors:\s*(\d{1,2}:\d{2}\s*(?:am|pm))/i);
    const ticketUrl = ticketMatch ? cleanHtmlText(ticketMatch[1]) : '';
    const notes = [
      timesLabel,
      ticketUrl ? `Tickets: ${ticketUrl}` : ''
    ].filter(Boolean).join(' | ');

    if (!title || !parsedDate.startDate) {
      return;
    }

    events.push({
      Name: title,
      Tags: mapCharlestonMusicHallTag(block),
      StartDate: parsedDate.startDate,
      EndDate: parsedDate.endDate,
      StartTime: parseClockTimeLabel(showTimeMatch ? showTimeMatch[1] : (doorsTimeMatch ? doorsTimeMatch[1] : '')),
      EndTime: '',
      AllDay: '',
      Location: source.scope,
      Address: '37 John Street, Charleston, SC 29403',
      Website: detailUrl || source.eventsUrl,
      Source: source.name,
      Notes: notes || source.notes || ''
    });
  });

  return dedupeRows(events);
}

function parseWindjammerEvents(text, source) {
  const events = [];
  const blockPattern = /<div class="event-content[^"]*">[\s\S]*?<div class="defbtn">[\s\S]*?<\/div>[\s\S]*?<\/div>\s*<\/div>/gi;
  const blocks = text.match(blockPattern) || [];

  blocks.forEach((block) => {
    const dateMatch = block.match(/<div class="event-content-date">[\s\S]*?<p><b>\s*(\d{1,2})\s*<\/b>\s*([A-Za-z]+),\s*(\d{4})<\/p>/i);
    const titleMatch = block.match(/<h2><a href="([^"]+)">([\s\S]*?)<\/a><\/h2>/i);
    const timeMatch = block.match(/<ul>[\s\S]*?<li>[^<]*<\/li>\s*<li>([^<]+)<\/li>/i);
    const excerptMatch = block.match(/<p class="event-excerpt">([\s\S]*?)<\/p>/i);
    const ticketMatch = block.match(/<div class="defbtn">[\s\S]*?<a[^>]*href="([^"]*)"[^>]*>Buy Tickets<\/a>/i);

    const title = titleMatch ? cleanHtmlText(stripHtmlTags(titleMatch[2])) : '';
    const detailUrl = titleMatch ? cleanHtmlText(titleMatch[1]) : '';
    const parsedDate = dateMatch
      ? parseMonthDayCommaYearLabel(`${dateMatch[1]} ${dateMatch[2]}, ${dateMatch[3]}`)
      : { startDate: '', endDate: '' };
    const timeLabel = cleanHtmlText(timeMatch ? timeMatch[1] : '');
    const excerpt = cleanHtmlText(stripHtmlTags(excerptMatch ? excerptMatch[1] : ''));
    const ticketUrl = ticketMatch ? cleanHtmlText(ticketMatch[1]) : '';
    const notes = [
      timeLabel,
      excerpt,
      ticketUrl ? `Tickets: ${ticketUrl}` : ''
    ].filter(Boolean).join(' | ');

    if (!title || !parsedDate.startDate) {
      return;
    }

    events.push({
      Name: title,
      Tags: 'Live Music',
      StartDate: parsedDate.startDate,
      EndDate: parsedDate.endDate,
      StartTime: parseClockTimeLabel(timeLabel),
      EndTime: '',
      AllDay: '',
      Location: source.scope,
      Address: '1008 Ocean Boulevard, Isle of Palms, SC 29451',
      Website: detailUrl || source.eventsUrl,
      Source: source.name,
      Notes: notes || source.notes || ''
    });
  });

  return dedupeRows(events);
}

function parseUscbChamberMusicEvents(text, source) {
  const lines = htmlToLines(text);
  const season = lines.map(line => line.match(/\b(20\d{2})\s*[-–]\s*(\d{2}|20\d{2})\s+SEASON\b/i)).find(Boolean);
  if (!season) throw new Error('Chamber music season not found');
  const startYear = Number(season[1]);
  const endYear = season[2].length === 2 ? Number(season[1].slice(0,2) + season[2]) : Number(season[2]);
  const schedule = lines.find(line => /November\s+\d+.*January\s+\d+.*February\s+\d+/i.test(line));
  if (!schedule) throw new Error('Chamber music schedule not found');
  const soldOut = lines.some(line => /in.person seating is sold.out/i.test(line));
  const dates = [...schedule.matchAll(/([A-Za-z]+)\s+(\d{1,2})/g)];
  const rows = dates.map(match => {
    const month = monthNumberFromLabel(match[1]);
    if (!month) return null;
    const date = [month >= 7 ? startYear : endYear, String(month).padStart(2,'0'), String(Number(match[2])).padStart(2,'0')].join('-');
    return {Name:'USCB Chamber Music Concert', Tags:'Live Music', StartDate:date, EndDate:date, StartTime:'', EndTime:'', AllDay:'', Location:'Beaufort, SC', Address:'USCB Center for the Arts, 805 Carteret Street, Beaufort, SC 29902', Website:source.eventsUrl, Source:source.name, Notes:soldOut ? 'In-person season sold out; check virtual access on organizer website.' : 'Check organizer website for performance time and tickets.'};
  }).filter(Boolean);
  if (!rows.length) throw new Error('No chamber music dates parsed');
  return dedupeRows(rows);
}


function parseStructuredEvents(text, source) {
  const events = [];
  const visit = node => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(visit); return; }
    const types = [node['@type']].flat();
    if (types.some(t => typeof t === 'string' && /Event$/.test(t)) && typeof node.name === 'string') {
      const start = String(node.startDate || '').match(/^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}))?/);
      const end = String(node.endDate || '').match(/^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}))?/);
      const location = Array.isArray(node.location) ? node.location[0] : node.location;
      const address = location?.address;
      const addressText = typeof address === 'string' ? address : [address?.streetAddress,address?.addressLocality,address?.addressRegion,address?.postalCode].filter(Boolean).join(', ');
      if (start && !/Cancelled|Postponed/i.test(node.eventStatus || '')) events.push({
        Name:cleanHtmlText(node.name), Tags:inferHtmlEventTag(source,node.name,''), StartDate:start[1], EndDate:end?.[1] || start[1], StartTime:start[2] || '', EndTime:end?.[2] || '', AllDay:'', Location:source.scope, Address:[location?.name,addressText].filter(Boolean).join(', '), Website:typeof node.url === 'string' ? new URL(node.url,source.eventsUrl).href : source.eventsUrl, Source:source.name, Notes:''
      });
    }
    Object.values(node).forEach(visit);
  };
  for (const match of text.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try { visit(JSON.parse(match[1])); } catch (error) { console.warn(source.name + ': invalid structured data: ' + error.message); }
  }
  return dedupeRows(events);
}

function parseLunchWithAuthors(text, source) {
  const structured = parseStructuredEvents(text, source);
  if (structured.length) return structured;
  const lines = htmlToLines(text);
  const rows = [];
  const noon = lines.some(line => /all luncheons will be held at 12\s*pm/i.test(line));
  const venue = lines.some(line => /Belfair Clubhouse/i.test(line)) && lines.some(line => /200 Belfair Oaks Blvd/i.test(line));
  for (let i=0;i<lines.length;i++) {
    const match = lines[i].match(/^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)?[,]?\s*([A-Za-z]+)\s+(\d{1,2}),?\s+(20\d{2})$/i);
    if (!match || !monthNumberFromLabel(match[1])) continue;
    const title = lines[i+1] || '';
    if (!/^[A-Z][a-z]+(?:\s+[A-Z][a-z]+){1,3}$/.test(title)) continue;
    const date = parseMonthDayYearLabel(match[1]+' '+match[2]+', '+match[3]).startDate;
    rows.push({Name:'Lunch with Authors: '+title,Tags:'Literary',StartDate:date,EndDate:date,StartTime:noon?'12:00':'',EndTime:'',AllDay:'',Location:source.scope,Address:venue?'Belfair Clubhouse, 200 Belfair Oaks Blvd, Bluffton, SC':'',Website:source.eventsUrl,Source:source.name,Notes:'Tickets required; check organizer for availability. Reservations due seven days before each luncheon.'});
  }
  if (!rows.length) throw new Error('No explicit dated author listings found');
  return dedupeRows(rows);
}

function parseSupplementalEvents(text, source) {
  const rows = parseStructuredEvents(text, source);
  if (!rows.length) throw new Error('No structured Event records found; preserving previous listings');
  return rows;
}

function parseHtmlEvents(source, text) {
  if (source.name === 'USCB Lunch with Authors') return parseLunchWithAuthors(text, source);
  if (['USCB Sea Islands Center Gallery','USCB OLLI','Beaufort Lifestyle'].includes(source.name)) return parseSupplementalEvents(text, source);

  if (source.name === 'USCB Chamber Music') return parseUscbChamberMusicEvents(text, source);

  if (source.name === 'USCB Center for the Arts') {
    return parseUscbCenterForTheArtsEvents(text, source);
  }

  if (source.name === 'Music Farm') {
    return parseMusicFarmEvents(text, source);
  }

  if (source.name === 'Charleston Music Hall') {
    return parseCharlestonMusicHallEvents(text, source);
  }

  if (source.name === 'The Windjammer') {
    return parseWindjammerEvents(text, source);
  }

  return [];
}

function isWithinImportWindow(row) {
  if (!row.StartDate) {
    return false;
  }

  const minDate = addDays(todayIso(), -LOOKBACK_DAYS);
  const maxDate = addDays(todayIso(), LOOKAHEAD_DAYS);
  const effectiveEnd = row.EndDate || row.StartDate;

  return effectiveEnd >= minDate && row.StartDate <= maxDate;
}

function shouldIncludeEvent(source, row) {
  const haystack = `${row.Name || ''} ${row.Notes || ''}`;
  return !EXCLUDED_TEXT_PATTERNS.some((pattern) => pattern.test(haystack));
}

function mapEventType(sourceType, event) {
  const categoryValue = cleanIcalText(getFirstValue(event, 'CATEGORIES'));
  const category = categoryValue.split(',').map((part) => part.trim()).find(Boolean);
  if (category) {
    return category.replace(/\b\w/g, (char) => char.toUpperCase());
  }

  const mapping = {
    market_events: 'Market',
    education_events: 'Education',
    library_events: 'Education',
    music_events: 'Live Music',
    regional_events: 'Culture',
    official_calendar: 'Civic',
    organization_events: 'Culture'
  };

  return mapping[sourceType] || 'Culture';
}

function normalizeSentence(value) {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\s+([.,;:!?])/g, '$1');
}

function isCivicMeetingName(value) {
  return /\b(board|committee|council|workshop|caucus|commission|district|authority|task force|advisory|session|meeting|budget|election|review|hearing|trustees?)\b/i.test(String(value || ''));
}

function isCivicDescription(value) {
  return /\b(meeting|agenda|budget|workshop|public hearing|board|committee|council|commission|trustee|session|election|caucus|district|authority|ordinance|resolution|minutes)\b/i.test(String(value || ''));
}

function isNatureWalkDescription(value) {
  return /\b(guided walk|bird|birding|alligator|wetland|species of birds|life of the american alligator|wildlife)\b/i.test(String(value || ''));
}

function sanitizeImportedNotes(source, row) {
  const notes = normalizeSentence(row.Notes);
  if (!notes) {
    return '';
  }

  const isOfficialCalendar = source.sourceType === 'official_calendar';
  const isCivicEvent = row.Tags === 'Civic' || isCivicMeetingName(row.Name);

  if (isOfficialCalendar && isCivicEvent) {
    if (isNatureWalkDescription(notes)) {
      return '';
    }

    if (!isCivicDescription(notes) && notes.length > 140) {
      return '';
    }
  }

  return notes;
}

function deriveLocation(scope, rawLocation) {
  const cleaned = cleanIcalText(rawLocation);
  if (!cleaned) {
    return scope;
  }

  if (cleaned.includes(',')) {
    const parts = cleaned.split(',').map((part) => part.trim()).filter(Boolean);
    if (parts.length >= 2) {
      return parts.slice(-2).join(', ');
    }
  }

  return scope || cleaned;
}

function buildEventRow(source, event) {
  const name = cleanIcalText(getFirstValue(event, 'SUMMARY'));
  if (!name) {
    return null;
  }

  const dtStart = parseDateTime(getFirstKey(event, 'DTSTART'), getFirstValue(event, 'DTSTART'));
  const dtEnd = parseDateTime(getFirstKey(event, 'DTEND'), getFirstValue(event, 'DTEND'));
  const location = getFirstValue(event, 'LOCATION');
  const description = cleanIcalText(getFirstValue(event, 'DESCRIPTION'));
  const url = cleanIcalText(getFirstValue(event, 'URL')) || source.eventsUrl;

  return {
    Name: name,
    Tags: mapEventType(source.sourceType, event),
    StartDate: dtStart.date,
    EndDate: dtStart.allDay && dtEnd.date ? subtractOneDay(dtEnd.date) : (dtEnd.date || dtStart.date),
    StartTime: dtStart.time,
    EndTime: dtEnd.allDay ? '' : dtEnd.time,
    AllDay: dtStart.allDay ? 'yes' : '',
    Location: deriveLocation(source.scope, location),
    Address: cleanIcalText(location),
    Website: url,
    Source: source.name,
    Notes: sanitizeImportedNotes(source, {
      Name: name,
      Tags: mapEventType(source.sourceType, event),
      Notes: description
    })
  };
}

function dedupeRows(rows) {
  const seen = new Set();
  return rows.filter((row) => {
    const key = [row.Source, row.Name, row.StartDate, row.StartTime].join('||');
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

function dedupeSupplementalRows(rows) {
  const supplemental = new Set(['Beaufort Lifestyle', 'USCB OLLI']);
  const normalize = value => String(value || '').normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const key = row => [normalize(row.Name), row.StartDate, row.StartTime, normalize(row.Address || row.Location)].join('|');
  const primaryRows = rows.filter(row => !supplemental.has(row.Source));
  const primary = new Set(primaryRows.map(key));
  const seen = new Set();
  return rows.filter(row => {
    if (!supplemental.has(row.Source)) return true;
    const k = key(row);
    const name = normalize(row.Name);
    const literaryDuplicate = row.Source === 'Beaufort Lifestyle' && name.split(' ').length >= 2 && primaryRows.some(p =>
      p.StartDate === row.StartDate && /\bauthor\b|\bliterary\b/i.test(p.Name+' '+p.Source) &&
      (' '+normalize(p.Name)+' ').includes(' '+name+' ') &&
      (!row.StartTime || !p.StartTime || row.StartTime === p.StartTime) &&
      normalize(p.Location).split(' ')[0] === normalize(row.Location).split(' ')[0]);
    if (primary.has(k) || seen.has(k) || literaryDuplicate) return false;
    seen.add(k);
    return true;
  });
}

function sortRows(rows) {
  return [...rows].sort((left, right) => {
    const leftKey = [left.StartDate || '9999-12-31', left.StartTime || '23:59', left.Name.toLowerCase(), left.Source.toLowerCase()];
    const rightKey = [right.StartDate || '9999-12-31', right.StartTime || '23:59', right.Name.toLowerCase(), right.Source.toLowerCase()];
    return leftKey.join('||').localeCompare(rightKey.join('||'));
  });
}


function parseOlliCalendar(text, source, year, month) {
  const rows = [];
  for (const cell of text.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)) {
    const lines = htmlToLines(cell[1]);
    const day = Number(lines[0]);
    if (!Number.isInteger(day) || day < 1 || day > 31) continue;
    const date = year+'-'+String(month).padStart(2,'0')+'-'+String(day).padStart(2,'0');
    if (new Date(date+'T12:00:00Z').getUTCMonth()+1 !== month) continue;
    for (let i=1;i<lines.length;i++) {
      const title = lines[i].match(/^\([A-Z][A-Z0-9, /]+\)\s+(.+)/i);
      if (!title) continue;
      const next = lines.slice(i+1,i+8);
      const time = next.find(x=>/\d{1,2}:\d{2}\s*[ap]m\s*[-–]\s*\d{1,2}:\d{2}\s*[ap]m/i.test(x));
      if (!time) continue;
      const venue = next[next.indexOf(time)+1] || '';
      if (!/campus|offsite|zoom/i.test(venue)) continue;
      const times = time.match(/\d{1,2}:\d{2}\s*[ap]m/gi);
      rows.push({Name:title[1],Tags:'Education',StartDate:date,EndDate:date,StartTime:parseClockTimeLabel(times[0]),EndTime:parseClockTimeLabel(times[1]),AllDay:'',Location:source.scope,Address:venue,Website:source.eventsUrl,Source:source.name,Notes:'OLLI membership or registration may be required.'});
    }
  }
  return dedupeRows(rows);
}

async function fetchOlliCalendar(source) {
  const rows = [];
  for (let offset=-1;offset<=3;offset++) {
    const d = new Date(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth()+offset);
    const year=d.getUTCFullYear(), month=d.getUTCMonth()+1;
    const url='https://www.enrole.com/uscbolli/jsp/calendar.jsp?category=&month='+month+'&year='+year;
    rows.push(...parseOlliCalendar(await fetchText(url),{...source,eventsUrl:url},year,month));
  }
  if (!rows.length) throw new Error('No OLLI calendar cells parsed');
  return dedupeRows(rows);
}

async function fetchLifestyleEvents(text, source) {
  const links = new Set();
  for (const a of text.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    if (!/events\s*(?:&|&amp;|and)\s*happenings/i.test(cleanHtmlText(stripHtmlTags(a[2])))) continue;
    const url = new URL(a[1],source.eventsUrl);
    if (url.hostname === new URL(source.eventsUrl).hostname) links.add(url.href);
  }
  const rows=[];
  for (const url of [...links].slice(0,6)) {
    const html=await fetchText(url);
    const article=html.match(/<article\b[\s\S]*?<\/article>/i)?.[0] || html;
    const year=url.match(/\/(20\d{2})\//)?.[1];
    if (!year) continue;
    const lines=htmlToLines(article);
    for(let i=1;i<lines.length;i++) {
      const m=lines[i].match(/^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),?\s+([A-Za-z]+)\s+(\d{1,2})(?:,\s*(20\d{2}))?\s*[-–,]?\s*(.*)$/i);
      if(!m || !monthNumberFromLabel(m[1])) continue;
      const title=lines[i-1];
      if(!title || title.length>160 || /read more|courtesy|^\d/.test(title.toLowerCase())) continue;
      const date=parseMonthDayYearLabel(m[1]+' '+m[2]+', '+(m[3]||year)).startDate;
      const weekday=lines[i].split(/[ ,]/)[0];
      if(new Date(date+'T12:00:00Z').toLocaleDateString('en-US',{weekday:'long',timeZone:'UTC'}).toLowerCase()!==weekday.toLowerCase()) continue;
      rows.push({Name:title,Tags:'Culture',StartDate:date,EndDate:date,StartTime:'',EndTime:'',AllDay:'',Location:source.scope,Address:'',Website:url,Source:source.name,Notes:m[4]});
    }
  }
  if(!rows.length) throw new Error('No dated monthly article listings parsed');
  return dedupeRows(rows);
}


function parseArtsHhiDate(label) {
  const months = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ');
  const m = label.trim().match(/^([a-z]+)\s+(\d{1,2})(?:,?\s+(20\d{2}))?(?:\s*[-–—]\s*(?:([a-z]+)\s+)?(\d{1,2}),?\s*(20\d{2})?)?$/i);
  if (!m || !(m[3] || m[6])) return null;
  const a = months.indexOf(m[1].slice(0,3).toLowerCase())+1;
  const b = m[4] ? months.indexOf(m[4].slice(0,3).toLowerCase())+1 : a;
  const y = Number(m[3] || m[6]) - (!m[3] && b<a ? 1 : 0);
  const z = Number(m[6] || y+(b<a?1:0));
  const iso = (year,month,day) => {
    if (!month) return '';
    const d = new Date(Date.UTC(year,month-1,Number(day)));
    return d.getUTCMonth()===month-1 && d.getUTCDate()===Number(day) ? d.toISOString().slice(0,10) : '';
  };
  const startDate=iso(y,a,m[2]), endDate=iso(z,b,m[5]||m[2]);
  return startDate && endDate && endDate>=startDate ? {startDate,endDate} : null;
}

function parseArtsHhiEvents(text, source) {
  const rows=[];
  const headings=[...text.matchAll(/<h3\b[^>]*>([\s\S]*?)<\/h3>/gi)];
  for (let i=0;i<headings.length;i++) {
    const h=headings[i], title=cleanHtmlText(stripHtmlTags(h[1]));
    if (!title) continue;
    const before=htmlToLines(text.slice(i ? headings[i-1].index+headings[i-1][0].length : 0,h.index));
    const date=before.slice(-12).reverse().map(parseArtsHhiDate).find(Boolean);
    if (!date || before.slice(-3).some(x=>/^community partner$/i.test(x))) continue;
    const after=text.slice(h.index+h[0].length,headings[i+1]?.index ?? text.length);
    const link=[...after.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)].find(a=>/^learn more$/i.test(cleanHtmlText(stripHtmlTags(a[2]))));
    if (!link) continue;
    const url=new URL(cleanHtmlText(link[1]),source.eventsUrl);
    if (url.hostname!==new URL(source.eventsUrl).hostname || !/^\/(?:theater-series|presenting-series|special-events|education)\//.test(url.pathname)) continue;
    const description=htmlToLines(after.slice(0,link.index)).join(' ');
    const tag=/comedy|comedian/i.test(description)?'Comedy':url.pathname.startsWith('/theater-series/')||url.pathname.includes('taste-of-gullah')?'Culture':inferHtmlEventTag(source,title,description);
    rows.push({Name:title,Tags:tag,StartDate:date.startDate,EndDate:date.endDate,StartTime:'',EndTime:'',AllDay:'',Location:source.scope,Address:'Arts Center of Coastal Carolina, 14 Shelter Cove Lane, Hilton Head Island, SC 29928',Website:url.href,Source:source.name,Notes:date.startDate!==date.endDate?'Production run; check organizer for individual performance dates and times.':'Check organizer for performance time and tickets.'});
  }
  return dedupeRows(rows);
}

async function fetchArtsHhiEvents(text,source) {
  const rows=parseArtsHhiEvents(text,source);
  if (!rows.length) throw new Error('No dated Arts Center cards parsed');
  const extra=[];
  for (const row of rows) {
    try {
      const html=await fetchText(row.Website);
      const related=parseArtsHhiEvents(html,source);
      extra.push(...related);
      if(row.StartDate!==row.EndDate) continue;
      const lines=htmlToLines(html);
      const idx=lines.findIndex(x=>parseArtsHhiDate(x)?.startDate===row.StartDate);
      const label=idx>=0?lines[idx+1]||'':'';
      const range=label.match(/^(\d{1,2}:\d{2})\s*[-–—]\s*(\d{1,2}:\d{2})\s*(am|pm)$/i);
      if(range && Number(range[1].split(':')[0])===12) {
        row.StartTime=parseClockTimeLabel(range[1]+' '+range[3]);
        row.EndTime=parseClockTimeLabel(range[2]+' '+range[3]);
      } else if (/^\d{1,2}:\d{2}\s*[ap]m(?:\s*(?:&|and|,)\s*\d{1,2}:\d{2}\s*[ap]m)*$/i.test(label)) {
        const times=[...label.matchAll(/\d{1,2}:\d{2}\s*[ap]m/gi)].map(m=>parseClockTimeLabel(m[0]));
        row.StartTime=times[0];
        extra.push(...times.slice(1).map(t=>({...row,StartTime:t})));
      }
    } catch(error) { console.warn(source.name+': '+row.Website+': '+error.message); }
  }
  const keys=new Set(rows.map(r=>r.Website+'|'+r.StartDate));
  return dedupeRows([...rows,...extra.filter(r=>r.StartTime || !keys.has(r.Website+'|'+r.StartDate))]);
}

async function main() {
  const sources = readSources();
  const fetchableSources = sources.filter(isFetchableSource);
  const existingRows = readCsv(EVENTS_PATH);
  const managedSources = new Set(fetchableSources.map((source) => source.name));

  const importedRows = [];
  const failures = [];
  const successfulSources = new Set();
  for (const source of fetchableSources) {
    try {
      const targetUrl = source.fetchMethod === 'html_scrape' ? source.eventsUrl : source.subscriptionUrl;
      const text = source.name === 'USCB OLLI' ? '' : await fetchText(targetUrl);
      const parsedEvents = (
        source.fetchMethod === 'html_scrape'
          ? source.name === 'Arts Center of Coastal Carolina' ? await fetchArtsHhiEvents(text, source) : source.name === 'USCB OLLI' ? await fetchOlliCalendar(source) : source.name === 'Beaufort Lifestyle' ? await fetchLifestyleEvents(text, source) : parseHtmlEvents(source, text)
          : parseIcal(text)
              .map((event) => buildEventRow(source, event))
              .filter(Boolean)
      )
        .filter(isWithinImportWindow)
        .filter((row) => shouldIncludeEvent(source, row));
      if (!parsedEvents.length && ['Arts Center of Coastal Carolina','USCB Chamber Music','USCB Lunch with Authors','USCB Sea Islands Center Gallery','USCB OLLI','Beaufort Lifestyle'].includes(source.name)) throw new Error('No events in import window; preserving previous listings');
      importedRows.push(...parsedEvents);
      successfulSources.add(source.name);
    } catch (error) {
      failures.push(`${source.name}: ${error.message}`);
    }
  }

  const preservedRows = existingRows.filter((row) => {
    const source = row.Source.trim();
    return !managedSources.has(source) || !successfulSources.has(source);
  });
  const mergedRows = sortRows(dedupeSupplementalRows(dedupeRows([...preservedRows, ...importedRows])));
  fs.writeFileSync(EVENTS_PATH, stringifyCsv(mergedRows, EVENT_HEADERS), 'utf8');
  console.log(`Imported ${importedRows.length} subscribed events from ${fetchableSources.length} source(s).`);
  if (failures.length > 0) {
    console.warn(`Skipped ${failures.length} source(s):`);
    failures.forEach((failure) => console.warn(`- ${failure}`));
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
