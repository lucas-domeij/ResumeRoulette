'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const OpenAI = require('openai');
const { parse } = require('csv-parse/sync');
const { writeHtmlPdf } = require('../src/html-to-pdf');

const ROOT = process.cwd();
const RAW_DIR = path.resolve(process.env.RAW_DIR || path.join(ROOT, 'data', 'raw'));
const MANIFEST_PATH = path.join(ROOT, 'data', 'resumes', 'manifest.json');
const GENERATED_DIR = path.resolve(process.env.GENERATED_DIR || path.join(ROOT, 'data', 'generated'));
const OPENAI_OUTPUT_DIR = path.join(GENERATED_DIR, 'openai');
const OPENAI_MODEL = process.env.OPENAI_MODEL || 'gpt-4.1-mini';
const OUTPUT_VERSION = cliFlag('--output', 'v2');
const PDF_DIR = path.resolve(process.env.PDF_DIR || path.join(ROOT, 'data', 'generated', OUTPUT_VERSION, 'pdfs'));
const HTML_DIR = path.resolve(process.env.HTML_DIR || path.join(ROOT, 'data', 'generated', OUTPUT_VERSION, 'htmls'));
const CONCURRENCY = Number(process.env.CONCURRENCY || 5);

function cliFlag(name, fallback) {
  const idx = process.argv.indexOf(name);
  return idx !== -1 ? (process.argv[idx + 1] || fallback) : fallback;
}

// Parse --format flag: pdf (default), html, or both
const FORMAT = (() => {
  const val = cliFlag('--format', 'pdf').toLowerCase();
  if (['pdf', 'html', 'both'].includes(val)) return val;
  return 'pdf';
})();

// Parse --limit flag: 0 = no limit
const LIMIT = Number(cliFlag('--limit', '0')) || 0;

// --force: regenerate even if artifacts exist
const FORCE = process.argv.includes('--force');

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
const csvSourceCache = new Map();

// ---------------------------------------------------------------------------
// Helpers copied from server.js to keep the batch script standalone
// ---------------------------------------------------------------------------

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

function sanitizeOriginName(filePath) {
  return path.basename(filePath, path.extname(filePath))
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'resume';
}

