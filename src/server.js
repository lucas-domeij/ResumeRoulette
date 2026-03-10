'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const express = require('express');
const crypto = require('crypto');
const OpenAI = require('openai');
const { parse } = require('csv-parse/sync');
const { writeHtmlPdf } = require('./html-to-pdf');

const PORT = Number(process.env.PORT || 7749);
const HOST = process.env.HOST || '0.0.0.0';
const RESUME_DIR = path.resolve(process.env.RESUME_DIR || path.join(process.cwd(), 'data', 'resumes'));
const RAW_DIR = path.resolve(process.env.RAW_DIR || path.join(process.cwd(), 'data', 'raw'));
const MANIFEST_PATH = path.join(RESUME_DIR, 'manifest.json');
const GENERATED_DIR = path.resolve(process.env.GENERATED_DIR || path.join(process.cwd(), 'data', 'generated'));
const OPENAI_OUTPUT_DIR = path.join(GENERATED_DIR, 'openai');
const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL || '';
const OPENAI_MODEL = process.env.OPENAI_MODEL || 'gpt-4.1-mini';
const openai = process.env.OPENAI_API_KEY ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY }) : null;
const csvSourceCache = new Map();
const enrichmentCache = new Map();
const artifactWriteCache = new Map();

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function pickRandom(items) {
  const index = Math.floor(Math.random() * items.length);
  return items[index];
}

function publicGeneratedUrl(req, relativePath) {
  const base = PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`;
  return `${base}/generated/${encodeURI(relativePath)}`;
}

function sanitizeOriginName(filePath) {
  return path.basename(filePath, path.extname(filePath))
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'resume';
}

function loadResumeRecords() {
  if (!fs.existsSync(MANIFEST_PATH)) {
    return { generatedAt: null, records: [] };
  }

  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  return {
    generatedAt: manifest.generatedAt || null,
    records: manifest.records || []
  };
}

function normalizeFilter(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function hashNumber(value) {
  const digest = crypto.createHash('sha1').update(String(value)).digest();
  return digest.readUInt32BE(0);
}

function seededChoice(items, seed, offset = 0) {
  return items[(hashNumber(`${seed}:${offset}`) % items.length + items.length) % items.length];
}

function buildSyntheticIdentity(record) {
  const seed = `${record.path}:${record.profile?.id || record.category || 'resume'}`;
  const localeProfiles = [
    {
      key: 'us',
      firstNames: ['Avery', 'Jordan', 'Taylor', 'Morgan', 'Casey', 'Riley', 'Cameron', 'Parker', 'Quinn', 'Reese', 'Logan', 'Rowan'],
      lastNames: ['Hayes', 'Bennett', 'Monroe', 'Sutton', 'Brooks', 'Ellis', 'Perry', 'Collins', 'Reed', 'Bailey', 'Foster', 'Morgan'],
      cities: ['Austin, TX', 'Denver, CO', 'Seattle, WA', 'Atlanta, GA', 'Chicago, IL', 'Portland, OR', 'Phoenix, AZ', 'Nashville, TN'],
      domains: ['mailbridge.co', 'northmail.io', 'clearpost.co', 'horizonmail.io'],
      phone: (n) => `202-555-${String((n % 9000) + 1000)}`,
      linkedinTld: 'com'
    },
    {
      key: 'uk',
      firstNames: ['Amelia', 'Oliver', 'Freya', 'George', 'Isla', 'Theo', 'Maya', 'Arthur'],
      lastNames: ['Clarke', 'Wright', 'Bennett', 'Turner', 'Hughes', 'Fletcher', 'Sullivan', 'Barlow'],
      cities: ['London, UK', 'Manchester, UK', 'Bristol, UK', 'Leeds, UK', 'Edinburgh, UK'],
      domains: ['mailbridge.uk', 'northmail.uk', 'clearpost.uk'],
      phone: (n) => `+44 20 ${String((n % 9000) + 1000)} ${String(((n * 3) % 9000) + 1000)}`,
      linkedinTld: 'com'
    },
    {
      key: 'de',
      firstNames: ['Lena', 'Jonas', 'Mila', 'Felix', 'Leonie', 'Noah', 'Emma', 'Ben'],
      lastNames: ['Schneider', 'Weber', 'Fischer', 'Wagner', 'Becker', 'Keller', 'Hoffmann', 'Koch'],
      cities: ['Berlin, Germany', 'Hamburg, Germany', 'Munich, Germany', 'Cologne, Germany', 'Frankfurt, Germany'],
      domains: ['postwerk.de', 'klarpost.de', 'mailraum.de'],
      phone: (n) => `+49 30 ${String((n % 9000000) + 1000000)}`,
      linkedinTld: 'com'
    },
    {
      key: 'fr',
      firstNames: ['Camille', 'Louis', 'Chloe', 'Lucas', 'Jules', 'Lea', 'Manon', 'Hugo'],
      lastNames: ['Martin', 'Bernard', 'Dubois', 'Thomas', 'Robert', 'Petit', 'Moreau', 'Laurent'],
      cities: ['Paris, France', 'Lyon, France', 'Lille, France', 'Bordeaux, France', 'Nantes, France'],
      domains: ['courrierpro.fr', 'boitemail.fr', 'lignepost.fr'],
      phone: (n) => `+33 1 ${String((n % 90000000) + 10000000).replace(/(\d{2})(?=\d)/g, '$1 ')}`,
      linkedinTld: 'com'
    },
    {
      key: 'nl',
      firstNames: ['Sanne', 'Daan', 'Noor', 'Milan', 'Eva', 'Sem', 'Tess', 'Bram'],
      lastNames: ['de Vries', 'van Dijk', 'Bakker', 'Visser', 'Smit', 'Meijer', 'de Boer', 'Mulder'],
      cities: ['Amsterdam, Netherlands', 'Rotterdam, Netherlands', 'Utrecht, Netherlands', 'Eindhoven, Netherlands'],
      domains: ['mailhaven.nl', 'postlijn.nl', 'heldermail.nl'],
      phone: (n) => `+31 20 ${String((n % 9000000) + 1000000)}`,
      linkedinTld: 'com'
    },
    {
      key: 'se',
      firstNames: ['Elsa', 'Liam', 'Alice', 'Oscar', 'Maja', 'William', 'Ella', 'Viktor'],
      lastNames: ['Andersson', 'Johansson', 'Karlsson', 'Nilsson', 'Eriksson', 'Larsson', 'Olsson', 'Persson'],
      cities: ['Stockholm, Sweden', 'Gothenburg, Sweden', 'Malmo, Sweden', 'Uppsala, Sweden'],
      domains: ['nordpost.se', 'klartmail.se', 'ljuspost.se'],
      phone: (n) => `+46 8 ${String((n % 9000000) + 1000000)}`,
      linkedinTld: 'com'
    }
  ];
  const locale = seededChoice(localeProfiles, seed, 0);
  const first = seededChoice(locale.firstNames, seed, 1);
  const last = seededChoice(locale.lastNames, seed, 2);
  const slug = `${first}.${last}`.toLowerCase();
  const numberSeed = hashNumber(`${seed}:phone`);

  return {
    name: `${first} ${last}`,
    email: `${slug.replace(/\s+/g, '.')}@${seededChoice(locale.domains, seed, 8)}`,
    phone: locale.phone(numberSeed),
    location: seededChoice(locale.cities, seed, 3),
    links: [`https://www.linkedin.${locale.linkedinTld}/in/${slug.replace(/\s+/g, '-')}`],
    locale: locale.key
  };
}

