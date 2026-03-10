'use strict';

const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');

const CHROMIUM_PATH = process.env.CHROMIUM_PATH || '/opt/homebrew/bin/chromium';
let browserPromise = null;
let closeHandlersRegistered = false;

function registerCloseHandlers() {
  if (closeHandlersRegistered) {
    return;
  }

  closeHandlersRegistered = true;

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, async () => {
      try {
        await closeBrowser();
      } finally {
        process.exit(0);
      }
    });
  }

  process.once('beforeExit', async () => {
    await closeBrowser();
  });
}

async function getBrowser() {
  if (!browserPromise) {
    browserPromise = chromium.launch({
      executablePath: CHROMIUM_PATH,
      headless: true
    }).catch((error) => {
      browserPromise = null;
      throw error;
    });
    registerCloseHandlers();
  }

  return browserPromise;
}

async function closeBrowser() {
  if (!browserPromise) {
    return;
  }

  const browser = await browserPromise;
  browserPromise = null;
  await browser.close();
}

async function writeHtmlPdf(targetPath, html) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const browser = await getBrowser();
  const page = await browser.newPage();

  try {
    await page.setContent(html, { waitUntil: 'load' });
    await page.pdf({
      path: targetPath,
      format: 'A4',
      printBackground: true,
      margin: {
        top: '0',
        right: '0',
        bottom: '0',
        left: '0'
      }
    });
  } finally {
    await page.close();
  }
}

module.exports = {
  writeHtmlPdf
};