function buildSyntheticIdentity(record) {
  const seed = `${record.path}:${record.profile?.id || record.category || 'resume'}`;
  const localeProfiles = [
    { key: 'us', firstNames: ['Avery','Jordan','Taylor','Morgan','Casey','Riley','Cameron','Parker','Quinn','Reese','Logan','Rowan'], lastNames: ['Hayes','Bennett','Monroe','Sutton','Brooks','Ellis','Perry','Collins','Reed','Bailey','Foster','Morgan'], cities: ['Austin, TX','Denver, CO','Seattle, WA','Atlanta, GA','Chicago, IL','Portland, OR','Phoenix, AZ','Nashville, TN'], domains: ['mailbridge.co','northmail.io','clearpost.co','horizonmail.io'], phone: (n) => `202-555-${String((n % 9000) + 1000)}`, linkedinTld: 'com' },
    { key: 'uk', firstNames: ['Amelia','Oliver','Freya','George','Isla','Theo','Maya','Arthur'], lastNames: ['Clarke','Wright','Bennett','Turner','Hughes','Fletcher','Sullivan','Barlow'], cities: ['London, UK','Manchester, UK','Bristol, UK','Leeds, UK','Edinburgh, UK'], domains: ['mailbridge.uk','northmail.uk','clearpost.uk'], phone: (n) => `+44 20 ${String((n % 9000) + 1000)} ${String(((n * 3) % 9000) + 1000)}`, linkedinTld: 'com' },
    { key: 'de', firstNames: ['Lena','Jonas','Mila','Felix','Leonie','Noah','Emma','Ben'], lastNames: ['Schneider','Weber','Fischer','Wagner','Becker','Keller','Hoffmann','Koch'], cities: ['Berlin, Germany','Hamburg, Germany','Munich, Germany','Cologne, Germany','Frankfurt, Germany'], domains: ['postwerk.de','klarpost.de','mailraum.de'], phone: (n) => `+49 30 ${String((n % 9000000) + 1000000)}`, linkedinTld: 'com' },
    { key: 'fr', firstNames: ['Camille','Louis','Chloe','Lucas','Jules','Lea','Manon','Hugo'], lastNames: ['Martin','Bernard','Dubois','Thomas','Robert','Petit','Moreau','Laurent'], cities: ['Paris, France','Lyon, France','Lille, France','Bordeaux, France','Nantes, France'], domains: ['courrierpro.fr','boitemail.fr','lignepost.fr'], phone: (n) => `+33 1 ${String((n % 90000000) + 10000000).replace(/(\d{2})(?=\d)/g, '$1 ')}`, linkedinTld: 'com' },
    { key: 'nl', firstNames: ['Sanne','Daan','Noor','Milan','Eva','Sem','Tess','Bram'], lastNames: ['de Vries','van Dijk','Bakker','Visser','Smit','Meijer','de Boer','Mulder'], cities: ['Amsterdam, Netherlands','Rotterdam, Netherlands','Utrecht, Netherlands','Eindhoven, Netherlands'], domains: ['mailhaven.nl','postlijn.nl','heldermail.nl'], phone: (n) => `+31 20 ${String((n % 9000000) + 1000000)}`, linkedinTld: 'com' },
    { key: 'se', firstNames: ['Elsa','Liam','Alice','Oscar','Maja','William','Ella','Viktor'], lastNames: ['Andersson','Johansson','Karlsson','Nilsson','Eriksson','Larsson','Olsson','Persson'], cities: ['Stockholm, Sweden','Gothenburg, Sweden','Malmo, Sweden','Uppsala, Sweden'], domains: ['nordpost.se','klartmail.se','ljuspost.se'], phone: (n) => `+46 8 ${String((n % 9000000) + 1000000)}`, linkedinTld: 'com' }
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
    { match: ['sales','business-development','public-relations','marketing'], titles: ['Account Executive','Sales Manager','Business Development Lead','Partnerships Manager'], companies: ['Salesforce','HubSpot','Oracle','SAP','Adobe','Shopify','Mailchimp','Zendesk'] },
    { match: ['accountant','finance','banking'], titles: ['Senior Accountant','Financial Analyst','Finance Manager','Controller'], companies: ['JPMorgan Chase','Goldman Sachs','Deloitte','PwC','KPMG','Ernst & Young','Morgan Stanley','Charles Schwab'] },
    { match: ['engineering','information-technology','consultant'], titles: ['Software Engineer','Solutions Consultant','Systems Engineer','Technical Project Lead'], companies: ['Google','Microsoft','Amazon','Meta','Apple','Spotify','Stripe','Datadog','Cloudflare','Atlassian'] },
    { match: ['healthcare','fitness'], titles: ['Care Coordinator','Clinical Operations Specialist','Wellness Program Manager','Health Services Associate'], companies: ['Kaiser Permanente','UnitedHealth Group','Mayo Clinic','Cleveland Clinic','HCA Healthcare','CVS Health','Peloton','Equinox'] },
    { match: ['chef'], titles: ['Executive Chef','Sous Chef','Kitchen Operations Manager','Culinary Lead'], companies: ['Marriott International','Hilton Hotels','The Cheesecake Factory','Darden Restaurants','Hyatt','Four Seasons','Nobu Hospitality'] },
    { match: ['hr','advocate','teacher'], titles: ['People Operations Specialist','Program Coordinator','Employee Relations Manager','Education Program Lead'], companies: ['Workday','ADP','LinkedIn','Robert Half','Teach For America','Pearson','McGraw Hill','Coursera'] },
    { match: ['construction','aviation'], titles: ['Operations Supervisor','Project Coordinator','Field Services Manager','Site Operations Lead'], companies: ['Bechtel','Turner Construction','Skanska','Boeing','Delta Air Lines','United Airlines','Caterpillar','Fluor Corporation'] },
    { match: ['designer','arts','apparel'], titles: ['Creative Designer','Art Director','Brand Designer','Visual Communications Lead'], companies: ['Nike','Figma','Canva','Squarespace','Lululemon','LVMH','Pentagram','IDEO'] }
  ];
  const found = profiles.find((p) => p.match.some((term) => category.includes(term)));
  return found || { titles: ['Operations Specialist','Program Manager','Team Lead','Professional Consultant'], companies: ['Accenture','McKinsey & Company','Boston Consulting Group','Capgemini','IBM','Cognizant'] };
}

