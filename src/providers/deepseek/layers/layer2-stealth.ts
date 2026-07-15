import { chromium, Browser, BrowserContext, Page } from 'playwright';
import fs from 'fs';
import { ChatCompletionRequest, ChatCompletionResponse, ChatCompletionChunk } from '../../../core/domain/chat.domain';
import { DEEPSEEK_CONFIG } from '../config';
import { StealthLimiter } from '../../../core/services/queue.service';
import { ENV } from '../../../core/config/env.config';

declare const window: any;

export class Layer2Stealth {
  private static browser: Browser | null = null;
  private static context: BrowserContext | null = null;
  private static page: Page | null = null;
  private static lastMessages: any[] | null = null;
  private static exitHandlersRegistered = false;
  private static exposedFunctionBound = false;

  // ─── Shared mutable state for stream interception ───────────────────
  // These are class-level so the original exposeFunction closure (bound once
  // per page lifetime) always reads/writes the *current* turn's state.
  private static currentOnChunk: ((chunk: ChatCompletionChunk) => void) | null = null;
  private static currentAccumulatedText = '';
  private static currentStreamFinished = false;
  private static currentNetworkActive = false;
  private static currentCompletionId = '';
  private static currentModel = '';
  private static currentSignal: AbortSignal | null = null;
  private static lastSnapshotText = '';

  private static logDebug(message: string) {
    const logMsg = `[Layer 2 Debug] [${new Date().toISOString()}] ${message}`;
    console.log(logMsg);
    try {
      const path = require('path');
      const scratchDir = path.join(process.cwd(), 'scratch');
      if (!fs.existsSync(scratchDir)) {
        fs.mkdirSync(scratchDir, { recursive: true });
      }
      fs.appendFileSync(path.join(scratchDir, 'automation_debug.log'), logMsg + '\n', 'utf8');
    } catch (e) {
      // Ignore logging errors
    }
  }

  private static registerExitHandlers() {
    if (this.exitHandlersRegistered) return;
    this.exitHandlersRegistered = true;
    const cleanup = () => {
      if (this.browser) {
        this.browser.close().catch(() => {});
        this.browser = null;
        this.context = null;
        this.page = null;
        this.lastMessages = null;
        this.exposedFunctionBound = false;
      }
    };
    process.on('exit', cleanup);
    process.on('SIGINT', () => { cleanup(); process.exit(); });
    process.on('SIGTERM', () => { cleanup(); process.exit(); });
  }

  private static async cleanupBrowser() {
    try {
      if (this.page) await this.page.close().catch(() => {});
    } catch (e) {}
    try {
      if (this.context) await this.context.close().catch(() => {});
    } catch (e) {}
    try {
      if (this.browser) await this.browser.close().catch(() => {});
    } catch (e) {}
    this.page = null;
    this.context = null;
    this.browser = null;
    this.lastMessages = null;
    this.exposedFunctionBound = false;
  }

  private static getFlattenedPrompt(messages: any[]): string {
    const maxChars = 30000;
    
    const normalizeContent = (content: any): string => {
      if (typeof content === 'string') return content;
      if (Array.isArray(content)) {
        return content
          .map((part: any) => (part && typeof part === 'object' && 'text' in part && typeof part.text === 'string') ? part.text : '')
          .join('\n');
      }
      return '';
    };

    const buildText = (msgs: any[]): string => {
      let text = '';
      for (const msg of msgs) {
        const roleName = msg.role.toUpperCase();
        const content = normalizeContent(msg.content);
        if (content) {
          text += `=== ${roleName} ===\n${content}\n\n`;
        }
      }
      text += `=== INSTRUCTION ===\nRespond to the latest USER message in the conversation history above. Follow all rules defined in the SYSTEM messages. Make sure you use the XML tags to call tools.`;
      return text;
    };

    const initialText = buildText(messages);
    if (initialText.length <= maxChars) {
      return initialText;
    }

    const systemMsgs = messages.filter(m => m.role === 'system');
    const otherMsgs = messages.filter(m => m.role !== 'system');

    let k = 8;
    let trimmedOther = otherMsgs.slice(-k);
    let combined = [
      ...systemMsgs,
      { role: 'system', content: '... [Older conversation history truncated for length limits] ...' },
      ...trimmedOther
    ];
    let text = buildText(combined);

    while (text.length > maxChars && k > 2) {
      k -= 2;
      trimmedOther = otherMsgs.slice(-k);
      combined = [
        ...systemMsgs,
        { role: 'system', content: '... [Older conversation history truncated for length limits] ...' },
        ...trimmedOther
      ];
      text = buildText(combined);
    }

    return text;
  }

