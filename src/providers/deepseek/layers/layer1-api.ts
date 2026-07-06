import axios from 'axios';
import fs from 'fs';
import { IncomingMessage } from 'http';
import { ChatCompletionRequest, ChatCompletionResponse, ChatCompletionChunk } from '../../../core/domain/chat.domain';
import { DEEPSEEK_CONFIG } from '../config';

export class Layer1API {
  /**
   * Executes Layer 1 API calls (1.A Docker Bridge or 1.B Auth Token Snatching)
   */
  public static async execute(
    request: ChatCompletionRequest,
    onChunk?: (chunk: ChatCompletionChunk) => void,
    signal?: AbortSignal
  ): Promise<ChatCompletionResponse> {
    console.log('[Layer 1] Initiating network layer...');
    
    // Sub-Method 1.A: Local Community Docker Bridge (free-api service)
    try {
      return await this.executeDockerBridge(request, onChunk, signal);
    } catch (err: any) {
      console.warn(`[Layer 1] Sub-Method 1.A (Docker Bridge) failed: ${err.message}. Cascading to 1.B...`);
    }

    // Sub-Method 1.B: Headless Session Token Snatching & Native API Request
    try {
      return await this.executeNativeApiRequest(request, onChunk, signal);
    } catch (err: any) {
      console.warn(`[Layer 1] Sub-Method 1.B (Native API) failed: ${err.message}`);
    }

    throw new Error('Layer 1 execution exhausted.');
  }

  /**
   * Sub-Method 1.A: Forward request to the local community docker api bridge
   */
  private static async executeDockerBridge(
    request: ChatCompletionRequest,
    onChunk?: (chunk: ChatCompletionChunk) => void,
    signal?: AbortSignal
  ): Promise<ChatCompletionResponse> {
    const url = `${DEEPSEEK_CONFIG.DOCKER_BRIDGE_URL}/chat/completions`;
    console.log(`[Layer 1.A] Attempting connection to Docker Bridge: ${url}`);

    const response = await axios.post(url, request, {
      headers: {
        'Content-Type': 'application/json',
      },
      responseType: request.stream ? 'stream' : 'json',
      signal,
      timeout: 5000 // 5 seconds timeout to fail fast if container is not running
    });

    if (request.stream && onChunk) {
      return new Promise<ChatCompletionResponse>((resolve, reject) => {
        const stream = response.data as IncomingMessage;
        let fullContent = '';
        let lastChunkId = '';

        stream.on('data', (buffer: Buffer) => {
          console.log('[Layer 1.A] Raw Stream Chunk:', buffer.toString('utf8'));
          if (signal?.aborted) {
            stream.destroy();
            reject(new Error('Task aborted'));
            return;
          }

          const lines = buffer.toString('utf8').split('\n');
          for (const line of lines) {
            const cleanLine = line.trim();
            if (!cleanLine || !cleanLine.startsWith('data: ')) continue;
            
            const dataStr = cleanLine.substring(6);
            if (dataStr === '[DONE]') continue;

            try {
              const chunk = JSON.parse(dataStr) as ChatCompletionChunk;
              lastChunkId = chunk.id;
              const content = chunk.choices[0]?.delta?.content || '';
              fullContent += content;
              onChunk(chunk);
            } catch (e) {
              // Ignore lines that are not valid JSON chunks
            }
          }
        });

        stream.on('end', () => {
          resolve({
            id: lastChunkId || 'chatcmpl-bridge',
            object: 'chat.completion',
            created: Math.floor(Date.now() / 1000),
            model: request.model,
            choices: [{
              index: 0,
              message: { role: 'assistant', content: fullContent },
              finish_reason: 'stop'
            }]
          });
        });

        stream.on('error', (err) => reject(err));
      });
    } else {
      return response.data as ChatCompletionResponse;
    }
  }

  /**
   * Sub-Method 1.B: Send native API request directly to DeepSeek's backend using snatched cookies
   */
  private static async executeNativeApiRequest(
    request: ChatCompletionRequest,
    onChunk?: (chunk: ChatCompletionChunk) => void,
    signal?: AbortSignal
  ): Promise<ChatCompletionResponse> {
    console.log('[Layer 1.B] Attempting direct request with snatched auth state...');

    if (!fs.existsSync(DEEPSEEK_CONFIG.AUTH_STATE_FILE)) {
      throw new Error(`Auth state file not found at: ${DEEPSEEK_CONFIG.AUTH_STATE_FILE}`);
    }

    const authState = JSON.parse(fs.readFileSync(DEEPSEEK_CONFIG.AUTH_STATE_FILE, 'utf8'));
    const cookies = authState.cookies || [];
    
    // Convert playwright style cookies to HTTP header string
    const cookieHeader = cookies.map((c: any) => `${c.name}=${c.value}`).join('; ');
    
    // Find auth token in localStorage if available
    let token = '';
    const localStorageList = authState.localStorage || [];
    const tokenItem = localStorageList.find((item: any) => item.name.includes('token') || item.name.includes('jwt'));
    if (tokenItem) {
      token = tokenItem.value;
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      'Cookie': cookieHeader
    };

    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    console.log(`[Layer 1.B] Sending native API POST to ${DEEPSEEK_CONFIG.WEB_API_URL}`);

    // Since we don't have actual knowledge of the official private endpoints schema,
    // we make a best-effort POST. If it returns 401/403/404, we naturally fail and fall back to Layer 2.
    const response = await axios.post(DEEPSEEK_CONFIG.WEB_API_URL, request, {
      headers,
      signal,
      timeout: 6000
    });

    console.log('[Layer 1.B] Response Status:', response.status);
    console.log('[Layer 1.B] Response Data Preview:', JSON.stringify(response.data).substring(0, 200));

    // Validate that the response is actually JSON and not an HTML redirect page
    const contentType = response.headers['content-type'] || '';
    if (!contentType.includes('application/json')) {
      throw new Error(`Invalid response content-type: ${contentType}. Expected application/json.`);
    }

    return response.data as ChatCompletionResponse;
  }
}