function buildSyntheticResumeContext(record) {
  const seed = `${record.path}:${record.profile?.id || record.category || 'resume'}`;
  const identity = buildSyntheticIdentity(record);
  const roleProfile = categoryProfile(record);
  const company = seededChoice(roleProfile.companies, seed, 4);
  const title = seededChoice(roleProfile.titles, seed, 7);
  const localeSchools = { us: ['Lakeview University','Westbridge College','Hawthorne State University'], uk: ['Northbridge College','Westminster Business School','Kingsford Institute'], de: ['Berlin School of Applied Sciences','Rhein Institute of Technology','Munich Business Academy'], fr: ['Institut Montclair','Ecole de Lyon','Universite de Bordeaux Nord'], nl: ['Amsterdam Business Institute','Rotterdam Applied University','Utrecht College of Technology'], se: ['Nordholm University','Stockholm Institute of Management','Malmo Technical College'] };
  const localeStreets = { us: ['14 Market Street','88 Oak Avenue','215 River Road','430 Summit Drive'], uk: ['12 King Street','45 Abbey Road','7 Station Lane','108 Victoria Street'], de: ['12 Lindenstrasse','45 Bahnhofstrasse','8 Gartenweg','23 Rosenweg'], fr: ['18 Rue Victor Hugo','42 Avenue des Fleurs','9 Rue de la Gare','27 Boulevard Saint-Michel'], nl: ['16 Marktstraat','28 Kerklaan','5 Stationsweg','33 Parklaan'], se: ['14 Storgatan','22 Parkvagen','6 Kyrkogatan','39 Strandvagen'] };
  const schools = localeSchools[identity.locale] || localeSchools.us;
  const streets = localeStreets[identity.locale] || localeStreets.us;
  return { company, title, school: seededChoice(schools, seed, 5), location: identity.location, city: identity.location.split(',')[0], state: identity.location.split(',')[1]?.trim() || 'TX', address: `${seededChoice(streets, seed, 6)}, ${identity.location}`, identity };
}

function buildDesignDirection(record) {
  const seed = `${record.path}:${record.profile?.id || record.category || 'resume'}`;
  const directions = [
    { name: 'editorial broadsheet', tone: 'confident, print-magazine, high-contrast', layout: 'asymmetrical masthead with strong section dividers and balanced spacing', typography: 'serif display headline with restrained body text', color: 'cream paper with ink black and one warm accent', extras: 'use side notes, labels, and subtle rules instead of generic cards' },
    { name: 'Swiss poster', tone: 'precise, modernist, structured', layout: 'strict grid with bold alignment and purposeful use of space', typography: 'neo-grotesque headline with compact supporting text', color: 'white background with one saturated accent and dark neutral text', extras: 'favor strong hierarchy, prominent name treatment, and content that fills the page' },
    { name: 'startup profile', tone: 'clean, contemporary, product-minded', layout: 'hero header plus modular blocks with lightweight separators', typography: 'modern sans display with compact labels and punchy summary', color: 'soft tint background with one vivid accent color', extras: 'make it feel like a polished portfolio one-pager, not a corporate template' },
    { name: 'European portfolio', tone: 'refined, cultured, understated', layout: 'balanced columns with a prominent left rail for identity and metadata', typography: 'mix serif and sans thoughtfully', color: 'off-white with muted accent tones like forest, rust, or slate', extras: 'make it feel closer to a design-forward EU CV than a default US resume' },
    { name: 'technical dossier', tone: 'sharp, analytical, credible', layout: 'structured sections with dense but readable rhythm', typography: 'monospace or technical sans accents used sparingly', color: 'cool neutrals with a single teal or cobalt accent', extras: 'use information design cues without looking like a terminal gimmick' },
    { name: 'creative studio sheet', tone: 'expressive, stylish, memorable', layout: 'unexpected composition with layered headings and strong pacing', typography: 'bold headline treatment and elegant supporting text', color: 'warm paper tone with one rich chromatic accent', extras: 'avoid generic boxed cards; use shape, spacing, and typographic contrast instead' }
  ];
  return seededChoice(directions, seed, 9);
}

