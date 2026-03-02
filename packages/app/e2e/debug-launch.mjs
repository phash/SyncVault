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

page.on('console', (msg) => {
  if (msg.type() === 'error') console.log('CONSOLE ERROR:', msg.text());
});
page.on('pageerror', (err) => console.log('PAGE ERROR:', err.message));

await page.waitForLoadState('load');
console.log('Page loaded, URL:', page.url());

// Wait 5 seconds for React to mount
await new Promise((r) => setTimeout(r, 5000));

const appShellEl = await page.$('[data-testid="app-shell"]');
console.log('app-shell found:', !!appShellEl);

const bodyContent = await page.evaluate(() => document.body.innerHTML.substring(0, 500));
console.log('BODY (first 500):', bodyContent);

await app.close();