function categoryProfile(record) {
  const category = normalizeFilter(record.category || record.profile?.category || '');
  const profiles = [
    {
      match: ['sales', 'business-development', 'public-relations', 'marketing'],
      titles: ['Account Executive', 'Sales Manager', 'Business Development Lead', 'Partnerships Manager'],
      companies: ['Northstar Growth Partners', 'Summit Ridge Commerce', 'Bluefield Revenue Group', 'Harbor Peak Solutions']
    },
    {
      match: ['accountant', 'finance', 'banking'],
      titles: ['Senior Accountant', 'Financial Analyst', 'Finance Manager', 'Controller'],
      companies: ['Granite Point Finance', 'Ledger Harbor Advisory', 'Crestline Capital Group', 'Northfield Financial Services']
    },
    {
      match: ['engineering', 'information-technology', 'consultant'],
      titles: ['Software Engineer', 'Solutions Consultant', 'Systems Engineer', 'Technical Project Lead'],
      companies: ['Atlas River Systems', 'Northstar Platform Labs', 'Harbor Peak Technologies', 'Bluefield Digital']
    },
    {
      match: ['healthcare', 'fitness'],
      titles: ['Care Coordinator', 'Clinical Operations Specialist', 'Wellness Program Manager', 'Health Services Associate'],
      companies: ['Cedar Stone Health', 'Lakeside Wellness Group', 'Summit Care Partners', 'Harbor Peak Health']
    },
    {
      match: ['chef'],
      titles: ['Executive Chef', 'Sous Chef', 'Kitchen Operations Manager', 'Culinary Lead'],
      companies: ['Copper Table Hospitality', 'Juniper House Kitchen', 'Northfork Dining Group', 'Market Street Bistro']
    },
    {
      match: ['hr', 'advocate', 'teacher'],
      titles: ['People Operations Specialist', 'Program Coordinator', 'Employee Relations Manager', 'Education Program Lead'],
      companies: ['Westbridge Community Services', 'Brightpath Learning Network', 'Northfield Talent Group', 'Hawthorne Support Services']
    },
    {
      match: ['construction', 'aviation'],
      titles: ['Operations Supervisor', 'Project Coordinator', 'Field Services Manager', 'Site Operations Lead'],
      companies: ['Summit Ridge Infrastructure', 'Atlas Flight Services', 'Cedar Stone Projects', 'Granite Point Operations']
    },
    {
      match: ['designer', 'arts', 'apparel'],
      titles: ['Creative Designer', 'Art Director', 'Brand Designer', 'Visual Communications Lead'],
      companies: ['Brightforge Studio', 'Northstar Creative House', 'Bluefield Brand Lab', 'Juniper Apparel Group']
    }
  ];

  const found = profiles.find((profile) => profile.match.some((term) => category.includes(term)));
  return found || {
    titles: ['Operations Specialist', 'Program Manager', 'Team Lead', 'Professional Consultant'],
    companies: ['Northstar Group', 'Summit Ridge Partners', 'Harbor Peak Collective', 'Bluefield Services']
  };
}

