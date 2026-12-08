const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const INVENTORY_ONLY = process.argv.includes('--inventory-only');

const ATLAS_URL = process.env.ATLAS_URL || 'https://2strongtrainers-art.github.io/terrain-environmental-gis/atlas/';
const OUT_DIR = path.join(process.cwd(), 'atlas-link-audit');
fs.mkdirSync(OUT_DIR, { recursive: true });

function cleanUrl(raw) {
  try {
    const u = new URL(raw);
    if (!/^https?:$/.test(u.protocol)) return null;
    u.hash = '';
    return u.toString();
  } catch { return null; }
}

async function collectAtlasRecords(browser) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  try {
    const page = await context.newPage();
    const response = await page.goto(ATLAS_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    if (response?.status() !== 200) throw new Error('Atlas page HTTP ' + (response?.status() ?? 'no response'));

    // The statistic lives inside the collapsed About Atlas guide.
    const countHandle = await page.waitForFunction(() => {
      const text = document.querySelector('#statIndexed')?.textContent?.trim() || '';
      if (!window.Atlas || !/^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(text)) return false;
      return Number(text.replaceAll(',', '')) || false;
    }, null, { timeout: 30000 });
    const publishedCount = await countHandle.jsonValue();
    await countHandle.dispose();
    if (!Number.isSafeInteger(publishedCount) || publishedCount < 1800) {
      throw new Error('Published Atlas tool count is invalid: ' + publishedCount);
    }

    await page.locator('.navlinks button[data-view="library"]').click();
    await page.locator('#clearFilters').click();
    const libraryCount = (await page.locator('#resultCount').textContent()).trim().match(/^([\d,]+) results$/);
    if (!libraryCount || Number(libraryCount[1].replaceAll(',', '')) !== publishedCount) {
      throw new Error('Unfiltered Library count does not match the published Atlas count');
    }

    const cards = page.locator('#toolGrid .tool');
    const pagination = page.locator('#pagination');
    const next = pagination.getByRole('button', { name: 'Next →', exact: true });
    const records = new Map();
    let unavailableCards = 0;
    let lastPage = 0;
    while (true) {
      await cards.first().waitFor();
      const items = await cards.evaluateAll(elements => elements.map(card => ({
        name: (card.querySelector('h3')?.textContent || '').trim(),
        url: card.querySelector('a[data-tool-visit][href]')?.href || '',
        unavailable: Boolean(card.querySelector('.toolactions [aria-disabled="true"]'))
      })));

      for (const [index, item] of items.entries()) {
        let rawUrl = item.url;
        // Dead and parked cards suppress Visit, but Details retains the public URL.
        if (!rawUrl && item.unavailable) {
          await cards.nth(index).getByRole('button', { name: 'Details', exact: true }).click();
          rawUrl = await page.locator('#detailModal.open .detailgrid dt')
            .filter({ hasText: /^Website$/ })
            .locator('xpath=following-sibling::dd[1]').textContent();
          await page.locator('#modalClose').click();
          unavailableCards++;
        }
        const url = cleanUrl(rawUrl);
        if (!url) throw new Error('Missing or invalid Atlas URL: ' + item.name);
        if (records.has(url)) throw new Error('Duplicate Atlas URL for: ' + item.name);
        records.set(url, { name: item.name || new URL(url).hostname, url });
      }

      const match = (await pagination.textContent()).match(/Page\s+(\d+)\s+of\s+(\d+)/i);
      const current = match ? Number(match[1]) : 1;
      const totalPages = match ? Number(match[2]) : 1;
      if (current !== lastPage + 1) throw new Error('Unexpected Atlas page number: ' + current);
      console.log('Collected Atlas page ' + current + '/' + totalPages + '; unique URLs=' + records.size);
      lastPage = current;
      if (current === totalPages) break;
      await next.click();
      await page.waitForFunction(expected => {
        const text = document.querySelector('#pagination')?.textContent || '';
        return Number(text.match(/Page\s+(\d+)\s+of\s+(\d+)/i)?.[1]) === expected;
      }, current + 1, { timeout: 5000 });
    }

    if (records.size !== publishedCount) {
      throw new Error('Atlas UI reports ' + publishedCount + ' records; collected ' + records.size + ' unique URLs');
    }
    return { records: [...records.values()], unavailableCards };
  } finally {
    await context.close();
  }
}

const PARKED_PATTERNS = [
  /domain (?:name )?(?:is )?for sale/i,
  /buy this domain/i,
  /this domain may be for sale/i,
  /sedo domain parking/i,
  /afternic/i,
  /hugedomains/i,
  /parked free/i,
  /domain parking/i
];
const NOT_FOUND_PATTERNS = [
  /^404\b/i,
  /404\s*[-–—:]?\s*(?:page )?not found/i,
  /the page you (?:are looking for|requested) (?:does not exist|could not be found)/i
];

