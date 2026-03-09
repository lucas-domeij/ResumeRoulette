'use strict';

const fs = require('fs');
const path = require('path');
const { parse } = require('csv-parse/sync');

const ROOT = process.cwd();
const RAW_DIR = path.join(ROOT, 'data', 'raw');
const OUTPUT_DIR = path.join(ROOT, 'data', 'resumes');
const MANIFEST_PATH = path.join(OUTPUT_DIR, 'manifest.json');

function walkFiles(rootDir) {
  if (!fs.existsSync(rootDir)) {
    return [];
  }

  const files = [];
  const queue = [rootDir];

  while (queue.length > 0) {
    const current = queue.pop();
    const entries = fs.readdirSync(current, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);

      if (entry.isDirectory()) {
        queue.push(fullPath);
      } else if (entry.isFile()) {
        files.push(fullPath);
      }
    }
  }

  return files.sort();
}

function sanitizeSegment(value) {
  return String(value || 'resume')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'resume';
}

function importCsv(filePath) {
  const sourceName = sanitizeSegment(path.basename(filePath, path.extname(filePath)));

  const rows = parse(fs.readFileSync(filePath, 'utf8'), {
    columns: true,
    skip_empty_lines: true,
    relax_column_count: true
  });

  const records = [];

  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    const hasContent = row.Resume_html || row.resume_html || row.Html || row.html
      || row.Resume_str || row.resume || row.Resume || row.resume_text || row.text;

    if (!hasContent) {
      continue;
    }

    const category = row.Category || row.category || row.JobTitle || row.job_title || `resume-${index + 1}`;
    const id = row.ID || String(index + 1);

    records.push({
      path: `${sourceName}/${String(index + 1).padStart(5, '0')}-${sanitizeSegment(category)}`,
      sourceType: 'csv',
      origin: sourceName,
      category,
      profile: { id, category }
    });
  }

  return records;
}

function main() {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });

  const files = walkFiles(RAW_DIR);
  const records = [];

  for (const filePath of files) {
    if (filePath.toLowerCase().endsWith('.csv')) {
      records.push(...importCsv(filePath));
    }
  }

  fs.writeFileSync(MANIFEST_PATH, JSON.stringify({
    generatedAt: new Date().toISOString(),
    total: records.length,
    records
  }, null, 2));

  console.log(`Indexed ${records.length} resume records into ${MANIFEST_PATH}`);
}

main();
