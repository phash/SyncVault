import { _electron as electron } from 'playwright';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MAIN_JS = path.join(__dirname, '..', 'dist', 'main', 'electron-main.js');

const app = await electron.launch({
  args: [MAIN_JS],
  env: { ...process.env, NODE_ENV: 'production' },
});

const page = await app.firstWindow();

// Catch failed requests
page.on('requestfailed', (req) => {
  console.log('FAILED:', req.url(), req.failure()?.errorText);
});
page.on('console', (msg) => {
  console.log(`[${msg.type()}]`, msg.text().substring(0, 200));
});
page.on('pageerror', (err) => console.log('PAGE ERROR:', err.message));

await page.waitForLoadState('networkidle').catch(() => {});
console.log('URL:', page.url());

// Read the actual index.html content to see what script src is
const htmlContent = await page.evaluate(() => document.documentElement.outerHTML.substring(0, 1000));
console.log('HTML:', htmlContent);

await app.close();