function buildSyntheticResumeContext(record) {
  const seed = `${record.path}:${record.profile?.id || record.category || 'resume'}`;
  const identity = buildSyntheticIdentity(record);
  const roleProfile = categoryProfile(record);
  const company = seededChoice(roleProfile.companies, seed, 4);
  const title = seededChoice(roleProfile.titles, seed, 7);
  const localeSchools = {
    us: ['Lakeview University', 'Westbridge College', 'Hawthorne State University'],
    uk: ['Northbridge College', 'Westminster Business School', 'Kingsford Institute'],
    de: ['Berlin School of Applied Sciences', 'Rhein Institute of Technology', 'Munich Business Academy'],
    fr: ['Institut Montclair', 'Ecole de Lyon', 'Universite de Bordeaux Nord'],
    nl: ['Amsterdam Business Institute', 'Rotterdam Applied University', 'Utrecht College of Technology'],
    se: ['Nordholm University', 'Stockholm Institute of Management', 'Malmo Technical College']
  };
  const localeStreets = {
    us: ['14 Market Street', '88 Oak Avenue', '215 River Road', '430 Summit Drive'],
    uk: ['12 King Street', '45 Abbey Road', '7 Station Lane', '108 Victoria Street'],
    de: ['12 Lindenstrasse', '45 Bahnhofstrasse', '8 Gartenweg', '23 Rosenweg'],
    fr: ['18 Rue Victor Hugo', '42 Avenue des Fleurs', '9 Rue de la Gare', '27 Boulevard Saint-Michel'],
    nl: ['16 Marktstraat', '28 Kerklaan', '5 Stationsweg', '33 Parklaan'],
    se: ['14 Storgatan', '22 Parkvagen', '6 Kyrkogatan', '39 Strandvagen']
  };
  const schools = localeSchools[identity.locale] || localeSchools.us;
  const streets = localeStreets[identity.locale] || localeStreets.us;

  return {
    company,
    title,
    school: seededChoice(schools, seed, 5),
    location: identity.location,
    city: identity.location.split(',')[0],
    state: identity.location.split(',')[1]?.trim() || 'TX',
    address: `${seededChoice(streets, seed, 6)}, ${identity.location}`,
    identity
  };
}

function buildDesignDirection(record) {
  const seed = `${record.path}:${record.profile?.id || record.category || 'resume'}`;
  const directions = [
    {
      name: 'editorial broadsheet',
      tone: 'confident, print-magazine, high-contrast',
      layout: 'asymmetrical masthead with strong section dividers and balanced spacing',
      typography: 'serif display headline with restrained body text',
      color: 'cream paper with ink black and one warm accent',
      extras: 'use side notes, labels, and subtle rules instead of generic cards'
    },
    {
      name: 'Swiss poster',
      tone: 'precise, modernist, structured',
      layout: 'strict grid with bold alignment and purposeful use of space',
      typography: 'neo-grotesque headline with compact supporting text',
      color: 'white background with one saturated accent and dark neutral text',
      extras: 'favor strong hierarchy, prominent name treatment, and content that fills the page'
    },
    {
      name: 'startup profile',
      tone: 'clean, contemporary, product-minded',
      layout: 'hero header plus modular blocks with lightweight separators',
      typography: 'modern sans display with compact labels and punchy summary',
      color: 'soft tint background with one vivid accent color',
      extras: 'make it feel like a polished portfolio one-pager, not a corporate template'
    },
    {
      name: 'European portfolio',
      tone: 'refined, cultured, understated',
      layout: 'balanced columns with a prominent left rail for identity and metadata',
      typography: 'mix serif and sans thoughtfully',
      color: 'off-white with muted accent tones like forest, rust, or slate',
      extras: 'make it feel closer to a design-forward EU CV than a default US resume'
    },
    {
      name: 'technical dossier',
      tone: 'sharp, analytical, credible',
      layout: 'structured sections with dense but readable rhythm',
      typography: 'monospace or technical sans accents used sparingly',
      color: 'cool neutrals with a single teal or cobalt accent',
      extras: 'use information design cues without looking like a terminal gimmick'
    },
    {
      name: 'creative studio sheet',
      tone: 'expressive, stylish, memorable',
      layout: 'unexpected composition with layered headings and strong pacing',
      typography: 'bold headline treatment and elegant supporting text',
      color: 'warm paper tone with one rich chromatic accent',
      extras: 'avoid generic boxed cards; use shape, spacing, and typographic contrast instead'
    }
  ];

  return seededChoice(directions, seed, 9);
}

function isPlaceholderName(name, record) {
  if (!name) {
    return true;
  }

  const normalized = String(name).trim();

  if (!normalized) {
    return true;
  }

  if (/candidate\b/i.test(normalized)) {
    return true;
  }

  const category = normalizeFilter(record.category || record.profile?.category || '');
  const normalizedName = normalizeFilter(normalized.replace(/\d+/g, '').replace(/\s+/g, ' '));

  if (category && normalizedName === category) {
    return true;
  }

  return false;
}

function replacePlaceholderTokens(text, context) {
  if (!text) {
    return text;
  }

  return String(text)
    .replace(/\bCompany Name\b/gi, context.company)
    .replace(/\bEmployer Name\b/gi, context.company)
    .replace(/\bUniversity Name\b/gi, context.school)
    .replace(/\bSchool Name\b/gi, context.school)
    .replace(/\bJob Title\b/gi, context.title)
    .replace(/\bJob Position\b/gi, context.title)
    .replace(/\bCity\s*,\s*State\b/gi, context.location)
    .replace(/\bPhone Number\b/gi, context.identity.phone)
    .replace(/\bEmail Address\b/gi, context.identity.email);
}

