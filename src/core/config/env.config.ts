import dotenv from 'dotenv';
import path from 'path';

// Load .env file
dotenv.config();

export const ENV = {
  PORT: parseInt(process.env.PORT || '5000', 10),
  AUTH_STATE_PATH: process.env.AUTH_STATE_PATH || path.join(process.cwd(), 'auth_state.json'),
  
  // DeepSeek specific configs
  DEEPSEEK_DOCKER_BRIDGE_URL: process.env.DEEPSEEK_DOCKER_BRIDGE_URL || 'http://127.0.0.1:8000/v1',
  DEEPSEEK_STEALTH_CONCURRENCY: parseInt(process.env.DEEPSEEK_STEALTH_CONCURRENCY || '2', 10),
  DEEPSEEK_HEADLESS: process.env.DEEPSEEK_HEADLESS !== 'false', // Defaults to true, set to false for headed mode
  
  // Remote Debugging CDP
  CDP_PORT: parseInt(process.env.CDP_PORT || '9222', 10),
  CDP_HOST: process.env.CDP_HOST || '127.0.0.1',
  get CDP_URL() {
    return `http://${this.CDP_HOST}:${this.CDP_PORT}`;
  },

  // Queue settings
  QUEUE_TIMEOUT_MS: parseInt(process.env.QUEUE_TIMEOUT_MS || '120000', 10), // 2 minutes
};
