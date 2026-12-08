#!/usr/bin/env node

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const ISSUES_PATH = path.join(ROOT, 'data', 'newsletter-issues.json');
const API_BASE = 'https://api.buttondown.email/v1';
const TIME_ZONE = 'America/New_York';
const ENV_PATHS = [
  path.join(ROOT, '.env.local'),
  path.join(ROOT, '.env')
];
const FORCE_RESEND = process.argv.includes('--force');

function loadEnvFile() {
  for (const envPath of ENV_PATHS) {
    if (!fs.existsSync(envPath)) {
      continue;
    }

    const text = fs.readFileSync(envPath, 'utf8');
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) {
        continue;
      }

      const separatorIndex = line.indexOf('=');
      if (separatorIndex === -1) {
        continue;
      }

      const key = line.slice(0, separatorIndex).trim();
      let value = line.slice(separatorIndex + 1).trim();
      if (!key || process.env[key] !== undefined) {
        continue;
      }

      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }

      process.env[key] = value;
    }

    return envPath;
  }

  return '';
}

function readJson(filePath, fallback) {
  if (!fs.existsSync(filePath)) {
    return fallback;
  }

  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function writeJson(filePath, value) {
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function pad(value) {
  return String(value).padStart(2, '0');
}

function getTodayParts() {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  });

  const parts = formatter.formatToParts(new Date());
  const get = (type) => parts.find((part) => part.type === type)?.value;
  return {
    year: Number(get('year')),
    month: Number(get('month')),
    day: Number(get('day'))
  };
}

function dateUtcFromIso(isoDate) {
  const [year, month, day] = isoDate.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
}

function isoFromDateUtc(date) {
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

function getWeekRange() {
  const { year, month, day } = getTodayParts();
  const today = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));

  return {
    start: isoFromDateUtc(today)
  };
}