function sanitizeList(values, context, limit) {
  return (Array.isArray(values) ? values : [])
    .map((value) => replacePlaceholderTokens(value, context))
    .map((value) => String(value).trim())
    .filter(Boolean)
    .slice(0, limit);
}

function normalizeProfile(profile, record) {
  const context = buildSyntheticResumeContext(record);
  const syntheticIdentity = context.identity;
  const links = sanitizeList(Array.isArray(profile.links) ? profile.links : (record.profile?.links || []), context, 4);
  const sourceName = profile.name || record.profile?.name || null;
  const name = isPlaceholderName(sourceName, record) ? syntheticIdentity.name : sourceName;
  const email = replacePlaceholderTokens(profile.email || record.profile?.email || syntheticIdentity.email, context);
  const phone = replacePlaceholderTokens(profile.phone || record.profile?.phone || syntheticIdentity.phone, context);
  const location = replacePlaceholderTokens(profile.location || record.profile?.location || syntheticIdentity.location, context);
  const normalizedLinks = links.length > 0 ? links : syntheticIdentity.links;

  return {
    id: profile.id || record.profile?.id || null,
    name: replacePlaceholderTokens(name, context),
    headline: replacePlaceholderTokens(profile.headline || record.profile?.headline || context.title || record.category || 'Professional Resume', context),
    location,
    summary: replacePlaceholderTokens(profile.summary || record.profile?.summary || '', context),
    email,
    phone,
    links: normalizedLinks,
    skills: sanitizeList(Array.isArray(profile.skills) ? profile.skills : (record.profile?.skills || []), context, 10),
    highlights: sanitizeList(Array.isArray(profile.highlights) ? profile.highlights : (record.profile?.highlights || []), context, 4),
    education: sanitizeList(Array.isArray(profile.education) ? profile.education : (record.profile?.education || []), context, 3),
    category: replacePlaceholderTokens(profile.category || record.category || record.profile?.category || null, context)
  };
}

function getCsvSourceMap() {
  if (csvSourceCache.size > 0) {
    return csvSourceCache;
  }

  const queue = [RAW_DIR];

  while (queue.length > 0) {
    const current = queue.pop();

    if (!fs.existsSync(current)) {
      continue;
    }

    const entries = fs.readdirSync(current, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);

      if (entry.isDirectory()) {
        queue.push(fullPath);
        continue;
      }

      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.csv')) {
        continue;
      }

      const origin = sanitizeOriginName(fullPath);
      const rows = parse(fs.readFileSync(fullPath, 'utf8'), {
        columns: true,
        skip_empty_lines: true,
        relax_column_count: true
      });
      const byId = new Map();

      rows.forEach((row, index) => {
        const key = row.ID ? String(row.ID) : String(index + 1);
        byId.set(key, row);
      });

      csvSourceCache.set(origin, byId);
    }
  }

  return csvSourceCache;
}

function getRawCsvRow(record) {
  if (record.sourceType !== 'csv') {
    return null;
  }

  const sourceMap = getCsvSourceMap().get(record.origin);
  const id = record.profile?.id ? String(record.profile.id) : null;

  if (!sourceMap || !id) {
    return null;
  }

  return sourceMap.get(id) || null;
}

function getRawResumeContent(record) {
  const row = getRawCsvRow(record);
  if (!row) {
    return null;
  }

  const html = row.Resume_html || row.resume_html || row.Html || row.html || null;
  const text = row.Resume_str || row.resume || row.Resume || row.resume_text || row.text || null;

  if (!html && !text) {
    return null;
  }

  return { html, text };
}

function filterRecords(records, query) {
  const category = normalizeFilter(query.category);

  return records.filter((record) => {
    if (category && normalizeFilter(record.category) !== category) {
      return false;
    }

    return true;
  });
}

function pickResumeOrRespond(req, res, options = {}) {
  const sourceRecords = Array.isArray(options.records) ? options.records : resumes;

  if (sourceRecords.length === 0) {
    res.status(503).type(options.json ? 'application/json' : 'text/plain');

    if (options.json) {
      res.json({ error: 'No resume records found. Run "npm run import" first.' });
    } else {
      res.send('No resume records found. Run "npm run import" first.');
    }

    return null;
  }

  const matches = filterRecords(sourceRecords, { ...req.query, ...options.filters });

  if (matches.length === 0) {
    if (options.json) {
      res.status(404).json({ error: 'No resumes matched the requested filters.' });
    } else {
      res.status(404).type('text/plain').send('No resumes matched the requested filters.');
    }

    return null;
  }

  return pickRandom(matches);
}