async function auditOne(context, item) {
  const page = await context.newPage();
  const started = Date.now();
  let response = null;
  let title = '';
  let finalUrl = item.url;
  let body = '';
  let verdict = 'error';
  let detail = '';
  let status = null;
  try {
    response = await page.goto(item.url, { waitUntil: 'domcontentloaded', timeout: 12000 });
    finalUrl = page.url() || item.url;
    status = response?.status() ?? null;
    title = (await page.title().catch(() => '')).trim().slice(0, 180);
    body = (await page.locator('body').innerText({ timeout: 2500 }).catch(() => '')).replace(/\s+/g, ' ').trim().slice(0, 1500);
    const text = `${title} ${body}`;
    if (PARKED_PATTERNS.some(rx => rx.test(text))) {
      verdict = 'parked'; detail = 'Domain-sale/parking language detected';
    } else if ((status === 404 || status === 410) || NOT_FOUND_PATTERNS.some(rx => rx.test(text))) {
      verdict = 'dead'; detail = `Not-found response${status ? ` (${status})` : ''}`;
    } else if (status != null && status >= 200 && status < 400 && (title || body.length > 40)) {
      verdict = 'live'; detail = `Rendered successfully (${status})`;
    } else if ([401, 403, 429].includes(status)) {
      verdict = 'blocked'; detail = `Reached site but verification blocked (${status})`;
    } else if (status != null && status >= 500) {
      verdict = 'server_error'; detail = `Server returned ${status}`;
    } else if (status != null && status >= 400) {
      verdict = 'dead'; detail = `HTTP ${status}`;
    } else if (title || body.length > 40) {
      verdict = 'live'; detail = 'Rendered content without a usable HTTP status';
    } else {
      verdict = 'uncertain'; detail = status ? `HTTP ${status}, insufficient rendered content` : 'No usable response/content';
    }
  } catch (e) {
    const msg = String(e?.message || e).replace(/\s+/g, ' ').slice(0, 240);
    if (/timeout/i.test(msg)) { verdict = 'timeout'; detail = msg; }
    else { verdict = 'error'; detail = msg; }
    try {
      finalUrl = page.url() || item.url;
      title = (await page.title().catch(() => '')).trim().slice(0, 180);
      body = (await page.locator('body').innerText({ timeout: 1000 }).catch(() => '')).replace(/\s+/g, ' ').trim().slice(0, 500);
      if ((title || body.length > 40) && !/^chrome-error:\/\//.test(finalUrl)) {
        verdict = 'live'; detail = 'Page rendered content despite navigation exception';
      }
    } catch {}
  } finally {
    await page.close().catch(() => {});
  }
  return {
    name: item.name,
    url: item.url,
    finalUrl,
    status,
    verdict,
    detail,
    title,
    checkedAt: new Date().toISOString(),
    ms: Date.now() - started
  };
}

async function main() {
  const browser = await chromium.launch({ headless: true });
  try {
    const { records, unavailableCards } = await collectAtlasRecords(browser);
    const inventory = { total: records.length, unavailableCards };
    console.log('ATLAS_INVENTORY ' + JSON.stringify(inventory));
    if (INVENTORY_ONLY) {
      fs.writeFileSync(path.join(OUT_DIR, 'summary.json'), JSON.stringify({ ...inventory, mode: 'inventory' }, null, 2));
      return;
    }

    const context = await browser.newContext({
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140 Safari/537.36 AtlasLinkAudit/1.1',
      ignoreHTTPSErrors: true,
      viewport: { width: 1280, height: 800 }
    });
    await context.route('**/*', route => {
      const t = route.request().resourceType();
      if (['image', 'media', 'font'].includes(t)) return route.abort();
      return route.continue();
    });

    const results = new Array(records.length);
    let cursor = 0;
    let completed = 0;
    const concurrency = 16;
    async function worker() {
      while (true) {
        const i = cursor++;
        if (i >= records.length) return;
        results[i] = await auditOne(context, records[i]);
        completed++;
        if (completed % 50 === 0 || completed === records.length) console.log(`Checked ${completed}/${records.length}`);
      }
    }
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    await context.close();

    const counts = {};
    for (const r of results) counts[r.verdict] = (counts[r.verdict] || 0) + 1;
    const live = counts.live || 0;
    const report = {
      generatedAt: new Date().toISOString(),
      auditMethod: 'Live Atlas UI inventory + Chromium render audit; images/media/fonts blocked; 12s navigation timeout; redirects followed; 16 concurrent pages',
      ...inventory,
      liveVerified: live,
      counts,
      results
    };
    fs.writeFileSync(path.join(OUT_DIR, 'atlas-link-audit.json'), JSON.stringify(report, null, 2));
    fs.writeFileSync(path.join(OUT_DIR, 'summary.json'), JSON.stringify({ generatedAt: report.generatedAt, ...inventory, liveVerified: live, counts }, null, 2));
    fs.writeFileSync(path.join(OUT_DIR, 'needs-review.json'), JSON.stringify(results.filter(r => r.verdict !== 'live'), null, 2));
    console.log('AUDIT_SUMMARY ' + JSON.stringify({ total: report.total, liveVerified: live, counts }));
  } finally {
    await browser.close().catch(() => {});
  }
}

main().catch(err => { console.error(err); process.exit(1); });