function slugifySectionTitle(title) {
  return String(title || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function shouldShowTopNav(section) {
  return Boolean(section?.title);
}

function navLabel(title) {
  const normalized = String(title || '').toLowerCase();
  if (normalized.includes('price watch')) {
    return 'Price Watch';
  }
  return 'Events';
}

function inferNewsletterTags(item, group) {
  const text = `${item?.name || ''} ${item?.note || ''}`.toLowerCase();

  if (group === 'Price Watch') {
    const [title] = String(item?.name || '').split('—').map((part) => part.trim());
    return title ? [title] : ['Other'];
  }

  if (group === 'Events') {
    if (/\bboard\b|\bcommittee\b|\bcouncil\b|\breview board\b|\btransportation\b|\bpublic facilities\b|\bsolid waste\b|\bfinance\b|\badministration\b|\beconomic development\b/.test(text)) return ['Civic'];
    if (/\bmusic\b|\bconcert\b|\bjazz\b|\bshow\b|\bband\b|\bsoundtrack\b/.test(text)) return ['Live Music'];
    if (/\bbowling\b|\bhockey\b|\bghost pirates\b|\bgame\b|\bsports?\b/.test(text)) return ['Sports'];
    if (/\barchitects?\b|\bhistoric\b|\bsymposium\b|\bmuseum\b|\blecture\b|\blibrary\b|\barts?\b|\bcultural\b|\btour\b/.test(text)) return ['Culture'];
    if (/\bbirding\b|\bwalk\b|\bpreserve\b|\bwetland\b|\bnature\b/.test(text)) return ['Nature'];
    return ['Other'];
  }

  return ['Other'];
}

function tagEmoji(tag) {
  const map = {
    Civic: '🏛️',
    'Live Music': '🎶',
    Sports: '🏅',
    Nature: '🌿',
    Culture: '🎨',
    Literary: '📚',
    Markets: '🧺',
    'Food Trucks': '🚚',
    Seafood: '🦐',
    Produce: '🥬',
    Honey: '🐝',
    Oysters: '🦪',
    'Grains & Mill Goods': '🌾',
    Mushrooms: '🍄',
    Microgreens: '🌱',
    'Farm Boxes': '📦',
    'Prepared Foods': '🍽️',
    Eggs: '🥚',
    Milk: '🥛',
    Bread: '🍞',
    Bananas: '🍌',
    Apples: '🍎',
    Potatoes: '🥔',
    Onions: '🧅',
    Tomatoes: '🍅',
    Lettuce: '🥬',
    Oranges: '🍊',
    Butter: '🧈',
    Chicken: '🐔',
    Beef: '🥩',
    Pork: '🐖',
    Other: '📌'
  };

  return map[tag] || '🏷️';
}

function collectNewsletterTags(sections) {
  const seen = new Set();
  const tags = [];

  for (const section of sections || []) {
    const group = navLabel(section.title);
    for (const item of section.items || []) {
      for (const tag of inferNewsletterTags(item, group)) {
        if (seen.has(tag)) {
          continue;
        }
        seen.add(tag);
        tags.push(tag);
      }
    }
  }

  return tags;
}

function normalizeNumericHistory(history) {
  if (!Array.isArray(history)) {
    return [];
  }

  return history
    .map((value) => Number(value))
    .filter((value) => Number.isFinite(value));
}

function hasPriceMovement(values) {
  if (!Array.isArray(values) || values.length < 2) {
    return false;
  }

  return values.some((value) => value !== values[0]);
}

function renderEmailSparkline(history) {
  const values = normalizeNumericHistory(history);
  if (!hasPriceMovement(values)) {
    return '';
  }

  const width = 84;
  const height = 24;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const spread = max - min || 1;
  const points = values.map((value, index) => {
    const x = (index / (values.length - 1)) * width;
    const y = height - ((value - min) / spread) * height;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');

  return `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="Price trend" style="display:inline-block; margin-left:8px; vertical-align:middle;"><polyline points="${points}" fill="none" stroke="#2e86ab" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"></polyline></svg>`;
}

function describePriceDelta(history) {
  const values = normalizeNumericHistory(history);
  if (values.length < 2) {
    return '';
  }

  const current = values[values.length - 1];
  const comparisonIndex = values.length >= 8 ? values.length - 8 : values.length - 2;
  const prior = values[comparisonIndex];
  const delta = Number((current - prior).toFixed(2));
  const label = values.length >= 8 ? 'from prior week' : 'since last check';

  if (delta === 0) {
    return `No change ${label}.`;
  }

  const direction = delta > 0 ? 'up' : 'down';
  return `$${Math.abs(delta).toFixed(2)} ${direction} ${label}.`;
}

function extractPriceHighlight(note) {
  const text = String(note || '');
  const match = text.match(/at (\$[0-9]+(?:\.[0-9]+)?(?:\/lb)?|\$[0-9]+(?:\.[0-9]+)? avg pack)/i);
  return match ? match[1] : '';
}

function normalizeText(value) {
  return String(value || '')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\s+([.,;:!?])/g, '$1');
}

function normalizeHttpUrl(value) {
  if (!value) {
    return '';
  }

  try {
    const url = new URL(String(value));
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : '';
  } catch (error) {
    return '';
  }
}

function formatIssueDate(value) {
  const date = new Date(`${value}T12:00:00`);
  if (Number.isNaN(date.getTime())) {
    return value;
  }

  return new Intl.DateTimeFormat('en-US', {
    timeZone: TIME_ZONE,
    month: 'long',
    day: 'numeric',
    year: 'numeric'
  }).format(date);
}

function splitSentences(value) {
  return normalizeText(value).match(/[^.!?]+[.!?]+|[^.!?]+$/g) || [];
}

function truncateNewsletterNote(value, maxSentences = 4, maxChars = 620) {
  const normalized = normalizeText(value);
  if (!normalized) {
    return { text: '', truncated: false };
  }

  const sentences = splitSentences(normalized);
  let text = sentences.slice(0, maxSentences).join(' ').trim() || normalized;
  let truncated = text.length < normalized.length;

  if (text.length > maxChars) {
    const clipped = text.slice(0, maxChars + 1).replace(/\s+\S*$/, '').trim();
    text = (clipped || text.slice(0, maxChars).trim()).replace(/[.,;:!?]+$/, '');
    truncated = true;
  }

  return { text, truncated };
}

const NEWSLETTER_CITY_RULES = [
  { pattern: /\bport royal\b|live oaks park|paris avenue/i, city: 'Port Royal' },
  { pattern: /\blady'?s island\b|crystal lake/i, city: "Lady's Island" },
  { pattern: /\bbeaufort\b|carteret street|ribaut road|john galt road|clear water way/i, city: 'Beaufort' },
  { pattern: /\bparris island\b/i, city: 'Parris Island' },
  { pattern: /\bst\.?\s*helena\b|\bsaint helena\b/i, city: 'St. Helena Island' },
  { pattern: /\bokatie\b|sun city|snake road|williams drive/i, city: 'Okatie' },
  { pattern: /\bbluffton\b|fording island|buckwalter|palmetto breeze/i, city: 'Bluffton' },
  { pattern: /\bhilton head\b|pinckney island/i, city: 'Hilton Head Island' },
  { pattern: /\bsavannah\b|enmarket arena/i, city: 'Savannah' },
  { pattern: /\bpooler\b/i, city: 'Pooler' },
  { pattern: /\bisle of palms\b|windjammer|ocean boulevard/i, city: 'Isle of Palms' },
  { pattern: /\bcharleston\b|maybank hwy|music farm|music hall|john street|ann street|29412/i, city: 'Charleston' }
];

function inferCity(item) {
  if (item?.city) {
    return item.city;
  }

  const text = `${item?.location || ''} ${item?.name || ''} ${item?.note || ''}`;
  const rule = NEWSLETTER_CITY_RULES.find((entry) => entry.pattern.test(text));
  if (rule) {
    return rule.city;
  }

  return normalizeText(item?.location).replace(/,\s*(SC|GA|United States).*$/i, '');
}

function isPriceWatchItem(item, sectionTitle = '') {
  if (String(sectionTitle || '').toLowerCase().includes('price watch')) {
    return true;
  }

  if (Array.isArray(item?.history)) {
    return true;
  }

  const tags = Array.isArray(item?.tags) ? item.tags : [];
  const priceTags = new Set([
    'Seafood',
    'Produce',
    'Honey',
    'Oysters',
    'Grains & Mill Goods',
    'Mushrooms',
    'Microgreens',
    'Farm Boxes',
    'Eggs',
    'Milk',
    'Bread',
    'Bananas',
    'Apples',
    'Potatoes',
    'Onions',
    'Tomatoes',
    'Lettuce',
    'Oranges',
    'Butter',
    'Chicken',
    'Beef',
    'Pork'
  ]);

  return tags.some((tag) => priceTags.has(tag)) && String(item?.name || '').includes('—');
}

function inferCostBadge(item, sectionTitle = '') {
  if (isPriceWatchItem(item, sectionTitle)) {
    return '';
  }

  if (item?.costType === 'free') {
    return `🆓 ${item.costLabel || 'Free'}`;
  }

  if (item?.costType === 'paid') {
    return `🎟️ ${item.costLabel || 'Paid'}`;
  }

  if (item?.costType === 'unknown') {
    return `❔ ${item.costLabel || 'Ask venue'}`;
  }

  const text = normalizeText(`${item?.name || ''} ${item?.note || ''}`).toLowerCase();

  if (/\b(free admission|free event|free show|free entry|free to attend|admission is free|no admission)\b|\$0\b/.test(text)) {
    return '🆓 Free';
  }

  if (/\$[0-9]|\btickets?\b|\badmission\b|\bcover\b|\badvance\b|\bday of show\b|\bdoor\b/.test(text)) {
    return '🎟️ Paid';
  }

  if (/\b(public meeting|board|committee|council|commission|caucus|public hearing)\b/.test(text)) {
    return '🆓 Free';
  }

  return '❔ Ask venue';
}

function formatDistance(item) {
  if (item?.distanceLabel) {
    return String(item.distanceLabel).replace(/\bmi\b/g, 'miles').replace(/^in Port Royal$/i, 'about 0 miles from Port Royal');
  }

  const miles = Number(item?.distanceMiles);
  if (!Number.isFinite(miles)) {
    return '';
  }

  return `about ${miles} miles from Port Royal`;
}

function formatCheckedOn(item) {
  return item && item.checkedOn ? `Checked on ${formatIssueDate(item.checkedOn)}` : '';
}

function formatSupplierName(item) {
  const explicitSupplier = item?.supplierName || item?.store || item?.sourceName || '';
  const supplier = explicitSupplier || String(item?.location || '').replace(/\s*\([^)]*\)\s*$/, '');
  return normalizeText(supplier);
}

function formatEmailIssueItem(item, sectionTitle) {
  const location = item.location ? `${item.location}` : '';
  const link = normalizeHttpUrl(item.link);
  const note = truncateNewsletterNote(item.note);
  const isPriceWatch = String(sectionTitle || '').toLowerCase().includes('price watch');
  const city = isPriceWatch ? '' : inferCity(item);
  const costBadge = inferCostBadge(item, sectionTitle);
  const distance = formatDistance(item);
  const checkedOn = isPriceWatch ? formatCheckedOn(item) : '';
  const supplierName = isPriceWatch ? formatSupplierName(item) : '';
  const eventMeta = [city, distance, costBadge].filter(Boolean).join(' | ');
  const sparklineSvg = item.name && item.name.includes('—') ? renderEmailSparkline(item.history) : '';
  const sparkline = sparklineSvg ? ` ${sparklineSvg}` : '';
  const priceHighlight = item.name && item.name.includes('—') ? extractPriceHighlight(item.note) : '';
  const priceDelta = item.name && item.name.includes('—') ? describePriceDelta(item.history) : '';

  if (isPriceWatch) {
    const sourceLink = link ? ` [source](${link})` : '';
    const lines = [
      `- ${itemEmoji(item)} **${item.name}**${sparkline}`,
      supplierName ? `  Supplier: ${supplierName}` : location ? `  ${location}` : '',
      checkedOn ? `  **${checkedOn}**` : '',
      priceHighlight ? `  **${priceHighlight}**` : '',
      priceDelta ? `  ${priceDelta}` : '',
      `  ${note.text}${sourceLink}`
    ].filter(Boolean);

    return lines.join('  \n');
  }

  const sourceLink = link ? ` [read more](${link})` : '';
  return `- ${itemEmoji(item)} **${item.name}**${sparkline}${eventMeta ? ` (${eventMeta})` : ''}: ${note.text}${sourceLink}`;
}

function formatIssueMarkdown(issue) {
  const lines = [
    `# No. ${issue.issueNumber}: ${issue.title}`,
    '',
    issue.preheader,
    '',
    issue.intro,
    ''
  ];

  for (const section of issue.sections || []) {
    lines.push(`## ${sectionEmoji(section.title)} ${section.title}`);
    lines.push('');

    for (const item of section.items || []) {
      lines.push(formatEmailIssueItem(item, section.title));
    }

    lines.push('');
  }

  lines.push('---');
  lines.push('');
  lines.push('You are receiving Port Royal Sounder because you subscribed for local updates from Beaufort County.');

  return lines.join('\n').trim();
}

function sectionEmoji(title) {
  const normalized = String(title || '').toLowerCase();

  if (normalized.includes('price watch')) return '📈';
  if (normalized.includes('special')) return '💸';
  return '🗓️';
}

function itemEmoji(item) {
  if (/\bbirding\b|\bnature (?:walk|program)\b|\bwildlife\b/i.test(item?.name || '')) return '🌿';
  if (/\bauthor\b|\bauthors\b|\bbook (?:talk|signing|launch)\b|\broger newman\b/i.test(item?.name || '')) return '📚';
  const explicitTag = Array.isArray(item?.tags) ? item.tags[0] : '';
  const explicitMap = {
    Civic: '🏛️',
    'Live Music': '🎶',
    Sports: '🏅',
    Nature: '🌿',
    Culture: '🎨',
    Literary: '📚',
    Markets: '🧺',
    'Food Trucks': '🚚',
    Seafood: '🦐',
    Produce: '🥬',
    Honey: '🐝',
    Oysters: '🦪',
    'Grains & Mill Goods': '🌾',
    Mushrooms: '🍄',
    Microgreens: '🌱',
    'Farm Boxes': '📦',
    'Prepared Foods': '🍽️',
    Eggs: '🥚',
    Milk: '🥛',
    Bread: '🍞',
    Bananas: '🍌',
    Apples: '🍎',
    Potatoes: '🥔',
    Onions: '🧅',
    Tomatoes: '🍅',
    Lettuce: '🥬',
    Oranges: '🍊',
    Butter: '🧈',
    Chicken: '🐔',
    Beef: '🥩',
    Pork: '🐖',
    Other: '📌'
  };
  if (explicitTag && explicitMap[explicitTag]) {
    return explicitMap[explicitTag];
  }

  const priceWatchTitle = String(item?.name || '').split('—')[0].trim();
  if (priceWatchTitle) {
    const priceMap = {
      Eggs: '🥚',
      Milk: '🥛',
      Bread: '🍞',
      Bananas: '🍌',
      Apples: '🍎',
      Potatoes: '🥔',
      Onions: '🧅',
      Tomatoes: '🍅',
      Lettuce: '🥬',
      Oranges: '🍊',
      Butter: '🧈',
      Chicken: '🐔',
      Beef: '🥩',
      Pork: '🐖',
      Seafood: '🦐',
      Produce: '🥬',
      Honey: '🐝',
      Oysters: '🦪',
      'Grains & Mill Goods': '🌾',
      Mushrooms: '🍄',
      Microgreens: '🌱',
      'Farm Boxes': '📦'
    };

    if (priceMap[priceWatchTitle]) {
      return priceMap[priceWatchTitle];
    }
  }

  const text = `${item?.name || ''} ${item?.note || ''}`.toLowerCase();

  if (/\bboard\b|\bcommittee\b|\bcouncil\b|\breview board\b|\btransportation\b|\bpublic facilities\b|\bsolid waste\b|\bfinance\b|\badministration\b|\beconomic development\b/.test(text)) return '🏛️';
  if (/\bmusic\b|\bconcert\b|\bjazz\b|\bshow\b|\bband\b|\bsoundtrack\b/.test(text)) return '🎶';
  if (/\barchitects?\b|\bhistoric\b|\bsymposium\b|\bmuseum\b|\blecture\b|\blibrary\b|\barts?\b|\bcultural\b|\btour\b/.test(text)) return '🎨';
  if (/\bbowling\b|\bhockey\b|\bghost pirates\b|\bgame\b|\bsports?\b/.test(text)) return '🏅';
  if (/\btruck\b|\bpop-up\b|\bpop up\b|\bgrub\b|\bpalmetto pops\b|\btime to eat\b/.test(text)) return '🚚';
  if (/\bkitchen\b|\bcafe\b|\bbakery\b|\bmeals?\b|\bdeli\b|\bbutcher\b/.test(text)) return '🍽️';
  if (/\bstring beans?\b|\bgreen beans?\b/.test(text)) return '🫛';
  if (/\bhoney\b/.test(text)) return '🍯';
  if (/\boyster\b/.test(text)) return '🦪';
  if (/\brice\b/.test(text)) return '🌾';
  if (/\bgrits?\b|\bcornmeal\b|\bpolenta\b/.test(text)) return '🌽';
  if (/\bflour\b|\bgrains?\b/.test(text)) return '🌾';
  if (/\bmushroom\b|\bfungi\b|\blion's mane\b/.test(text)) return '🍄';
  if (/\bmicrogreens?\b|\bbroccoli\b|\bradish\b|\bcilantro\b|\bscallion\b|\bbasil\b/.test(text)) return '🌱';
  if (/\bfarm box\b|\bbundle\b/.test(text)) return '📦';
  if (/\bmarket\b|\bfarmers\b|\bu-pick\b|\bproduce\b/.test(text)) return '🧺';
  if (/\bshrimp\b|\boyster\b|\bseafood\b|\bcrab\b/.test(text)) return '🦐';
  if (/\bbirding\b|\bwalk\b|\bpreserve\b|\bwetland\b|\bnature\b/.test(text)) return '🌿';
  if (/\bfood\b/.test(text)) return '🍽️';

  return '📌';
}

function buildSlug(issue) {
  return `port-royal-sounder-${issue.id}`;
}

function buildResendSubject(subject) {
  const trimmed = String(subject || '').trim();
  if (!trimmed) {
    return 'Port Royal Sounder (Updated)';
  }

  if (/\(updated\)$/i.test(trimmed)) {
    return trimmed;
  }

  return `${trimmed} (Updated)`;
}

function buildResendSlug(slug) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'z').toLowerCase();
  return `${slug}-updated-${stamp}`;
}

function normalizeEmailStatus(email) {
  return String(
    email?.status ||
    email?.state ||
    email?.send_state ||
    ''
  ).trim().toLowerCase();
}

function findMatchingEmail(payload, issue) {
  const emails = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.results)
      ? payload.results
      : Array.isArray(payload?.emails)
        ? payload.emails
        : [];

  const slug = buildSlug(issue);
  return emails.find((email) => {
    const emailSlug = String(email.slug || '').trim();
    const emailSubject = String(email.subject || '').trim();
    return emailSlug === slug || emailSubject === issue.subject;
  }) || null;
}

async function buttondownRequest(method, pathname, apiKey, body, query = null) {
  const url = new URL(`${API_BASE}${pathname}`);
  if (query) {
    Object.entries(query).forEach(([key, value]) => {
      if (value !== undefined && value !== null && value !== '') {
        url.searchParams.append(key, value);
      }
    });
  }

  const response = await fetch(url, {
    method,
    headers: {
      Authorization: `Token ${apiKey}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'X-Buttondown-Live-Dangerously': 'true',
      'User-Agent': 'PortRoyalSounderNewsletterSender/1.0 (+https://portroyalsounder.com)'
    },
    body: body ? JSON.stringify(body) : undefined
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Buttondown ${method} ${url.pathname} failed: ${response.status} ${text}`.trim());
  }

  const text = await response.text();
  return text ? JSON.parse(text) : {};
}

async function findExistingEmail(issue, apiKey) {
  const payload = await buttondownRequest('GET', '/emails', apiKey, null, {
    subject: issue.subject
  });

  return findMatchingEmail(payload, issue);
}

function updateIssueRecord(issues, issueId, patch) {
  return issues.map((issue) => (
    issue.id === issueId
      ? { ...issue, ...patch }
      : issue
  ));
}

async function main() {
  const loadedEnvPath = loadEnvFile();
  const apiKey = process.env.BUTTONDOWN_API_KEY;
  if (!apiKey) {
    throw new Error('Missing BUTTONDOWN_API_KEY. Set it in your shell, .env.local, or .env.');
  }

  const issues = readJson(ISSUES_PATH, []);
  const { start } = getWeekRange();
  const issue = issues.find((entry) => entry.id === start) || issues[0];

  if (!issue) {
    throw new Error('No newsletter issue found to send.');
  }

  if (!FORCE_RESEND && issue.buttondownStatus && ['about_to_send', 'sent', 'scheduled', 'in_flight'].includes(String(issue.buttondownStatus).toLowerCase())) {
    console.log(`Issue ${issue.id} already queued or sent (${issue.buttondownStatus}).`);
    return;
  }

  const slug = buildSlug(issue);
  const subject = FORCE_RESEND ? buildResendSubject(issue.subject) : issue.subject;
  const body = formatIssueMarkdown(issue);
  const payload = {
    subject,
    body,
    description: issue.preheader,
    slug: FORCE_RESEND ? buildResendSlug(slug) : slug,
    status: 'about_to_send'
  };

  let email = null;
  const existingEmail = FORCE_RESEND ? null : await findExistingEmail(issue, apiKey);

  if (existingEmail) {
    const existingStatus = normalizeEmailStatus(existingEmail);
    if (['about_to_send', 'sent', 'scheduled', 'in_flight'].includes(existingStatus)) {
      const nextIssues = updateIssueRecord(issues, issue.id, {
        buttondownEmailId: existingEmail.id,
        buttondownSlug: existingEmail.slug || slug,
        buttondownStatus: existingStatus,
        buttondownQueuedAt: issue.buttondownQueuedAt || new Date().toISOString()
      });
      writeJson(ISSUES_PATH, nextIssues);
      console.log(`Issue ${issue.id} already exists in Buttondown with status ${existingStatus}.`);
      return;
    }

    email = await buttondownRequest('PATCH', `/emails/${existingEmail.id}`, apiKey, payload);
  } else {
    email = await buttondownRequest('POST', '/emails', apiKey, payload);
  }

  const nextIssues = updateIssueRecord(issues, issue.id, {
    buttondownEmailId: email.id,
    buttondownSlug: email.slug || payload.slug,
    buttondownStatus: normalizeEmailStatus(email) || 'about_to_send',
    buttondownQueuedAt: new Date().toISOString(),
    buttondownEnvSource: loadedEnvPath ? path.basename(loadedEnvPath) : 'process.env',
    buttondownLastSubject: subject
  });
  writeJson(ISSUES_PATH, nextIssues);
  console.log(`Queued newsletter issue ${issue.id} in Buttondown.`);
}

main().catch((error) => {
  console.error(error.message || error);
  process.exitCode = 1;
});