async function enrichRecordWithOpenAI(record) {
  if (!openai) {
    const error = new Error('OPENAI_API_KEY is not configured.');
    error.statusCode = 503;
    throw error;
  }

  if (record.sourceType !== 'csv') {
    const error = new Error('OpenAI enrichment currently supports CSV-derived resumes only.');
    error.statusCode = 400;
    throw error;
  }

  const rawContent = getRawResumeContent(record);

  if (!rawContent) {
    const error = new Error('Source resume content was not found for this record.');
    error.statusCode = 404;
    throw error;
  }

  const cacheKey = JSON.stringify({
    id: record.profile?.id || record.path,
    model: OPENAI_MODEL
  });

  if (enrichmentCache.has(cacheKey)) {
    return enrichmentCache.get(cacheKey);
  }

  const context = buildSyntheticResumeContext(record);
  const designDirection = buildDesignDirection(record);
  const hasHtml = Boolean(rawContent.html);
  const sourceContent = rawContent.html
    ? replacePlaceholderTokens(rawContent.html, context)
    : replacePlaceholderTokens(rawContent.text, context);

  const t0 = Date.now();
  const response = await openai.responses.create({
    model: OPENAI_MODEL,
    store: false,
    temperature: 0,
    text: {
      format: {
        type: 'json_schema',
        name: 'resume',
        strict: true,
        schema: {
          type: 'object',
          properties: {
            profile: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                headline: { type: 'string' },
                location: { type: ['string', 'null'] },
                email: { type: ['string', 'null'] },
                phone: { type: ['string', 'null'] },
                links: { type: 'array', items: { type: 'string' } },
                summary: { type: 'string' },
                skills: { type: 'array', items: { type: 'string' } },
                highlights: { type: 'array', items: { type: 'string' } },
                education: { type: 'array', items: { type: 'string' } },
                category: { type: ['string', 'null'] }
              },
              required: ['name', 'headline', 'location', 'email', 'phone', 'links', 'summary', 'skills', 'highlights', 'education', 'category'],
              additionalProperties: false
            },
            html: { type: 'string' }
          },
          required: ['profile', 'html'],
          additionalProperties: false
        }
      }
    },
    input: [
      {
        role: 'system',
        content: [
          {
            type: 'input_text',
            text: [
              'You create polished printable resume HTML from source resume content.',
              hasHtml
                ? 'The source is HTML from an existing resume. Preserve the structure, sections, and detail from the original HTML. Extract all content including job titles, dates, descriptions, and bullet points.'
                : 'The source is plain text from a resume.',
              'Use the source content as the base. Do not discard sections or details from the original.',
              'If the source contains placeholders like Company Name, Employer Name, Address, City, State, School Name, or University Name, replace them with believable synthetic values consistently.',
              'When you need a fallback employer or role title, use the provided synthetic context so the result stays relevant to the resume category.',
              'Do not leak raw placeholder tokens into the final profile or HTML.',
              'Shift all dates forward so the most recent role ends in 2025 or says "Present". Keep the relative gaps between roles the same, just move the whole timeline forward to feel current.',
              'You may clean wording, condense repetition, and improve formatting.',
              'The HTML must be standalone with inline CSS only, no scripts, no external assets, and optimized for A4 print.',
              'The content must comfortably fill one A4 page. Avoid large empty gaps or half-empty pages. If the source content is short, expand bullet points, add detail to the summary, or use a layout that distributes content across the full page.',
              'Use compact but readable spacing. Padding and margins should be tight enough that the page feels full, not sparse.',
              'Do not default to a bland generic resume template.',
              'The layout should feel intentionally designed and visually distinct.',
              'Use the provided design direction as a real art direction, not a mild suggestion.'
            ].join(' ')
          }
        ]
      },
      {
        role: 'user',
        content: [
          {
            type: 'input_text',
            text: JSON.stringify({
              task: 'Produce a polished resume profile and a full standalone HTML resume from the source content.',
              source_format: hasHtml ? 'html' : 'text',
              existing_profile: record.profile || null,
              design_direction: designDirection,
              synthetic_context: {
                company: context.company,
                title: context.title,
                school: context.school,
                location: context.location,
                address: context.address,
                identity: context.identity
              },
              raw_resume_content: sourceContent
            })
          }
        ]
      }
    ]
  });

  const parsed = JSON.parse(response.output_text);
  const profile = normalizeProfile(parsed.profile || {}, record);
  const html = replacePlaceholderTokens(String(parsed.html || '').trim(), context);

  if (!html.toLowerCase().includes('<html')) {
    const error = new Error('OpenAI response did not include valid HTML.');
    error.statusCode = 502;
    throw error;
  }

  console.log(`OpenAI enrichment completed in ${Date.now() - t0}ms (record: ${record.path})`);
  const rawText = rawContent.text || rawContent.html || '';
  const result = { profile, html, rawText, cacheKey, designDirection };
  enrichmentCache.set(cacheKey, result);
  return result;
}

function generatedArtifactBase(record, model) {
  const digest = crypto
    .createHash('sha1')
    .update(JSON.stringify({
      path: record.path,
      id: record.profile?.id || null,
      model
    }))
    .digest('hex')
    .slice(0, 12);

  const slug = `${(record.profile?.id || 'resume').toString()}-${digest}`;
  return {
    slug,
    dir: OPENAI_OUTPUT_DIR,
    jsonPath: path.join(OPENAI_OUTPUT_DIR, `${slug}.json`),
    htmlPath: path.join(OPENAI_OUTPUT_DIR, `${slug}.html`),
    pdfPath: path.join(OPENAI_OUTPUT_DIR, `${slug}.pdf`)
  };
}