function isPlaceholderName(name, record) {
  if (!name) return true;
  const normalized = String(name).trim();
  if (!normalized) return true;
  if (/candidate\b/i.test(normalized)) return true;
  const category = normalizeFilter(record.category || record.profile?.category || '');
  const normalizedName = normalizeFilter(normalized.replace(/\d+/g, '').replace(/\s+/g, ' '));
  if (category && normalizedName === category) return true;
  return false;
}

function shiftDatesTo2026(text) {
  if (!text) return text;
  const years = [];
  String(text).replace(/\b(19|20)\d{2}\b/g, (m) => { years.push(Number(m)); });
  if (years.length === 0) return text;
  const maxYear = Math.max(...years);
  if (maxYear >= 2026) return text;
  const offset = 2026 - maxYear;
  return String(text).replace(/\b((19|20)\d{2})\b/g, (m) => String(Number(m) + offset));
}

function replacePlaceholderTokens(text, context) {
  if (!text) return text;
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
    .map((v) => replacePlaceholderTokens(v, context))
    .map((v) => String(v).trim())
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
    location, summary: replacePlaceholderTokens(profile.summary || record.profile?.summary || '', context),
    email, phone, links: normalizedLinks,
    skills: sanitizeList(Array.isArray(profile.skills) ? profile.skills : (record.profile?.skills || []), context, 10),
    highlights: sanitizeList(Array.isArray(profile.highlights) ? profile.highlights : (record.profile?.highlights || []), context, 4),
    education: sanitizeList(Array.isArray(profile.education) ? profile.education : (record.profile?.education || []), context, 3),
    category: replacePlaceholderTokens(profile.category || record.category || record.profile?.category || null, context)
  };
}

// ---------------------------------------------------------------------------
// CSV source loading
// ---------------------------------------------------------------------------

function getCsvSourceMap() {
  if (csvSourceCache.size > 0) return csvSourceCache;
  const queue = [RAW_DIR];
  while (queue.length > 0) {
    const current = queue.pop();
    if (!fs.existsSync(current)) continue;
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) { queue.push(fullPath); continue; }
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.csv')) continue;
      const origin = sanitizeOriginName(fullPath);
      const rows = parse(fs.readFileSync(fullPath, 'utf8'), { columns: true, skip_empty_lines: true, relax_column_count: true });
      const byId = new Map();
      rows.forEach((row, index) => { byId.set(row.ID ? String(row.ID) : String(index + 1), row); });
      csvSourceCache.set(origin, byId);
    }
  }
  return csvSourceCache;
}

function getRawResumeContent(record) {
  if (record.sourceType !== 'csv') return null;
  const sourceMap = getCsvSourceMap().get(record.origin);
  const id = record.profile?.id ? String(record.profile.id) : null;
  if (!sourceMap || !id) return null;
  const row = sourceMap.get(id);
  if (!row) return null;
  const html = row.Resume_html || row.resume_html || row.Html || row.html || null;
  const text = row.Resume_str || row.resume || row.Resume || row.resume_text || row.text || null;
  if (!html && !text) return null;
  return { html, text };
}

// ---------------------------------------------------------------------------
// Artifact paths
// ---------------------------------------------------------------------------

function generatedArtifactBase(record) {
  const digest = crypto.createHash('sha1').update(JSON.stringify({ path: record.path, id: record.profile?.id || null, model: OPENAI_MODEL })).digest('hex').slice(0, 12);
  const slug = `${(record.profile?.id || 'resume').toString()}-${digest}`;
  return { slug, dir: OPENAI_OUTPUT_DIR, jsonPath: path.join(OPENAI_OUTPUT_DIR, `${slug}.json`), htmlPath: path.join(OPENAI_OUTPUT_DIR, `${slug}.html`), pdfPath: path.join(OPENAI_OUTPUT_DIR, `${slug}.pdf`) };
}

// ---------------------------------------------------------------------------
// OpenAI enrichment
// ---------------------------------------------------------------------------

