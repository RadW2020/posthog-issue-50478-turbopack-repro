// Drives the running Next.js app with a headless Chromium, clicks the "throw"
// button so the SDK captures the exception, and waits for the $exception POST
// to reach the mock collector. Run this AFTER:
//   - `npm start` is running on http://127.0.0.1:3000
//   - mock-collector is running on http://127.0.0.1:8000

import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.resolve(__dirname, '..', 'captured');

const APP_URL = process.env.APP_URL || 'http://127.0.0.1:3000';

const browser = await chromium.launch({ headless: true });
const ctx = await browser.newContext();
const page = await ctx.newPage();

const phEvents = [];
const phNetwork = [];
const consoleMessages = [];

function takeMarker(text, marker) {
    if (text.startsWith(marker)) return text.slice(marker.length);
    return null;
}

page.on('console', (msg) => {
    const text = msg.text();
    let payload;
    if ((payload = takeMarker(text, '[PH_EVENT]')) !== null) {
        try { phEvents.push(JSON.parse(payload)); } catch (e) { consoleMessages.push(`[PH_EVENT parse error] ${e.message}`); }
    } else if ((payload = takeMarker(text, '[PH_EVENT_CAPTURED]')) !== null) {
        try { phEvents.push(JSON.parse(payload)); } catch (e) { consoleMessages.push(`[PH_EVENT_CAPTURED parse error] ${e.message}`); }
    } else if ((payload = takeMarker(text, '[PH_FETCH]')) !== null) {
        try { phNetwork.push({ kind: 'fetch', ...JSON.parse(payload) }); } catch (e) { consoleMessages.push(`[PH_FETCH parse error] ${e.message}`); }
    } else if ((payload = takeMarker(text, '[PH_XHR]')) !== null) {
        try { phNetwork.push({ kind: 'xhr', ...JSON.parse(payload) }); } catch (e) { consoleMessages.push(`[PH_XHR parse error] ${e.message}`); }
    } else {
        consoleMessages.push(`[${msg.type()}] ${text}`);
    }
});
page.on('pageerror', (err) => consoleMessages.push(`[pageerror] ${err.message}`));

await page.goto(`${APP_URL}/throw`, { waitUntil: 'networkidle' });
await page.waitForTimeout(500);
await page.click('button');
await page.waitForTimeout(1500);
await browser.close();

console.log(`captured ${phEvents.length} PostHog SDK events and ${phNetwork.length} network bodies`);
for (const ev of phEvents) console.log(`  event: ${ev.event}`);
for (const n of phNetwork) console.log(`  ${n.kind} ${n.method} ${n.url} (${(n.body || '').length}B)`);

fs.writeFileSync(path.join(OUT_DIR, 'runtime_events.json'), JSON.stringify(phEvents, null, 2));
fs.writeFileSync(path.join(OUT_DIR, 'runtime_network.json'), JSON.stringify(phNetwork, null, 2));
fs.writeFileSync(path.join(OUT_DIR, 'runtime_console.log'), consoleMessages.join('\n'));
console.log(`wrote runtime_events.json, runtime_network.json, runtime_console.log`);