async function ensureSavedOpenAIArtifacts(record, enriched) {
  const artifact = generatedArtifactBase(record, OPENAI_MODEL);
  const pending = artifactWriteCache.get(artifact.slug);

  if (pending) {
    await pending;
    return artifact;
  }

  const writePromise = (async () => {
    await fsp.mkdir(artifact.dir, { recursive: true });

    const [htmlExists, pdfExists, jsonExists] = await Promise.all([
      fsp.access(artifact.htmlPath).then(() => true, () => false),
      fsp.access(artifact.pdfPath).then(() => true, () => false),
      fsp.access(artifact.jsonPath).then(() => true, () => false)
    ]);

    if (!htmlExists) {
      await fsp.writeFile(artifact.htmlPath, enriched.html);
    }

    if (!pdfExists) {
      const t0 = Date.now();
      await writeHtmlPdf(artifact.pdfPath, enriched.html);
      console.log(`PDF rendered in ${Date.now() - t0}ms (${artifact.slug})`);
    }

    if (!jsonExists) {
      await fsp.writeFile(artifact.jsonPath, JSON.stringify({
        generatedAt: new Date().toISOString(),
        model: OPENAI_MODEL,
        sourceRecord: {
          path: record.path,
          category: record.category
        },
        designDirection: enriched.designDirection,
        profile: enriched.profile
      }, null, 2));
    }
  })();

  artifactWriteCache.set(artifact.slug, writePromise);

  try {
    await writePromise;
  } finally {
    artifactWriteCache.delete(artifact.slug);
  }

  return artifact;
}

function generatedFileOrRespond(res, slug, ext, type) {
  const filePath = path.join(OPENAI_OUTPUT_DIR, `${slug}.${ext}`);

  if (!fs.existsSync(filePath)) {
    res.status(404).type('text/plain').send('Generated resume not found.');
    return null;
  }

  if (type) {
    res.setHeader('Content-Type', type);
  }

  if (ext === 'html') {
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:");
  }

  res.setHeader('Cache-Control', 'public, max-age=86400');
  return filePath;
}

function localResumeFileOrRespond(res, record, ext, type) {
  const filePath = path.join(RESUME_DIR, `${record.path}.${ext}`);

  if (!fs.existsSync(filePath)) {
    res.status(404).type('text/plain').send('Local resume file not found.');
    return null;
  }

  if (type) {
    res.setHeader('Content-Type', type);
  }

  if (ext === 'html') {
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:");
  }

  res.setHeader('Cache-Control', 'public, max-age=86400');
  return filePath;
}

async function listGeneratedArtifacts() {
  const dirExists = await fsp.access(OPENAI_OUTPUT_DIR).then(() => true, () => false);
  if (!dirExists) {
    return [];
  }

  const names = await fsp.readdir(OPENAI_OUTPUT_DIR);
  const jsonNames = names.filter((name) => name.toLowerCase().endsWith('.json'));

  const artifacts = await Promise.all(jsonNames.map(async (name) => {
    const fullPath = path.join(OPENAI_OUTPUT_DIR, name);
    const slug = name.replace(/\.json$/i, '');

    try {
      const payload = JSON.parse(await fsp.readFile(fullPath, 'utf8'));
      return {
        slug,
        generatedAt: payload.generatedAt || null,
        model: payload.model || null,
        profile: payload.profile || {},
        sourceRecord: payload.sourceRecord || {}
      };
    } catch (_error) {
      return {
        slug,
        generatedAt: null,
        model: null,
        profile: {},
        sourceRecord: {}
      };
    }
  }));

  return artifacts.sort((a, b) => String(b.generatedAt || '').localeCompare(String(a.generatedAt || '')));
}

const app = express();
const resumeIndex = loadResumeRecords();
const resumes = resumeIndex.records;
const locallyRenderableResumes = resumes.filter((record) =>
  fs.existsSync(path.join(RESUME_DIR, `${record.path}.html`))
);

app.disable('x-powered-by');
app.set('trust proxy', true);

app.use('/generated', express.static(GENERATED_DIR, {
  immutable: false,
  maxAge: '1d',
  setHeaders(res) {
    res.setHeader('Cache-Control', 'public, max-age=86400');
  }
}));

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    resumes: resumes.length,
    generatedAt: resumeIndex.generatedAt
  });
});

app.get('/api/openai/random-resume', async (req, res) => {
  const record = pickResumeOrRespond(req, res, { json: true });

  if (!record) {
    return;
  }

  try {
    const enriched = await enrichRecordWithOpenAI(record);
    const saved = await ensureSavedOpenAIArtifacts(record, enriched);
    res.json({
      category: record.category,
      profile: enriched.profile,
      rawTextPreview: enriched.rawText.slice(0, 400),
      generated: {
        key: saved.slug,
        jsonUrl: publicGeneratedUrl(req, `openai/${saved.slug}.json`),
        htmlUrl: publicGeneratedUrl(req, `openai/${saved.slug}.html`),
        pdfUrl: publicGeneratedUrl(req, `openai/${saved.slug}.pdf`)
      },
      source: {
        recordPath: record.path
      }
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ error: error.message });
  }
});

app.get('/resume/csv/openai.html', async (req, res) => {
  const record = pickResumeOrRespond(req, res, {});

  if (!record) {
    return;
  }

  try {
    const enriched = await enrichRecordWithOpenAI(record);
    const saved = await ensureSavedOpenAIArtifacts(record, enriched);
    res.redirect(302, `/generated/openai/${saved.slug}.html`);
  } catch (error) {
    res.status(error.statusCode || 500).type('text/plain').send(error.message);
  }
});

app.get('/resume/csv/openai.pdf', async (req, res) => {
  const record = pickResumeOrRespond(req, res, {});

  if (!record) {
    return;
  }

  try {
    const enriched = await enrichRecordWithOpenAI(record);
    const saved = await ensureSavedOpenAIArtifacts(record, enriched);
    res.redirect(302, `/generated/openai/${saved.slug}.pdf`);
  } catch (error) {
    res.status(error.statusCode || 500).type('text/plain').send(error.message);
  }
});