async function enrichRecord(record) {
  const rawContent = getRawResumeContent(record);
  if (!rawContent) throw new Error(`No source content for ${record.path}`);

  const context = buildSyntheticResumeContext(record);
  const designDirection = buildDesignDirection(record);
  const hasHtml = Boolean(rawContent.html);
  const sourceContent = shiftDatesTo2026(rawContent.html
    ? replacePlaceholderTokens(rawContent.html, context)
    : replacePlaceholderTokens(rawContent.text, context));

  const response = await openai.responses.create({
    model: OPENAI_MODEL, store: false, temperature: 0,
    text: {
      format: {
        type: 'json_schema', name: 'resume', strict: true,
        schema: {
          type: 'object',
          properties: {
            profile: {
              type: 'object',
              properties: {
                name: { type: 'string' }, headline: { type: 'string' },
                location: { type: ['string', 'null'] }, email: { type: ['string', 'null'] },
                phone: { type: ['string', 'null'] }, links: { type: 'array', items: { type: 'string' } },
                summary: { type: 'string' }, skills: { type: 'array', items: { type: 'string' } },
                highlights: { type: 'array', items: { type: 'string' } },
                education: { type: 'array', items: { type: 'string' } },
                category: { type: ['string', 'null'] }
              },
              required: ['name','headline','location','email','phone','links','summary','skills','highlights','education','category'],
              additionalProperties: false
            },
            html: { type: 'string' }
          },
          required: ['profile', 'html'], additionalProperties: false
        }
      }
    },
    input: [
      { role: 'system', content: [{ type: 'input_text', text: [
        'You create realistic printable resume HTML from source resume content that looks like a real person wrote it — not a professional resume writer.',
        hasHtml ? 'The source is HTML from an existing resume. Preserve the structure, sections, and detail from the original HTML. Extract all content including job titles, dates, descriptions, and bullet points.' : 'The source is plain text from a resume.',
        'Use the source content as the base. Do not discard sections or details from the original.',
        'If the source contains placeholders like Company Name, Employer Name, Address, City, State, School Name, or University Name, replace them with the values from the provided synthetic context.',
        'IMPORTANT: For ALL employer and company names in the resume, use ONLY the company name provided in synthetic_context. Do not invent fictional company names. If the resume has multiple employers, use the provided company for the most recent role and use other well-known real companies in the same industry for earlier roles.',
        'Do not leak raw placeholder tokens into the final profile or HTML.',
        'Every work experience entry MUST include a date range (e.g. "Jan 2022 – Present" or "2019 – 2023"). The most recent role must end in 2026 or say "Present". All dates in the source have already been shifted forward for you — preserve them as-is.',
        'Keep the writing natural and imperfect — like a real person wrote it. Include some minor awkwardness: slightly inconsistent formatting, a mix of bullet point styles, occasional verbose or vague phrasing, and not every bullet needs a quantified metric. Real resumes are uneven. Do not over-polish.',
        'The HTML must be standalone with inline CSS only, no scripts, no external assets, and optimized for A4 print.',
        'The content must comfortably fill one A4 page. Avoid large empty gaps or half-empty pages. If the source content is short, expand bullet points, add detail to the summary, or use a layout that distributes content across the full page.',
        'Use compact but readable spacing. Padding and margins should be tight enough that the page feels full, not sparse.',
        'Do not default to a bland generic resume template.',
        'The layout should feel intentionally designed and visually distinct.',
        'Use the provided design direction as a real art direction, not a mild suggestion.'
      ].join(' ') }] },
      { role: 'user', content: [{ type: 'input_text', text: JSON.stringify({
        task: 'Produce a polished resume profile and a full standalone HTML resume from the source content.',
        source_format: hasHtml ? 'html' : 'text',
        existing_profile: record.profile || null,
        design_direction: designDirection,
        synthetic_context: { company: context.company, title: context.title, school: context.school, location: context.location, address: context.address, identity: context.identity },
        raw_resume_content: sourceContent
      }) }] }
    ]
  });

  const parsed = JSON.parse(response.output_text);
  const profile = normalizeProfile(parsed.profile || {}, record);
  const html = replacePlaceholderTokens(String(parsed.html || '').trim(), context);

  if (!html.toLowerCase().includes('<html')) {
    throw new Error('OpenAI response did not include valid HTML');
  }

  return { profile, html, designDirection };
}

// ---------------------------------------------------------------------------
// Main batch loop
// ---------------------------------------------------------------------------

