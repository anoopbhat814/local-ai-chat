import { ChatCompletionRequest, ChatCompletionResponse, ChatCompletionChunk } from '../domain/chat.domain';

export interface IResponder {
  id: string; // e.g. 'deepseek'
  supportedModels: string[]; // e.g. ['deepseek-chat', 'deepseek-reasoner']
  respond(
    request: ChatCompletionRequest,
    onChunk?: (chunk: ChatCompletionChunk) => void,
    signal?: AbortSignal
  ): Promise<ChatCompletionResponse>;
}
