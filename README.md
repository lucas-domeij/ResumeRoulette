# Resume Roulette

OpenAI-first resume generator built on top of the CSV resume dataset.

## What it does

- `GET /api/openai/random-resume` picks a random CSV resume, asks OpenAI to design a full standalone HTML resume for it, saves the result, and returns stable artifact URLs
- `GET /resume/csv/openai.html` generates and saves an OpenAI-designed HTML resume, then redirects to the saved file
- `GET /resume/csv/openai.pdf` generates and saves an OpenAI-designed PDF resume, then redirects to the saved file
- `GET /resume/openai/:key.html` serves an already-generated OpenAI HTML resume
- `GET /resume/openai/:key.pdf` serves an already-generated OpenAI PDF resume
- `GET /api/openai/generated/:key` serves the saved JSON metadata for an already-generated OpenAI resume
- `GET /health` reports service health and indexed CSV resume count

The current app surface is intentionally OpenAI-only. The old non-OpenAI public resume endpoints are no longer supported.

## Install

```bash
npm install
```

## Dataset setup

The app needs a CSV resume dataset in `data/raw/`. It expects an HTML column (`Resume_html`) and optionally `Category` and `ID`.

Download the [Resume Dataset](https://www.kaggle.com/datasets/snehaanbhawal/resume-dataset/data) from Kaggle and unzip it into `data/raw/`:

```bash
curl -L -o ~/Downloads/resume-dataset.zip \
  https://www.kaggle.com/api/v1/datasets/download/snehaanbhawal/resume-dataset
mkdir -p data/raw
unzip ~/Downloads/resume-dataset.zip -d data/raw/
```

Then build the manifest:

```bash
npm run import
```

This indexes all CSV rows into `data/resumes/manifest.json` so the server knows what resumes are available.

## Run

```bash
npm start
```

Default server URL: `http://localhost:3000`

## OpenAI flow

Examples:

- `GET /api/openai/random-resume`
- `GET /api/openai/random-resume?category=engineering`
- `GET /resume/csv/openai.html`
- `GET /resume/csv/openai.pdf?category=chef`

The OpenAI endpoint:

1. picks a random source resume from the manifest
2. loads the original HTML from the CSV
3. asks OpenAI to produce polished standalone resume HTML/CSS plus structured profile data
4. saves `.json`, `.html`, and `.pdf` artifacts under `data/generated/openai/`
5. returns stable URLs for reuse

The PDF is rendered from the AI-generated HTML using local Chromium.

## Saved artifacts

OpenAI-generated artifacts are saved under:

```text
data/generated/openai/
```

Each generated resume gets:

- `*.json`
- `*.html`
- `*.pdf`

## Environment variables

- `PORT`: HTTP port, default `3000`
- `HOST`: bind address, default `0.0.0.0`
- `RESUME_DIR`: manifest directory, default `data/resumes`
- `RAW_DIR`: raw CSV dataset directory, default `data/raw`
- `GENERATED_DIR`: persistent generated-artifact directory, default `data/generated`
- `PUBLIC_BASE_URL`: optional external base URL
- `OPENAI_API_KEY`: required for OpenAI generation endpoints
- `OPENAI_MODEL`: optional, defaults to `gpt-4.1-mini`
- `CHROMIUM_PATH`: optional Chromium executable path for HTML-to-PDF rendering, default `/opt/homebrew/bin/chromium`