async function processRecord(record, index, total) {
  const artifact = generatedArtifactBase(record);

  const wantPdf = FORMAT === 'pdf' || FORMAT === 'both';
  const wantHtml = FORMAT === 'html' || FORMAT === 'both';

  const [jsonExists, htmlExists, pdfExists] = await Promise.all([
    fsp.access(artifact.jsonPath).then(() => true, () => false),
    fsp.access(artifact.htmlPath).then(() => true, () => false),
    wantPdf ? fsp.access(artifact.pdfPath).then(() => true, () => false) : true
  ]);

  const allDone = !FORCE && jsonExists && htmlExists && (!wantPdf || pdfExists);
  if (allDone) {
    console.log(`[${index + 1}/${total}] SKIP ${record.path} (already exists)`);
    return 'skipped';
  }

  const t0 = Date.now();
  const enriched = await enrichRecord(record);

  await fsp.mkdir(artifact.dir, { recursive: true });

  if (FORCE || !htmlExists) await fsp.writeFile(artifact.htmlPath, enriched.html);
  if (wantPdf && (FORCE || !pdfExists)) await writeHtmlPdf(artifact.pdfPath, enriched.html);
  if (FORCE || !jsonExists) await fsp.writeFile(artifact.jsonPath, JSON.stringify({
    generatedAt: new Date().toISOString(),
    model: OPENAI_MODEL,
    sourceRecord: { path: record.path, category: record.category },
    designDirection: enriched.designDirection,
    profile: enriched.profile
  }, null, 2));

  const category = (record.category || 'uncategorized').toLowerCase().replace(/[^a-z0-9-]+/g, '-');
  const friendlyName = `${enriched.profile.name || artifact.slug}`.replace(/[^a-zA-Z0-9 .-]/g, '').replace(/\s+/g, '-');

  // Copy PDF into the dedicated pdfs folder, organized by category
  if (wantPdf) {
    const pdfCopyDir = path.join(PDF_DIR, category);
    await fsp.mkdir(pdfCopyDir, { recursive: true });
    await fsp.copyFile(artifact.pdfPath, path.join(pdfCopyDir, `${friendlyName}.pdf`));
  }

  // Copy HTML into the dedicated htmls folder, organized by category
  if (wantHtml) {
    const htmlCopyDir = path.join(HTML_DIR, category);
    await fsp.mkdir(htmlCopyDir, { recursive: true });
    await fsp.copyFile(artifact.htmlPath, path.join(htmlCopyDir, `${friendlyName}.html`));
  }

  console.log(`[${index + 1}/${total}] DONE ${record.path} (${Date.now() - t0}ms)`);
  return 'generated';
}

async function main() {
  if (!process.env.OPENAI_API_KEY) {
    console.error('OPENAI_API_KEY is required');
    process.exit(1);
  }

  if (!fs.existsSync(MANIFEST_PATH)) {
    console.error(`Manifest not found at ${MANIFEST_PATH}. Run "npm run import" first.`);
    process.exit(1);
  }

  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  const allRecords = manifest.records || [];

  // Shuffle to get a mix of categories
  for (let i = allRecords.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [allRecords[i], allRecords[j]] = [allRecords[j], allRecords[i]];
  }

  const records = LIMIT > 0 ? allRecords.slice(0, LIMIT) : allRecords;
  console.log(`Batch generating ${records.length}${LIMIT ? ` of ${allRecords.length}` : ''} resumes (format: ${FORMAT}, concurrency: ${CONCURRENCY})`);

  let generated = 0;
  let skipped = 0;
  let failed = 0;
  const startTime = Date.now();

  // Process in batches of CONCURRENCY
  for (let i = 0; i < records.length; i += CONCURRENCY) {
    const batch = records.slice(i, i + CONCURRENCY);
    const results = await Promise.allSettled(
      batch.map((record, j) => processRecord(record, i + j, records.length))
    );

    for (const result of results) {
      if (result.status === 'fulfilled') {
        if (result.value === 'skipped') skipped++;
        else generated++;
      } else {
        failed++;
        console.error(`  ERROR: ${result.reason?.message || result.reason}`);
      }
    }
  }

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log(`\nDone in ${elapsed}s — generated: ${generated}, skipped: ${skipped}, failed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
