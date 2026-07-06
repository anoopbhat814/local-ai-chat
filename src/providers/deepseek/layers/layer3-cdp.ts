import { chromium, Page } from 'playwright';
import { ChatCompletionRequest, ChatCompletionResponse, ChatCompletionChunk } from '../../../core/domain/chat.domain';
import { DEEPSEEK_CONFIG } from '../config';
import { CdpLimiter } from '../../../core/services/queue.service';
import { ENV } from '../../../core/config/env.config';

declare const window: any;

export class Layer3CDP {
  /**
   * Main entry point running inside the CdpLimiter queue (single worker lock)
   */
  public static async execute(
    request: ChatCompletionRequest,
    onChunk?: (chunk: ChatCompletionChunk) => void,
    signal?: AbortSignal
  ): Promise<ChatCompletionResponse> {
    console.log('[Layer 3] Running in CDP Concurrency Queue...');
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
    const cdpUrl = ENV.CDP_URL;
    console.log(`[Layer 3] Connecting to Retail Chrome debugging port: ${cdpUrl}`);

    let browser;
    try {
      browser = await chromium.connectOverCDP(cdpUrl);
    } catch (err: any) {
      throw new Error(`Failed to connect to Chrome remote debugging on port ${ENV.CDP_PORT}. Make sure Chrome is running with remote debugging enabled: --remote-debugging-port=${ENV.CDP_PORT}. Details: ${err.message}`);
    }

    try {
      let targetPage: Page | null = null;

      // Scan contexts and pages to find an active DeepSeek tab
      for (const context of browser.contexts()) {
        for (const p of context.pages()) {
          const url = p.url();
          // Matches domains like chat.deepseek.com or the configured WEB_URL
          if (url.includes('deepseek.com') || (ENV.DEEPSEEK_WEB_URL && url.includes(ENV.DEEPSEEK_WEB_URL))) {
            targetPage = p;
            break;
          }
        }
        if (targetPage) break;
      }

      // If no page is open, create one
      if (!targetPage) {
        console.log('[Layer 3] No active DeepSeek tab found. Opening a new tab...');
        const context = browser.contexts()[0];
        if (!context) {
          throw new Error('No active browser context found in retail Chrome.');
        }
        targetPage = await context.newPage();
        await targetPage.goto(DEEPSEEK_CONFIG.WEB_URL, { waitUntil: 'domcontentloaded' });
      } else {
        console.log('[Layer 3] Active DeepSeek page located. Bringing tab to front...');
        await targetPage.bringToFront();
      }

      const page = targetPage;
      const completionId = `chatcmpl-${Math.random().toString(36).substring(2, 15)}`;
      let accumulatedText = '';
      let streamFinished = false;
      let networkInterceptorActive = false;

      // Expose function for SSE chunk interception if streaming is requested
      if (request.stream && onChunk) {
        await page.exposeFunction('onStreamChunkReceivedCDP', (rawText: string) => {
          if (signal?.aborted) return;

          networkInterceptorActive = true;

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
              streamFinished = true;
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
                accumulatedText += deltaContent;
                onChunk({
                  id: completionId,
                  object: 'chat.completion.chunk',
                  created: Math.floor(Date.now() / 1000),
                  model: request.model,
                  choices: [{
                    index: 0,
                    delta: { role: 'assistant', content: deltaContent },
                    finish_reason: null
                  }]
                });
              }
            } catch (e) {
              // Ignore invalid JSON parsing
            }
          }
        }).catch(() => {
          // Ignore error if exposed function is already defined on page
        });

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
      console.log('[Layer 3] Waiting for prompt input textarea...');
      await page.waitForSelector(DEEPSEEK_CONFIG.TEXTAREA_SELECTOR, { timeout: 15000 });
      await page.click(DEEPSEEK_CONFIG.TEXTAREA_SELECTOR);

      // Get initial bubble count of previous assistant messages to prevent reading old context
      const bubbleSelector = '.ds-markdown, .ds-markdown--block';
      const initialBubbleCount = await page.locator(bubbleSelector).count();
      console.log(`[Layer 3] Initial bubble count: ${initialBubbleCount}`);

