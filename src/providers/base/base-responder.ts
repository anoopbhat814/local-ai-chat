import { IResponder } from '../../core/interfaces/responder.interface';
import { ChatCompletionRequest, ChatCompletionResponse, ChatCompletionChunk } from '../../core/domain/chat.domain';

export abstract class BaseResponder implements IResponder {
  public abstract id: string;
  public abstract supportedModels: string[];

  public abstract respond(
    request: ChatCompletionRequest,
    onChunk?: (chunk: ChatCompletionChunk) => void,
    signal?: AbortSignal
  ): Promise<ChatCompletionResponse>;

  /**
   * Helper to generate a random OpenAI-style completion ID.
   */
  protected generateId(prefix: string = 'chatcmpl'): string {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let suffix = '';
    for (let i = 0; i < 29; i++) {
      suffix += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return `${prefix}-${suffix}`;
  }

  /**
   * Helper to construct a standard ChatCompletionResponse payload.
   */
  protected createResponse(
    id: string,
    model: string,
    content: string,
    finishReason: 'stop' | 'length' | 'content_filter' | null = 'stop'
  ): ChatCompletionResponse {
    return {
      id,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content
          },
          finish_reason: finishReason
        }
      ]
    };
  }

  /**
   * Helper to construct a standard ChatCompletionChunk streaming payload.
   */
  protected createChunk(
    id: string,
    model: string,
    content: string,
    finishReason: 'stop' | 'length' | null = null
  ): ChatCompletionChunk {
    return {
      id,
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [
        {
          index: 0,
          delta: content ? { role: 'assistant', content } : {},
          finish_reason: finishReason
        }
      ]
    };
  }
}