app.get('/resume/random.html', (req, res) => {
  const record = pickResumeOrRespond(req, res, { records: locallyRenderableResumes });

  if (!record) {
    return;
  }

  const filePath = localResumeFileOrRespond(res, record, 'html', 'text/html; charset=utf-8');
  if (!filePath) {
    return;
  }

  res.sendFile(filePath);
});

app.get('/resume/random.pdf', (req, res) => {
  const record = pickResumeOrRespond(req, res, { records: locallyRenderableResumes });

  if (!record) {
    return;
  }

  const filePath = localResumeFileOrRespond(res, record, 'pdf', 'application/pdf');
  if (!filePath) {
    return;
  }

  res.sendFile(filePath);
});

app.get('/api/openai/generated/:key', (req, res) => {
  const filePath = generatedFileOrRespond(res, req.params.key, 'json', 'application/json; charset=utf-8');
  if (!filePath) {
    return;
  }
  res.sendFile(filePath);
});

app.get('/resume/openai/:key.html', (req, res) => {
  const filePath = generatedFileOrRespond(res, req.params.key, 'html', 'text/html; charset=utf-8');
  if (!filePath) {
    return;
  }
  res.sendFile(filePath);
});

app.get('/resume/openai/:key.pdf', (req, res) => {
  const filePath = generatedFileOrRespond(res, req.params.key, 'pdf', 'application/pdf');
  if (!filePath) {
    return;
  }
  res.sendFile(filePath);
});

