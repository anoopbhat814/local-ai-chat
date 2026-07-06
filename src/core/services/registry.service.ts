import { IResponder } from '../interfaces/responder.interface';
import { ProviderNotFoundError } from '../domain/errors';

export class RegistryService {
  private static responders = new Map<string, IResponder>();

  /**
   * Registers a responder implementation for its supported models.
   */
  public static register(responder: IResponder): void {
    for (const model of responder.supportedModels) {
      this.responders.set(model, responder);
      console.log(`[Registry] Registered model '${model}' mapping to provider '${responder.id}'`);
    }
  }

  /**
   * Resolves a responder based on the requested model name.
   */
  public static getResponder(model: string): IResponder {
    const responder = this.responders.get(model);
    if (!responder) {
      throw new ProviderNotFoundError(model);
    }
    return responder;
  }

  /**
   * Clears registry entries (primarily for testing).
   */
  public static clear(): void {
    this.responders.clear();
  }
}
