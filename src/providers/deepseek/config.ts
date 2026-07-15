import path from 'path';
import { ENV } from '../../core/config/env.config';

export const DEEPSEEK_CONFIG = {
  // Layer 2 & 3 (Browser Automation URLs & DOM selectors)
  WEB_URL: process.env.DEEPSEEK_WEB_URL || 'https://chat.deepseek.com',
  TEXTAREA_SELECTOR: 'textarea', // General selector, will focus the first visible textarea
  SEND_BUTTON_SELECTOR: 'button[type="submit"], div[role="button"][aria-label="Send"], div[role="button"].ds-button--circle',
  
  // Storage state file mapping authenticated cookies/localStorage
  AUTH_STATE_FILE: ENV.AUTH_STATE_PATH,
};