app.get('/', async (_req, res) => {
  const generatedArtifacts = await listGeneratedArtifacts();

  const availableCategories = [...new Set(resumes.map((r) => r.category).filter(Boolean))].sort();

  const chipList = (items) => items.length > 0
    ? items.map((item) => `<span class="chip">${escapeHtml(item)}</span>`).join('')
    : '<span class="chip chip-empty">none loaded</span>';

  const generatedMarkup = generatedArtifacts.length === 0
    ? '<p class="empty">No OpenAI-generated resumes saved yet.</p>'
    : `<ul class="generated-list">${generatedArtifacts.map((artifact) => `
        <li>
          <div class="generated-card">
            <div>
              <h2>${escapeHtml(artifact.profile.name || artifact.sourceRecord.category || artifact.slug)}</h2>
              <p>${escapeHtml(artifact.profile.headline || artifact.sourceRecord.category || 'OpenAI resume')}</p>
              <small>${escapeHtml(artifact.generatedAt || 'unknown timestamp')}${artifact.model ? ` · ${escapeHtml(artifact.model)}` : ''}</small>
            </div>
            <div class="generated-links">
              <a href="/resume/openai/${artifact.slug}.html" aria-label="${escapeHtml(artifact.profile.name || artifact.slug)} HTML">HTML</a>
              <a href="/resume/openai/${artifact.slug}.pdf" aria-label="${escapeHtml(artifact.profile.name || artifact.slug)} PDF">PDF</a>
              <a href="/api/openai/generated/${artifact.slug}" aria-label="${escapeHtml(artifact.profile.name || artifact.slug)} JSON">JSON</a>
            </div>
          </div>
        </li>
      `).join('')}</ul>`;

  res.type('html').send(`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Resume Roulette</title>
    <style>
      :root {
        color-scheme: light;
        --bg: #f4efe5;
        --panel: #fffaf0;
        --text: #1c1a18;
        --muted: #6b655d;
        --accent: #0f766e;
        --accent-dark: #115e59;
        --border: #d8cfc0;
      }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        font-family: Georgia, serif;
        background:
          radial-gradient(circle at top left, rgba(15,118,110,0.14), transparent 30%),
          radial-gradient(circle at right, rgba(180,83,9,0.12), transparent 28%),
          var(--bg);
        color: var(--text);
        min-height: 100vh;
        display: grid;
        place-items: center;
        padding: 24px;
      }
      main {
        width: min(720px, 100%);
        background: rgba(255,250,240,0.88);
        backdrop-filter: blur(8px);
        border: 1px solid var(--border);
        border-radius: 24px;
        padding: 40px;
        box-shadow: 0 20px 50px rgba(28, 26, 24, 0.08);
      }
      h1 {
        font-size: clamp(2.6rem, 8vw, 4.5rem);
        line-height: 0.95;
        margin: 0 0 16px;
      }
      p {
        font-size: 1.05rem;
        line-height: 1.6;
        color: var(--muted);
        margin: 0 0 22px;
      }
      h2 {
        margin: 0 0 8px;
        font-size: 1.1rem;
      }
      h3 {
        font-size: 0.85rem;
        text-transform: uppercase;
        letter-spacing: 0.1em;
        color: var(--accent);
        margin: 28px 0 10px;
      }
      small {
        color: var(--muted);
      }
      a {
        display: inline-block;
        padding: 14px 20px;
        border-radius: 999px;
        text-decoration: none;
        color: white;
        background: linear-gradient(135deg, var(--accent), var(--accent-dark));
        font-weight: 700;
      }
      .hero-actions {
        display: flex;
        gap: 12px;
        flex-wrap: wrap;
      }
      .hero-actions a:last-child {
        color: var(--accent-dark);
        background: transparent;
        border: 1px solid var(--border);
      }
      code {
        background: rgba(28, 26, 24, 0.06);
        padding: 2px 6px;
        border-radius: 6px;
      }
      .ref-section {
        margin-top: 32px;
        padding-top: 28px;
        border-top: 1px solid var(--border);
      }
      .ref-section h2 {
        font-size: 1.3rem;
        margin: 0 0 4px;
      }
      .ref-section > p {
        margin-bottom: 16px;
      }
      .chip-row {
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
        margin-bottom: 6px;
      }
      .chip {
        display: inline-block;
        background: rgba(15,118,110,0.1);
        color: var(--accent-dark);
        padding: 5px 12px;
        border-radius: 999px;
        font-size: 0.85rem;
        font-family: monospace;
      }
      .chip-empty {
        background: rgba(28,26,24,0.05);
        color: var(--muted);
        font-style: italic;
        font-family: Georgia, serif;
      }
      .filter-table {
        width: 100%;
        border-collapse: collapse;
        margin-top: 8px;
        font-size: 0.95rem;
      }
      .filter-table th {
        text-align: left;
        padding: 8px 12px;
        border-bottom: 2px solid var(--border);
        font-size: 0.82rem;
        text-transform: uppercase;
        letter-spacing: 0.08em;
        color: var(--muted);
      }
      .filter-table td {
        padding: 8px 12px;
        border-bottom: 1px solid var(--border);
        vertical-align: top;
      }
      .filter-table code {
        white-space: nowrap;
      }
      .generated-list {
        list-style: none;
        padding: 0;
        margin: 28px 0 0;
        display: grid;
        gap: 14px;
      }
      .generated-card {
        display: flex;
        gap: 16px;
        justify-content: space-between;
        align-items: center;
        border: 1px solid var(--border);
        border-radius: 18px;
        padding: 18px;
        background: rgba(255,255,255,0.6);
      }
      .generated-card p {
        margin: 0 0 6px;
      }
      .generated-links {
        display: flex;
        gap: 10px;
        flex-wrap: wrap;
        justify-content: flex-end;
      }
      .generated-links a {
        padding: 10px 14px;
        font-size: 0.92rem;
      }
      .empty {
        margin-top: 24px;
        padding: 18px;
        border: 1px dashed var(--border);
        border-radius: 18px;
      }
      @media (max-width: 760px) {
        .generated-card {
          flex-direction: column;
          align-items: flex-start;
        }
        .generated-links {
          justify-content: flex-start;
        }
      }
    </style>
  </head>
  <body>
    <main>
      <h1>Resume Roulette</h1>
      <p>Loads a random local resume immediately, or generates a slower OpenAI-designed version when you want a polished one-pager.</p>
      <p>Indexed resumes at startup: <strong>${resumes.length}</strong></p>
      <div class="hero-actions">
        <a href="/resume/random.html" id="generate-btn" onclick="this.textContent='Loading\u2026';this.style.opacity='0.6';this.style.pointerEvents='none'">Generate a Resume</a>
        <a href="/resume/csv/openai.html" onclick="this.textContent='Generating\u2026';this.style.opacity='0.6';this.style.pointerEvents='none'">Generate With OpenAI</a>
      </div>

      <div class="ref-section">
        <h2>Filters</h2>
        <p>Add query parameters to any generation endpoint to narrow the random pick.</p>
        <table class="filter-table">
          <thead><tr><th>Parameter</th><th>Description</th><th>Example</th></tr></thead>
          <tbody>
            <tr>
              <td><code>category</code></td>
              <td>Job category of the source resume</td>
              <td><code>?category=engineering</code></td>
            </tr>
          </tbody>
        </table>

        <h3>Available Categories</h3>
        <div class="chip-row">${chipList(availableCategories)}</div>
      </div>

      <div class="ref-section">
        <h2>Endpoints</h2>
        <table class="filter-table">
          <thead><tr><th>Route</th><th>Description</th></tr></thead>
          <tbody>
            <tr><td><code>GET /resume/random.html</code></td><td>Serve a random local HTML resume immediately</td></tr>
            <tr><td><code>GET /resume/random.pdf</code></td><td>Serve a random local PDF resume immediately</td></tr>
            <tr><td><code>GET /resume/csv/openai.html</code></td><td>Generate a random OpenAI-designed resume and redirect to the HTML</td></tr>
            <tr><td><code>GET /resume/csv/openai.pdf</code></td><td>Generate a random OpenAI-designed resume and redirect to the PDF</td></tr>
            <tr><td><code>GET /api/openai/random-resume</code></td><td>Generate and return full JSON with profile, URLs, and preview</td></tr>
            <tr><td><code>GET /resume/openai/:key.html</code></td><td>Serve a previously generated HTML resume</td></tr>
            <tr><td><code>GET /resume/openai/:key.pdf</code></td><td>Serve a previously generated PDF resume</td></tr>
            <tr><td><code>GET /api/openai/generated/:key</code></td><td>Serve the JSON metadata for a generated resume</td></tr>
            <tr><td><code>GET /health</code></td><td>Service health and resume count</td></tr>
          </tbody>
        </table>
      </div>

      <div class="ref-section">
        <h2>Generated Resumes</h2>
        ${generatedMarkup}
      </div>
    </main>
  </body>
</html>`);
});

app.listen(PORT, HOST, () => {
  console.log(`Resume Roulette listening on http://${HOST}:${PORT}`);
  console.log(`Indexed ${resumes.length} resume records from ${MANIFEST_PATH}`);
});
