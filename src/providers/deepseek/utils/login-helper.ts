import { chromium } from 'playwright';
import readline from 'readline';
import { DEEPSEEK_CONFIG } from '../config';

async function run() {
  console.log('🚀 Launching interactive browser for DeepSeek Login...');
  
  // Launch standard chromium in headful mode for human login
  const browser = await chromium.launch({
    headless: false,
    args: [
      '--disable-blink-features=AutomationControlled',
      '--no-sandbox'
    ]
  });

  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
  });

  const page = await context.newPage();
  console.log(`🌐 Navigating to ${DEEPSEEK_CONFIG.WEB_URL}...`);
  await page.goto(DEEPSEEK_CONFIG.WEB_URL);

  console.log('\n========================================================');
  console.log('👉 Please complete the login process in the browser window.');
  console.log('👉 Once logged in and inside the chat workspace,');
  console.log('   come back here and press ENTER to save the auth session.');
  console.log('========================================================\n');

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });

  await new Promise<void>((resolve) => {
    rl.question('Press [ENTER] when you are logged in and ready to save state: ', () => {
      rl.close();
      resolve();
    });
  });

  console.log('💾 Saving authentication state...');
  await context.storageState({ path: DEEPSEEK_CONFIG.AUTH_STATE_FILE });
  console.log(`✅ Success! Authentication state saved to: ${DEEPSEEK_CONFIG.AUTH_STATE_FILE}`);

  await browser.close();
}

run().catch(console.error);
