import { BaseResponder } from '../base/base-responder';
import { ChatCompletionRequest, ChatCompletionResponse, ChatCompletionChunk } from '../../core/domain/chat.domain';

export class MockResponder extends BaseResponder {
  public id = 'mock';
  public supportedModels = ['mock-chat'];

  public async respond(
    request: ChatCompletionRequest,
    onChunk?: (chunk: ChatCompletionChunk) => void,
    signal?: AbortSignal
  ): Promise<ChatCompletionResponse> {
    const id = this.generateId();
    const prompt = request.messages[request.messages.length - 1]?.content || '';
    const fullText = `[Mock Response] You asked: "${prompt}". This is a simulated response from the apex-responder mock provider to verify infrastructure contracts.`;

    if (signal?.aborted) {
      throw new Error('Task aborted');
    }

    if (request.stream && onChunk) {
      // Stream the response word by word
      const words = fullText.split(' ');
      let currentIdx = 0;

      for (const word of words) {
        if (signal?.aborted) {
          console.log('[MockResponder] Stream aborted.');
          throw new Error('Task aborted');
        }

        const delta = currentIdx === 0 ? word : ` ${word}`;
        onChunk(this.createChunk(id, request.model, delta));
        currentIdx++;
        
        // Add 100ms artificial delay between words
        await new Promise((resolve) => setTimeout(resolve, 100));
      }

      // Final stop chunk
      onChunk(this.createChunk(id, request.model, '', 'stop'));
    }

    return this.createResponse(id, request.model, fullText);
  }
}