  /**
   * Main entry point running inside the StealthLimiter queue
   */
  public static async execute(
    request: ChatCompletionRequest,
    onChunk?: (chunk: ChatCompletionChunk) => void,
    signal?: AbortSignal
  ): Promise<ChatCompletionResponse> {
    this.logDebug('Running in Stealth Concurrency Queue...');
    return StealthLimiter.run(
      () => this.runStealthWorker(request, onChunk, signal),
      ENV.QUEUE_TIMEOUT_MS
    );
  }

  /**
   * Internal stealth browser runner
   */
  private static async runStealthWorker(
    request: ChatCompletionRequest,
    onChunk?: (chunk: ChatCompletionChunk) => void,
    signal?: AbortSignal
  ): Promise<ChatCompletionResponse> {
    this.registerExitHandlers();

    // Clear/section the debug log for a new run
    try {
      const path = require('path');
      const scratchDir = path.join(process.cwd(), 'scratch');
      if (!fs.existsSync(scratchDir)) {
        fs.mkdirSync(scratchDir, { recursive: true });
      }
      fs.writeFileSync(
        path.join(scratchDir, 'automation_debug.log'),
        `=================== NEW RUN: ${new Date().toISOString()} ===================\n`,
        'utf8'
      );
    } catch (e) {}

    this.logDebug('Starting stealth browser context check...');

    // Try to reuse or launch browser
    try {
      if (this.browser && !this.browser.isConnected()) {
        this.logDebug('Browser was disconnected externally. Re-launching...');
        await this.cleanupBrowser();
      }

      if (!this.browser) {
        this.logDebug('Launching new browser instance...');
        this.browser = await chromium.launch({
          headless: ENV.DEEPSEEK_HEADLESS,
          args: [
            '--disable-blink-features=AutomationControlled',
            '--no-sandbox',
            '--disable-infobars',
            '--disable-dev-shm-usage',
            '--disable-web-security',
            '--window-size=1920,1080'
          ]
        });

        const contextOptions: any = {
          viewport: { width: 1920, height: 1080 },
          userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          locale: 'en-US',
          timezoneId: 'America/New_York'
        };

        if (fs.existsSync(DEEPSEEK_CONFIG.AUTH_STATE_FILE)) {
          this.logDebug(`Injecting saved authentication state from ${DEEPSEEK_CONFIG.AUTH_STATE_FILE}`);
          contextOptions.storageState = DEEPSEEK_CONFIG.AUTH_STATE_FILE;
        } else {
          this.logDebug(`WARNING: No auth_state.json file found. Headless browser will run unauthenticated.`);
        }

        this.context = await this.browser.newContext(contextOptions);

        // Inject Evasion Scripts at page init level
        await this.context.addInitScript(() => {
          try {
            delete (navigator as any).__proto__.webdriver;
          } catch (e) {}
          try {
            Object.defineProperty(navigator, 'deviceMemory', { get: () => 8 });
          } catch (e) {}
          try {
            Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => 4 });
          } catch (e) {}
          try {
            Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'] });
          } catch (e) {}
          try {
            Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3] });
          } catch (e) {}
        });

        this.page = await this.context.newPage();

        // Listen to console logs, page errors, and failed requests from the browser
        this.page.on('console', msg => {
          this.logDebug(`[Browser Console] [${msg.type()}] ${msg.text()}`);
        });
        this.page.on('pageerror', err => {
          this.logDebug(`[Browser PageError] ${err.message}`);
        });
        this.page.on('requestfailed', request => {
          this.logDebug(`[Browser RequestFailed] ${request.url()} - ${request.failure()?.errorText}`);
        });

        this.lastMessages = null; // Clear history cache on new browser launch
        this.exposedFunctionBound = false; // Reset binding flag
      }
    } catch (launchErr: any) {
      this.logDebug(`Failed to initialize browser: ${launchErr.message}`);
      await this.cleanupBrowser();
      throw launchErr;
    }

    const page = this.page!;

    try {
      // ─── Reset shared mutable stream state for this turn ───────────
      const completionId = `chatcmpl-${Math.random().toString(36).substring(2, 15)}`;
      this.currentCompletionId = completionId;
      this.currentModel = request.model;
      this.currentOnChunk = onChunk || null;
      this.currentAccumulatedText = '';
      this.currentStreamFinished = false;
      this.currentNetworkActive = false;
      this.lastSnapshotText = '';
      this.currentSignal = signal || null;

      this.logDebug(`Stream state reset for turn. completionId=${completionId}, onChunk=${!!onChunk}`);

      // Expose the stream chunk handler ONCE per page lifetime.
      // The callback references static class fields, so subsequent turns
      // just update those fields (above) and the same binding picks them up.
      if (!this.exposedFunctionBound) {
        try {
          await page.exposeFunction('onStreamChunkReceived', (rawText: string) => {
            if (Layer2Stealth.currentSignal?.aborted) return;

            Layer2Stealth.currentNetworkActive = true;

            if (rawText.trim()) {
              console.log('[DeepSeek Web EventStream]\n' + rawText.trim());
            }

            const lines = rawText.split('\n');
            for (const line of lines) {
              const cleanLine = line.trim();
              if (!cleanLine || !cleanLine.startsWith('data: ')) continue;

              const jsonStr = cleanLine.substring(6);
              if (jsonStr === '[DONE]') {
                Layer2Stealth.currentStreamFinished = true;
                continue;
              }

              try {
                const data = JSON.parse(jsonStr);
                let deltaContent = data.choices?.[0]?.delta?.content || '';
                
                if (!deltaContent) {
                  deltaContent = Layer2Stealth.extractWebDelta(data);
                }

                if (deltaContent) {
                  Layer2Stealth.currentAccumulatedText += deltaContent;
                  
                  if (Layer2Stealth.currentOnChunk) {
                    Layer2Stealth.currentOnChunk({
                      id: Layer2Stealth.currentCompletionId,
                      object: 'chat.completion.chunk',
                      created: Math.floor(Date.now() / 1000),
                      model: Layer2Stealth.currentModel,
                      choices: [{
                        index: 0,
                        delta: { role: 'assistant', content: deltaContent },
                        finish_reason: null
                      }]
                    });
                  }
                }
              } catch (e) {}
            }
          });
          this.exposedFunctionBound = true;
          this.logDebug('Successfully bound onStreamChunkReceived via exposeFunction.');
        } catch (e: any) {
          this.logDebug(`exposeFunction for onStreamChunkReceived failed (may already be bound): ${e.message}`);
          // If it's already bound from a previous page lifecycle, mark it
          this.exposedFunctionBound = true;
        }
      } else {
        this.logDebug('onStreamChunkReceived already bound. Reusing existing binding with updated static state.');
      }

      // Inject network interceptors via page.evaluate() (runtime injection).
      // This works for BOTH initial loads AND continuation turns.
      // The guard flag prevents double-patching on the same page.
      if (request.stream && onChunk) {
        await page.evaluate(`(() => {
          if (window._hasInterceptors) return;
          window._hasInterceptors = true;

          // 1. Intercept Fetch
          const originalFetch = window.fetch;
          window.fetch = async function (...args) {
            const response = await originalFetch.apply(this, args);
            const url = args[0];
            
            if (typeof url === 'string' && (url.includes('chat/completion') || url.includes('/completion') || url.includes('/stream'))) {
              const clonedResponse = response.clone();
              const reader = clonedResponse.body?.getReader();
              if (reader) {
                (async () => {
                  const decoder = new TextDecoder();
                  while (true) {
                    const { done, value } = await reader.read();
                    if (done) {
                      window.onStreamChunkReceived('data: [DONE]\\n\\n');
                      break;
                    }
                    const text = decoder.decode(value);
                    window.onStreamChunkReceived(text);
                  }
                })().catch(console.error);
              }
            }
            return response;
          };

          // 2. Intercept XMLHttpRequest
          const originalOpen = XMLHttpRequest.prototype.open;
          const originalSend = XMLHttpRequest.prototype.send;
          
          XMLHttpRequest.prototype.open = function (method, url, ...rest) {
            this._url = url;
            this._method = method;
            return originalOpen.apply(this, [method, url, ...rest]);
          };
          
          XMLHttpRequest.prototype.send = function (body) {
            const xhr = this;
            let lastLength = 0;
            
            if (xhr._url && (xhr._url.includes('chat/completion') || xhr._url.includes('/completion') || xhr._url.includes('/stream'))) {
              xhr.addEventListener('progress', function () {
                const rawText = xhr.responseText || '';
                const newText = rawText.substring(lastLength);
                lastLength = rawText.length;
                if (newText) {
                  window.onStreamChunkReceived(newText);
                }
              });
              
              xhr.addEventListener('load', function () {
                window.onStreamChunkReceived('data: [DONE]\\n\\n');
              });
            }
            return originalSend.apply(this, [body]);
          };

          // 3. Intercept EventSource
          const originalEventSource = window.EventSource;
          if (originalEventSource) {
            window.EventSource = function (url, config) {
              const es = new originalEventSource(url, config);
              es.addEventListener('message', (e) => {
                window.onStreamChunkReceived('data: ' + e.data + '\\n\\n');
              });
              es.addEventListener('error', (e) => {
                if (es.readyState === 2) {
                  window.onStreamChunkReceived('data: [DONE]\\n\\n');
                }
              });
              return es;
            };
            window.EventSource.prototype = originalEventSource.prototype;
          }
        })()`);
      }

      const normalizeContent = (content: any): string => {
        if (typeof content === 'string') return content;
        if (Array.isArray(content)) {
          return content
            .map((part: any) => (part && typeof part === 'object' && 'text' in part && typeof part.text === 'string') ? part.text : '')
            .join('\n');
        }
        return '';
      };

      const messages = request.messages;
      const latestMsg = messages[messages.length - 1];
      const latestContent = normalizeContent(latestMsg.content);

      let isContinuation = false;
      if (this.lastMessages && messages.length > this.lastMessages.length) {
        let match = true;
        for (let i = 0; i < this.lastMessages.length; i++) {
          if (messages[i].role !== this.lastMessages[i].role || 
              normalizeContent(messages[i].content) !== normalizeContent(this.lastMessages[i].content)) {
            match = false;
            break;
          }
        }
        if (match) {
          isContinuation = true;
        }
      }

      let promptText = '';
      if (isContinuation && this.lastMessages) {
        this.logDebug('Detected continuation of active session. Reusing page context...');
        let text = '';
        for (let i = this.lastMessages.length; i < messages.length; i++) {
          const msg = messages[i];
          if (msg.role === 'assistant') continue; // Skip assistant's own messages as they are already on the page
          const roleName = msg.role.toUpperCase();
          const content = normalizeContent(msg.content);
          if (content) {
            text += `=== ${roleName} ===\n${content}\n\n`;
          }
        }
        promptText = text.trim();
        if (!promptText) {
          promptText = latestContent;
        }
      } else {
        this.logDebug(`New session/context mismatch. Navigating to ${DEEPSEEK_CONFIG.WEB_URL}...`);
        await page.goto(DEEPSEEK_CONFIG.WEB_URL, { waitUntil: 'load' });
        
        promptText = this.getFlattenedPrompt(messages);
      }

      // Cache this message state
      this.lastMessages = messages;

      // Focus textarea
      this.logDebug('Waiting for textarea selector to be visible...');
      await page.waitForSelector(DEEPSEEK_CONFIG.TEXTAREA_SELECTOR, { state: 'visible', timeout: 20000 });

      // Debug: print textareas found on the page
      try {
        const textareas = await page.locator(DEEPSEEK_CONFIG.TEXTAREA_SELECTOR).all();
        this.logDebug(`Found ${textareas.length} matching textarea(s) on the page.`);
        for (let i = 0; i < textareas.length; i++) {
          const id = await textareas[i].getAttribute('id');
          const placeholder = await textareas[i].getAttribute('placeholder');
          const isVisible = await textareas[i].isVisible();
          const isEnabled = await textareas[i].isEnabled();
          this.logDebug(`  - Textarea [${i}]: id="${id}", placeholder="${placeholder}", visible=${isVisible}, enabled=${isEnabled}`);
        }
      } catch (debugErr: any) {
        this.logDebug(`Failed to query textareas: ${debugErr.message}`);
      }

      // Debug: print all iframes (to check for Cloudflare/CAPTCHA challenges)
      try {
        const iframes = await page.locator('iframe').all();
        this.logDebug(`Found ${iframes.length} iframe(s) on the page.`);
        for (let i = 0; i < iframes.length; i++) {
          const name = await iframes[i].getAttribute('name');
          const src = await iframes[i].getAttribute('src');
          const id = await iframes[i].getAttribute('id');
          this.logDebug(`  - Iframe [${i}]: id="${id}", name="${name}", src="${src}"`);
        }
      } catch (debugErr: any) {
        this.logDebug(`Failed to query iframes: ${debugErr.message}`);
      }

      // Debug: print element at center of viewport to check for blocking overlays
      try {
        const overlayInfo = await page.evaluate(() => {
          const doc = window.document;
          const el = doc.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2);
          if (!el) return 'None';
          let path = [];
          let current: any = el;
          while (current && current !== doc.body) {
            let desc = current.tagName.toLowerCase();
            if (current.id) desc += `#${current.id}`;
            if (current.className) desc += `.${Array.from(current.classList).join('.')}`;
            path.push(desc);
            current = current.parentElement;
          }
          return {
            element: el.tagName,
            id: el.id,
            className: el.className,
            html: el.outerHTML.substring(0, 300),
            path: path.reverse().join(' > ')
          };
        });
        this.logDebug(`Center element: ${JSON.stringify(overlayInfo, null, 2)}`);
      } catch (debugErr: any) {
        this.logDebug(`Failed to evaluate center element: ${debugErr.message}`);
      }

      const settleDelay = isContinuation ? 1000 : 2500;
      this.logDebug(`Waiting ${settleDelay}ms for page hydration/settle...`);
      await page.waitForTimeout(settleDelay);

      this.logDebug('Clicking the main textarea...');
      await page.click(DEEPSEEK_CONFIG.TEXTAREA_SELECTOR);

      // Get initial bubble count of previous assistant messages to prevent reading old context
      const bubbleSelector = '.ds-assistant-message-main-content, .ds-markdown.ds-assistant-message-main-content';
      const initialBubbleCount = await page.locator(bubbleSelector).count();
      this.logDebug(`Initial bubble count: ${initialBubbleCount}`);



      const valBefore = await page.locator(DEEPSEEK_CONFIG.TEXTAREA_SELECTOR).first().inputValue().catch(() => '');
      this.logDebug(`Textarea value before typing/filling: "${valBefore}"`);

      // Focus and use React-compliant value injection to guarantee state synchronization without freezing on large text
      this.logDebug(`Focusing textarea and injecting prompt (${promptText.length} chars)...`);
      await page.locator(DEEPSEEK_CONFIG.TEXTAREA_SELECTOR).first().focus();
      await page.evaluate(({ selector, text }) => {
        const doc = (globalThis as any).document;
        const textarea = doc.querySelector(selector);
        if (textarea) {
          try {
            // Bypass React/Vue value tracker overrides
            const nativeSetter = Object.getOwnPropertyDescriptor((globalThis as any).HTMLTextAreaElement.prototype, 'value')?.set;
            if (nativeSetter) {
              nativeSetter.call(textarea, text);
            } else {
              textarea.value = text;
            }
            // Dispatch input and change events to trigger React/Vue binding listeners
            textarea.dispatchEvent(new (globalThis as any).Event('input', { bubbles: true }));
            textarea.dispatchEvent(new (globalThis as any).Event('change', { bubbles: true }));
          } catch (e) {
            textarea.value = text;
            textarea.dispatchEvent(new (globalThis as any).Event('input', { bubbles: true }));
          }
        }
      }, { selector: DEEPSEEK_CONFIG.TEXTAREA_SELECTOR, text: promptText });
      
      // Wait for framework state to process the injected value
      await page.waitForTimeout(500);

      const valAfter = await page.locator(DEEPSEEK_CONFIG.TEXTAREA_SELECTOR).first().inputValue().catch(() => '');
      this.logDebug(`Textarea value after typing/filling: "${valAfter}"`);

      if (signal?.aborted) throw new Error('Task aborted');

      // Wait for the Send button to lose the "disabled" class, meaning React state has synchronized
      let sendBtn = page.locator(DEEPSEEK_CONFIG.SEND_BUTTON_SELECTOR);
      try {
        await page.waitForFunction((selector) => {
          const doc = (globalThis as any).document;
          const btns = doc.querySelectorAll(selector);
          for (let i = btns.length - 1; i >= 0; i--) {
            const btn = btns[i];
            const rect = btn.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0) {
              return !btn.className.includes('disabled');
            }
          }
          return false;
        }, DEEPSEEK_CONFIG.SEND_BUTTON_SELECTOR, { timeout: 5000 });
        this.logDebug('Send button is now enabled (disabled class removed).');
      } catch (e) {
        this.logDebug('Send button did not lose "disabled" class in 5 seconds. React state might still be syncing.');
      }

      // Click send / press Enter
      this.logDebug('Submitting prompt...');

      // Debug: print send button info
      try {
        const sendBtns = await page.locator(DEEPSEEK_CONFIG.SEND_BUTTON_SELECTOR).all();
        this.logDebug(`Found ${sendBtns.length} matching send buttons.`);
        for (let i = 0; i < sendBtns.length; i++) {
          const isVisible = await sendBtns[i].isVisible();
          const isEnabled = await sendBtns[i].isEnabled();
          const className = await sendBtns[i].getAttribute('class');
          const role = await sendBtns[i].getAttribute('role');
          this.logDebug(`  - Send Button [${i}]: visible=${isVisible}, enabled=${isEnabled}, class="${className}", role="${role}"`);
        }
      } catch (debugErr: any) {
        this.logDebug(`Failed to query send button: ${debugErr.message}`);
      }

      const btnCount = await sendBtn.count();
      let clicked = false;
      if (btnCount > 0) {
        for (let i = btnCount - 1; i >= 0; i--) {
          const btn = sendBtn.nth(i);
          const className = (await btn.getAttribute('class')) || '';
          const isClassDisabled = className.includes('disabled');
          if (await btn.isVisible() && !isClassDisabled) {
            this.logDebug(`Clicking visible send button at index ${i}...`);
            await btn.click({ force: true }).catch(() => {});
            // Also dispatch native click to be absolutely sure the React handler fires!
            await btn.evaluate(el => (el as any).click()).catch(() => {});
            clicked = true;
            break;
          }
        }
      }
      if (!clicked) {
        this.logDebug('Send button not found or disabled, pressing Enter instead...');
        await page.keyboard.press('Enter');
      }

      // Wait for output generation to complete
      if (request.stream && onChunk) {
        const start = Date.now();
        const timeout = 120000; // 120s max generation timeout (increased from 60s)
        let lastTextTime = Date.now();
        let lastNetworkCheckLength = 0;

        while (!this.currentStreamFinished && (Date.now() - start) < timeout) {
          if (signal?.aborted) throw new Error('Task aborted');

          if (this.currentNetworkActive) {
            // Network interceptor is receiving data — let it handle streaming.
            // But add a staleness check: if accumulated text hasn't grown in 15s
            // despite network being "active", the interceptor may be stale.
            if (this.currentAccumulatedText.length > lastNetworkCheckLength) {
              lastNetworkCheckLength = this.currentAccumulatedText.length;
              lastTextTime = Date.now();
            }
            
            if (this.currentAccumulatedText.length > 0 && (Date.now() - lastTextTime) > 15000) {
              this.logDebug('Network interceptor stale (no new text for 15s). Falling through to DOM polling.');
              this.currentNetworkActive = false;
              // Don't break — fall through to DOM polling below
            } else {
              await new Promise(r => setTimeout(r, 300));
              continue;
            }
          }

          // DOM Polling Fallback: Check if message bubble has content and stream the delta
          try {
            const bubbles = page.locator(bubbleSelector);
            const count = await bubbles.count();
            
            // Only read bubbles that were created AFTER we submitted the prompt
            if (count > initialBubbleCount) {
              const lastBubble = bubbles.nth(count - 1);
              const currentText = (await lastBubble.textContent()) || '';
              
              // Skip user prompt bubbles if they match promptText
              if (currentText.trim() !== promptText.trim()) {
                if (currentText.length > this.currentAccumulatedText.length) {
                  const delta = currentText.substring(this.currentAccumulatedText.length);
                  this.currentAccumulatedText = currentText;
                  
                  if (this.currentOnChunk) {
                    this.currentOnChunk({
                      id: completionId,
                      object: 'chat.completion.chunk',
                      created: Math.floor(Date.now() / 1000),
                      model: request.model,
                      choices: [{
                        index: 0,
                        delta: { role: 'assistant', content: delta },
                        finish_reason: null
                      }]
                    });
                  }
                  
                  lastTextTime = Date.now();
                }
              }
            }
          } catch (e) {
            // Ignore temporary DOM selection errors
          }

          if (this.currentStreamFinished) break;

          // If text has stopped growing for 8 seconds and we have text, assume generation completed
          if (this.currentAccumulatedText.length > 0 && (Date.now() - lastTextTime) > 8000) {
            this.logDebug('Text has not grown for 8 seconds. Assuming generation completed.');
            break;
          }

          await new Promise(r => setTimeout(r, 300));
        }

        if ((Date.now() - start) >= timeout) {
          this.logDebug('WARNING: Stream generation reached maximum timeout.');
          try {
            const fs = require('fs');
            const path = require('path');
            const scratchDir = path.join(process.cwd(), 'scratch');
            if (!fs.existsSync(scratchDir)) {
              fs.mkdirSync(scratchDir, { recursive: true });
            }
            await page.screenshot({ path: path.join(scratchDir, 'timeout_screenshot.png') });
            const html = await page.content();
            fs.writeFileSync(path.join(scratchDir, 'timeout_page.html'), html, 'utf8');
            this.logDebug(`Saved debug screenshot and HTML source to scratch/ directory.`);
          } catch (screenshotErr: any) {
            this.logDebug(`Failed to save debug screenshot: ${screenshotErr.message}`);
          }
        }

        // Capture final accumulated text from the shared state
        const finalText = this.currentAccumulatedText;

        // Send final chunk
        onChunk({
          id: completionId,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: request.model,
          choices: [{
            index: 0,
            delta: {},
            finish_reason: 'stop'
          }]
        });

        return {
          id: completionId,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: request.model,
          choices: [{
            index: 0,
            message: { role: 'assistant', content: finalText },
            finish_reason: 'stop'
          }]
        };
      } else {
        // Non-streaming fallback: we poll DOM text of the latest assistant bubble
        this.logDebug('Non-streaming mode: polling DOM text...');
        
        // Wait until generation stops (e.g. stop button turns back into submit/send button)
        await page.waitForTimeout(5000); // initial generation wait
        
        const bubbleSelector = '.ds-markdown, .message-content, [class*="message-content"]';
        await page.waitForSelector(bubbleSelector, { timeout: 20000 });
        
        // Grab text from last bubble
        const bubbles = page.locator(bubbleSelector);
        const count = await bubbles.count();
        const content = await bubbles.nth(count - 1).textContent() || '';

        return {
          id: completionId,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: request.model,
          choices: [{
            index: 0,
            message: { role: 'assistant', content: content.trim() },
            finish_reason: 'stop'
          }]
        };
      }
    } catch (err: any) {
      this.logDebug(`ERROR: Stealth execution failed: ${err.message}`);
      this.logDebug(err.stack || '');
      if (this.page) {
        try {
          const path = require('path');
          const scratchDir = path.join(process.cwd(), 'scratch');
          const screenshotPath = path.join(scratchDir, 'layer2_error.png');
          await this.page.screenshot({ path: screenshotPath });
          this.logDebug(`Saved failure screenshot to: ${screenshotPath}`);
        } catch (screenshotErr: any) {
          this.logDebug(`Failed to save screenshot: ${screenshotErr.message}`);
        }
      }
      this.logDebug('Cleaning up browser context due to failure...');
      await this.cleanupBrowser();
      throw err;
    } finally {
      // Keep browser, context, and page alive for subsequent request sessions
    }
  }

  private static extractWebDelta(data: any): string {
    if (!data) return '';

    // Format 1: data.v is a simple string (legacy incremental delta)
    if (typeof data.v === 'string') {
      if (data.v === 'FINISHED' || data.v === 'STOP') {
        return '';
      }
      return data.v;
    }

    // Format 2: Batch fragments — data.p === 'response/fragments', data.o === 'BATCH'
    if (data.p === 'response/fragments' && data.o === 'BATCH' && Array.isArray(data.v)) {
      let text = '';
      for (const batchItem of data.v) {
        if (batchItem.o === 'APPEND' && Array.isArray(batchItem.v)) {
          for (const fragment of batchItem.v) {
            if (fragment.type === 'RESPONSE' && typeof fragment.content === 'string') {
              text += fragment.content;
            }
          }
        }
      }
      return text;
    }

    // Format 3: Incremental path-based delta — data.p includes 'fragments' and 'content'
    if (data.p && data.p.includes('fragments') && data.p.includes('content') && typeof data.v === 'string') {
      return data.v;
    }

    // Format 4 (NEW - July 2025): Full response snapshot — data.v is an object with response.fragments[]
    // Each event contains the FULL accumulated text, not a delta. We diff against
    // the last snapshot to extract only the new characters.
    // Example: {"v":{"response":{"fragments":[{"id":2,"type":"RESPONSE","content":"<read_file>"}]}}}
    if (data.v && typeof data.v === 'object') {
      const response = data.v.response || data.v;
      if (response && Array.isArray(response.fragments)) {
        let fullText = '';
        for (const fragment of response.fragments) {
          if (typeof fragment.content === 'string') {
            fullText += fragment.content;
          }
        }
        // Diff: only return new characters since last snapshot
        if (fullText.length > Layer2Stealth.lastSnapshotText.length) {
          const delta = fullText.substring(Layer2Stealth.lastSnapshotText.length);
          Layer2Stealth.lastSnapshotText = fullText;
          return delta;
        }
        // Snapshot hasn't grown — nothing new to emit
        Layer2Stealth.lastSnapshotText = fullText;
        return '';
      }
    }

    return '';
  }
}
