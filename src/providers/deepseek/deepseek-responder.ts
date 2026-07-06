import { BaseResponder } from '../base/base-responder';
import { ChatCompletionRequest, ChatCompletionResponse, ChatCompletionChunk } from '../../core/domain/chat.domain';
import { SystemCollapseError } from '../../core/domain/errors';
import { Layer1API } from './layers/layer1-api';
import { Layer2Stealth } from './layers/layer2-stealth';
import { Layer3CDP } from './layers/layer3-cdp';

export class DeepseekResponder extends BaseResponder {
  public id = 'deepseek';
  public supportedModels = ['deepseek-chat', 'deepseek-reasoner'];

  /**
   * Main entry point to coordinate the cascading fallback pipeline
   */
  public async respond(
    request: ChatCompletionRequest,
    onChunk?: (chunk: ChatCompletionChunk) => void,
    signal?: AbortSignal
  ): Promise<ChatCompletionResponse> {
    console.log(`[DeepSeek Responder] Received request for model: ${request.model}`);

    if (signal?.aborted) {
      throw new Error('Task aborted');
    }

    // ----------------------------------------------------
    // LAYER 1: Zero-UI Network / API Proxy
    // ----------------------------------------------------
    try {
      return await Layer1API.execute(request, onChunk, signal);
    } catch (err: any) {
      console.warn(`[DeepSeek Responder] Layer 1 failed: ${err.message}. Dropping to Layer 2...`);
    }

    if (signal?.aborted) {
      throw new Error('Task aborted');
    }

    // ----------------------------------------------------
    // LAYER 2: Headless Stealth Browser
    // ----------------------------------------------------
    try {
      return await Layer2Stealth.execute(request, onChunk, signal);
    } catch (err: any) {
      console.warn(`[DeepSeek Responder] Layer 2 failed: ${err.message}. Dropping to Layer 3...`);
    }

    if (signal?.aborted) {
      throw new Error('Task aborted');
    }

    // ----------------------------------------------------
    // LAYER 3: Remote CDP Hooking
    // ----------------------------------------------------
    try {
      return await Layer3CDP.execute(request, onChunk, signal);
    } catch (err: any) {
      console.error(`[DeepSeek Responder] Layer 3 failed: ${err.message}`);
      throw new SystemCollapseError(this.id, err.message);
    }
  }
}