      // Normalize content helper (string or array of text parts)
      const normalizeContent = (content: any): string => {
        if (typeof content === 'string') return content;
        if (Array.isArray(content)) {
          return content
            .map((part: any) => (part && typeof part === 'object' && 'text' in part && typeof part.text === 'string') ? part.text : '')
            .join('\n');
        }
        return '';
      };

      // Flatten the entire messages array into a single structured transcript
      const flattenMessages = (messages: any[]): string => {
        let text = '';
        for (const msg of messages) {
          const roleName = msg.role.toUpperCase();
          const content = normalizeContent(msg.content);
          if (content) {
            text += `=== ${roleName} ===\n${content}\n\n`;
          }
        }
        text += `=== INSTRUCTION ===\nRespond to the latest USER message in the conversation history above. Follow all rules defined in the SYSTEM messages. Make sure you use the XML tags to call tools.`;
        return text;
      };

      const promptText = flattenMessages(request.messages);

      // Type the prompt mimicking physical key events
      if (promptText.length < 80) {
        for (const char of promptText) {
          if (signal?.aborted) throw new Error('Task aborted');
          await page.type(DEEPSEEK_CONFIG.TEXTAREA_SELECTOR, char, { delay: Math.random() * 25 + 10 });
        }
      } else {
        await page.fill(DEEPSEEK_CONFIG.TEXTAREA_SELECTOR, promptText);
        await page.keyboard.press(' ');
        await page.keyboard.press('Backspace');
      }

      if (signal?.aborted) throw new Error('Task aborted');

      // Click the Send Button or Press Enter
      console.log('[Layer 3] Submitting prompt...');
      const sendBtn = page.locator(DEEPSEEK_CONFIG.SEND_BUTTON_SELECTOR);
      if (await sendBtn.count() > 0 && await sendBtn.isVisible()) {
        await sendBtn.click();
      } else {
        await page.keyboard.press('Enter');
      }

      // Wait for output generation to complete
      if (request.stream && onChunk) {
        const start = Date.now();
        const timeout = 60000; // 60s max generation timeout
        let lastTextTime = Date.now();

        while (!streamFinished && (Date.now() - start) < timeout) {
          if (signal?.aborted) throw new Error('Task aborted');

          if (networkInterceptorActive) {
            // Let the network interceptor handle streaming to prevent duplication/corruption
            await new Promise(r => setTimeout(r, 300));
            continue;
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
                if (currentText.length > accumulatedText.length) {
                  const delta = currentText.substring(accumulatedText.length);
                  accumulatedText = currentText;
                  
                  onChunk({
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
                  
                  lastTextTime = Date.now();
                }
              }
            }
          } catch (e) {
            // Ignore temporary DOM selection errors
          }

          if (streamFinished) break;

          // If text has stopped growing for 5 seconds and we have text, assume generation completed
          if (accumulatedText.length > 0 && (Date.now() - lastTextTime) > 5000) {
            console.log('[Layer 3] Text has not grown for 5 seconds. Assuming generation completed.');
            break;
          }

          await new Promise(r => setTimeout(r, 300));
        }

        if ((Date.now() - start) >= timeout) {
          console.warn('[Layer 3] Stream generation reached maximum timeout.');
        }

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
            message: { role: 'assistant', content: accumulatedText },
            finish_reason: 'stop'
          }]
        };
      } else {
        console.log('[Layer 3] Non-streaming mode: polling DOM text...');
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
    } finally {
      await browser.close().catch(() => {});
    }
  }

  private static extractWebDelta(data: any): string {
    if (!data) return '';
    if (typeof data.v === 'string') {
      if (data.v === 'FINISHED' || data.v === 'STOP') {
        return '';
      }
      return data.v;
    }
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
    if (data.p && data.p.includes('fragments') && data.p.includes('content') && typeof data.v === 'string') {
      return data.v;
    }
    return '';
  }
}
