import { chromium, Page } from 'playwright';
import { ChatCompletionRequest, ChatCompletionResponse, ChatCompletionChunk } from '../../../core/domain/chat.domain';
import { DEEPSEEK_CONFIG } from '../config';
import { CdpLimiter } from '../../../core/services/queue.service';
import { ENV } from '../../../core/config/env.config';

declare const window: any;

export class Layer3CDP {
  // ─── Shared mutable state for stream interception ───────────────────
  // These are class-level so the exposeFunction closure (bound once per page
  // lifetime) always reads/writes the *current* turn's state.
  private static currentOnChunk: ((chunk: ChatCompletionChunk) => void) | null = null;
  private static currentAccumulatedText = '';
  private static currentStreamFinished = false;
  private static currentNetworkActive = false;
  private static currentCompletionId = '';
  private static currentModel = '';
  private static currentSignal: AbortSignal | null = null;
  private static lastSnapshotText = '';

  private static logDebug(message: string) {
    const logMsg = `[Layer 3 Debug] [${new Date().toISOString()}] ${message}`;
    console.log(logMsg);
    try {
      const fs = require('fs');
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
   * Main entry point running inside the CdpLimiter queue (single worker lock)
   */
  public static async execute(
    request: ChatCompletionRequest,
    onChunk?: (chunk: ChatCompletionChunk) => void,
    signal?: AbortSignal
  ): Promise<ChatCompletionResponse> {
    this.logDebug('Running in CDP Concurrency Queue...');
    return CdpLimiter.run(
      () => this.runCdpWorker(request, onChunk, signal),
      ENV.QUEUE_TIMEOUT_MS
    );
  }

  /**
   * Internal CDP browser runner
   */
  private static async runCdpWorker(
    request: ChatCompletionRequest,
    onChunk?: (chunk: ChatCompletionChunk) => void,
    signal?: AbortSignal
  ): Promise<ChatCompletionResponse> {
    // Section the debug log for CDP fallback
    try {
      const fs = require('fs');
      const path = require('path');
      const scratchDir = path.join(process.cwd(), 'scratch');
      if (!fs.existsSync(scratchDir)) {
        fs.mkdirSync(scratchDir, { recursive: true });
      }
      fs.appendFileSync(
        path.join(scratchDir, 'automation_debug.log'),
        `=================== FALLBACK TO CDP: ${new Date().toISOString()} ===================\n`,
        'utf8'
      );
    } catch (e) {}

    const cdpUrl = ENV.CDP_URL;
    this.logDebug(`Connecting to Retail Chrome debugging port: ${cdpUrl}`);

    let browser;
    try {
      browser = await chromium.connectOverCDP(cdpUrl);
    } catch (err: any) {
      throw new Error(`Failed to connect to Chrome remote debugging on port ${ENV.CDP_PORT}. Make sure Chrome is running with remote debugging enabled: --remote-debugging-port=${ENV.CDP_PORT}. Details: ${err.message}`);
    }

    let page: Page | null = null;
    try {
      let targetPage: Page | null = null;

      // Scan contexts and pages to find an active DeepSeek tab
      for (const context of browser.contexts()) {
        for (const p of context.pages()) {
          const url = p.url();
          // Matches domains like chat.deepseek.com or the configured WEB_URL
          if (url.includes('deepseek.com') || (DEEPSEEK_CONFIG.WEB_URL && url.includes(DEEPSEEK_CONFIG.WEB_URL))) {
            targetPage = p;
            break;
          }
        }
        if (targetPage) break;
      }

      let isNewPage = false;
      // If no page is open, create one
      if (!targetPage) {
        this.logDebug('No active DeepSeek tab found. Opening a new tab...');
        const context = browser.contexts()[0];
        if (!context) {
          throw new Error('No active browser context found in retail Chrome.');
        }
        targetPage = await context.newPage();
        await targetPage.goto(DEEPSEEK_CONFIG.WEB_URL, { waitUntil: 'load' });
        isNewPage = true;
      } else {
        this.logDebug('Active DeepSeek page located. Bringing tab to front...');
        await targetPage.bringToFront();
      }

      page = targetPage;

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

      // Expose function for SSE chunk interception if streaming is requested
      if (request.stream && onChunk) {
        // exposeFunction binds once per page lifetime. The callback references
        // static class fields so subsequent turns just update those fields.
        try {
          await page.exposeFunction('onStreamChunkReceivedCDP', (rawText: string) => {
            if (Layer3CDP.currentSignal?.aborted) return;

            Layer3CDP.currentNetworkActive = true;

            // Print the raw browser SSE chunks in the backend console in real-time
            if (rawText.trim()) {
              console.log('[DeepSeek Web EventStream (CDP)]\n' + rawText.trim());
            }

            const lines = rawText.split('\n');
            for (const line of lines) {
              const cleanLine = line.trim();
              if (!cleanLine || !cleanLine.startsWith('data: ')) continue;

              const jsonStr = cleanLine.substring(6);
              if (jsonStr === '[DONE]') {
                Layer3CDP.currentStreamFinished = true;
                continue;
              }

              try {
                const data = JSON.parse(jsonStr);
                let deltaContent = data.choices?.[0]?.delta?.content || '';
                
                // Fallback to raw DeepSeek web payload extraction
                if (!deltaContent) {
                  deltaContent = Layer3CDP.extractWebDelta(data);
                }

                if (deltaContent) {
                  Layer3CDP.currentAccumulatedText += deltaContent;
                  if (Layer3CDP.currentOnChunk) {
                    Layer3CDP.currentOnChunk({
                      id: Layer3CDP.currentCompletionId,
                      object: 'chat.completion.chunk',
                      created: Math.floor(Date.now() / 1000),
                      model: Layer3CDP.currentModel,
                      choices: [{
                        index: 0,
                        delta: { role: 'assistant', content: deltaContent },
                        finish_reason: null
                      }]
                    });
                  }
                }
              } catch (e) {
                // Ignore invalid JSON parsing
              }
            }
          });
          this.logDebug('Successfully bound onStreamChunkReceivedCDP via exposeFunction.');
        } catch (e: any) {
          // Function might already be exposed on this page from a previous CDP connection
          this.logDebug(`exposeFunction for onStreamChunkReceivedCDP skipped (may already be bound): ${e.message}`);
        }

        // Inject runtime monkeypatch to intercept fetch, XMLHttpRequest, and EventSource calls on the active page
        await page.evaluate(`(() => {
          if (window.__fetchCDPMonkeypatched) return;
          window.__fetchCDPMonkeypatched = true;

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
                      window.onStreamChunkReceivedCDP('data: [DONE]\\n\\n');
                      break;
                    }
                    const text = decoder.decode(value);
                    window.onStreamChunkReceivedCDP(text);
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
                  window.onStreamChunkReceivedCDP(newText);
                }
              });
              
              xhr.addEventListener('load', function () {
                window.onStreamChunkReceivedCDP('data: [DONE]\\n\\n');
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
                window.onStreamChunkReceivedCDP('data: ' + e.data + '\\n\\n');
              });
              es.addEventListener('error', (e) => {
                if (es.readyState === 2) {
                  window.onStreamChunkReceivedCDP('data: [DONE]\\n\\n');
                }
              });
              return es;
            };
            window.EventSource.prototype = originalEventSource.prototype;
          }
        })()`);
      }

      // Interact with page element
      this.logDebug('Waiting for prompt input textarea to be visible...');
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

      const settleDelay = isNewPage ? 2500 : 1000;
      this.logDebug(`Waiting ${settleDelay}ms for page state to settle...`);
      await page.waitForTimeout(settleDelay);

      this.logDebug('Clicking the main textarea...');
      await page.click(DEEPSEEK_CONFIG.TEXTAREA_SELECTOR);

      // Get initial bubble count of previous assistant messages to prevent reading old context
      const bubbleSelector = '.ds-markdown, .ds-markdown--block';
      const initialBubbleCount = await page.locator(bubbleSelector).count();
      this.logDebug(`Initial bubble count: ${initialBubbleCount}`);

      const promptText = Layer3CDP.getFlattenedPrompt(request.messages);

      const valBefore = await page.locator(DEEPSEEK_CONFIG.TEXTAREA_SELECTOR).first().inputValue().catch(() => '');
      this.logDebug(`Textarea value before typing/filling: "${valBefore}"`);

      // Type the prompt mimicking physical key events
      if (promptText.length < 80) {
        this.logDebug(`Typing prompt (${promptText.length} chars) with human simulation...`);
        for (const char of promptText) {
          if (signal?.aborted) throw new Error('Task aborted');
          await page.type(DEEPSEEK_CONFIG.TEXTAREA_SELECTOR, char, { delay: Math.random() * 25 + 10 });
        }
      } else {
        this.logDebug(`Filling prompt (${promptText.length} chars) directly...`);
        await page.fill(DEEPSEEK_CONFIG.TEXTAREA_SELECTOR, promptText);
        this.logDebug('Pressing Space and Backspace to trigger framework listeners...');
        await page.keyboard.press(' ');
        await page.keyboard.press('Backspace');
      }

      const valAfter = await page.locator(DEEPSEEK_CONFIG.TEXTAREA_SELECTOR).first().inputValue().catch(() => '');
      this.logDebug(`Textarea value after typing/filling: "${valAfter}"`);

      if (signal?.aborted) throw new Error('Task aborted');

      // Click the Send Button or Press Enter
      this.logDebug('Submitting prompt...');

      // Debug: print send button info
      try {
        const sendBtns = await page.locator(DEEPSEEK_CONFIG.SEND_BUTTON_SELECTOR).all();
        this.logDebug(`Found ${sendBtns.length} matching send buttons.`);
        for (let i = 0; i < sendBtns.length; i++) {
          const isVisible = await sendBtns[i].isVisible();
          const isEnabled = await sendBtns[i].isEnabled();
          const role = await sendBtns[i].getAttribute('role');
          const type = await sendBtns[i].getAttribute('type');
          const label = await sendBtns[i].getAttribute('aria-label');
          this.logDebug(`  - Send Button [${i}]: visible=${isVisible}, enabled=${isEnabled}, role="${role}", type="${type}", aria-label="${label}"`);
        }
      } catch (debugErr: any) {
        this.logDebug(`Failed to query send button: ${debugErr.message}`);
      }

      const sendBtn = page.locator(DEEPSEEK_CONFIG.SEND_BUTTON_SELECTOR);
      if (await sendBtn.count() > 0 && await sendBtn.first().isVisible()) {
        this.logDebug('Clicking the first visible send button...');
        await sendBtn.first().click();
      } else {
        this.logDebug('Send button not found or not visible, pressing Enter instead...');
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
        this.logDebug('Non-streaming mode: polling DOM text...');
        await page.waitForTimeout(5000); // initial generation wait
        
        const bubbleSelector = '.ds-markdown, .message-content, [class*="message-content"]';
        await page.waitForSelector(bubbleSelector, { timeout: 20000 });
        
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
      this.logDebug(`ERROR: CDP execution failed: ${err.message}`);
      this.logDebug(err.stack || '');
      if (page) {
        try {
          const path = require('path');
          const fs = require('fs');
          const scratchDir = path.join(process.cwd(), 'scratch');
          if (!fs.existsSync(scratchDir)) {
            fs.mkdirSync(scratchDir, { recursive: true });
          }
          const screenshotPath = path.join(scratchDir, 'layer3_error.png');
          await page.screenshot({ path: screenshotPath });
          this.logDebug(`Saved failure screenshot to: ${screenshotPath}`);
        } catch (screenshotErr: any) {
          this.logDebug(`Failed to save screenshot: ${screenshotErr.message}`);
        }
      }
      throw err;
    } finally {
      await browser.close().catch(() => {});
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
        if (fullText.length > Layer3CDP.lastSnapshotText.length) {
          const delta = fullText.substring(Layer3CDP.lastSnapshotText.length);
          Layer3CDP.lastSnapshotText = fullText;
          return delta;
        }
        // Snapshot hasn't grown — nothing new to emit
        Layer3CDP.lastSnapshotText = fullText;
        return '';
      }
    }

    return '';
  }
}
