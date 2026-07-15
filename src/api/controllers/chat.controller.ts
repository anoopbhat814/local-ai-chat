import { Request, Response } from 'express';
import { RegistryService } from '../../core/services/registry.service';
import { ChatCompletionRequest } from '../../core/domain/chat.domain';
import { AppError } from '../../core/domain/errors';
import { XmlToToolCallTranslator } from '../../core/utils/xml-translator';

export class ChatController {
  /**
   * Handles POST /v1/chat/completions
   */
  public static async createCompletion(req: Request, res: Response): Promise<void> {
    const body = req.body as ChatCompletionRequest;

    try {
      require('fs').writeFileSync(
        require('path').join(__dirname, '../../../request_debug.json'),
        JSON.stringify(body, null, 2)
      );
    } catch (e) {
      console.warn('Failed to write request_debug.json:', e);
    }

    if (!body || !body.model || !Array.isArray(body.messages)) {
      res.status(400).json({
        error: {
          message: "Invalid request. 'model' and 'messages' (array) are required fields.",
          type: "invalid_request_error",
          param: null,
          code: null
        }
      });
      return;
    }

    // Append system instructions to force XML tool calling
    const xmlInstruction = "\n\nCRITICAL: You are running in a custom environment. You MUST use XML tags to call all tools. Do NOT use native/function tool calling. Use the format: <tool_name><param1>value</param1><param2>value</param2></tool_name>. You may also use self-closing format: <tool_name param1=\"value\" />. Examples: <read_file><path>src/index.ts</path></read_file>, <execute_command><command>npm test</command></execute_command>, <write_to_file><path>file.ts</path><content>code here</content></write_to_file>. To complete, use <attempt_completion><result>summary</result></attempt_completion>. To ask a question, use <ask_followup_question><question>your question</question></ask_followup_question>. EVERY response MUST include at least one XML tool call.";
    const systemMsg = body.messages.find(m => m.role === 'system');
    if (systemMsg) {
      systemMsg.content += xmlInstruction;
    } else {
      body.messages.unshift({ role: 'system', content: xmlInstruction });
    }

    // Set up request cancellation
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) {
        console.log(`[ChatController] Client disconnected prematurely. Aborting responder process.`);
        controller.abort();
      }
    });

    try {
      const responder = RegistryService.getResponder(body.model);

      if (body.stream) {
        // Configure Server-Sent Events headers
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no'); // Prevent buffering on proxies like Nginx
        res.flushHeaders();

        const toolNames = body.tools?.map((t: any) => t.function?.name).filter(Boolean) || [];
        const translator = new XmlToToolCallTranslator(body.model, toolNames);

        await responder.respond(
          body,
          (chunk) => {
            const content = chunk.choices?.[0]?.delta?.content || '';
            if (content) {
              translator.processChunk(content, (translatedChunk) => {
                res.write(`data: ${JSON.stringify(translatedChunk)}\n\n`);
              });
            }
          },
          controller.signal
        );

        translator.finalize((translatedChunk) => {
          res.write(`data: ${JSON.stringify(translatedChunk)}\n\n`);
        });

        res.write('data: [DONE]\n\n');
        res.end();
      } else {
        const response = await responder.respond(body, undefined, controller.signal);
        res.status(200).json(response);
      }
    } catch (error: any) {
      console.error('[ChatController] Error processing completion:', error);
      
      const statusCode = error instanceof AppError ? error.statusCode : 500;
      
      if (body.stream && res.headersSent) {
        // SSE error streaming format
        const errPayload = {
          error: {
            message: error.message || 'An internal error occurred during execution.',
            type: error.name || 'api_error',
            param: null,
            code: null
          }
        };
        res.write(`data: ${JSON.stringify(errPayload)}\n\n`);
        res.end();
      } else {
        res.status(statusCode).json({
          error: {
            message: error.message || 'An internal error occurred during execution.',
            type: error.name || 'api_error',
            param: null,
            code: null
          }
        });
      }
    }
  }

  /**
   * Handles GET /v1/models
   */
  public static async getModels(req: Request, res: Response): Promise<void> {
    res.status(200).json({
      object: 'list',
      data: [
        {
          id: 'deepseek-chat',
          object: 'model',
          created: 1686935002,
          owned_by: 'deepseek'
        },
        {
          id: 'deepseek-reasoner',
          object: 'model',
          created: 1686935002,
          owned_by: 'deepseek'
        },
        {
          id: 'mock-chat',
          object: 'model',
          created: 1686935002,
          owned_by: 'mock'
        }
      ]
    });
  }

  /**
   * Handles POST /api/chat (Ollama compatible format)
   */
  public static async createOllamaCompletion(req: Request, res: Response): Promise<void> {
    const body = req.body;

    if (!body || !body.model || !Array.isArray(body.messages)) {
      res.status(400).json({ error: "Invalid request. 'model' and 'messages' are required." });
      return;
    }

    // Append system instructions to force XML tool calling
    const xmlInstruction = "\n\nCRITICAL: You are running in a custom environment. You MUST use XML tags to call all tools. Do NOT use native/function tool calling. Use the format: <tool_name><param1>value</param1><param2>value</param2></tool_name>. You may also use self-closing format: <tool_name param1=\"value\" />. Examples: <read_file><path>src/index.ts</path></read_file>, <execute_command><command>npm test</command></execute_command>, <write_to_file><path>file.ts</path><content>code here</content></write_to_file>. To complete, use <attempt_completion><result>summary</result></attempt_completion>. To ask a question, use <ask_followup_question><question>your question</question></ask_followup_question>. EVERY response MUST include at least one XML tool call.";
    const systemMsg = body.messages.find((m: any) => m.role === 'system');
    if (systemMsg) {
      systemMsg.content += xmlInstruction;
    } else {
      body.messages.unshift({ role: 'system', content: xmlInstruction });
    }

    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) {
        console.log(`[ChatController] Client disconnected. Aborting Ollama responder.`);
        controller.abort();
      }
    });

    try {
      const responder = RegistryService.getResponder(body.model);

      if (body.stream !== false) {
        res.setHeader('Content-Type', 'application/x-ndjson');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.flushHeaders();

        const toolNames = body.tools?.map((t: any) => t.function?.name).filter(Boolean) || [];
        const translator = new XmlToToolCallTranslator(body.model, toolNames);

        await responder.respond(
          {
            model: body.model,
            messages: body.messages,
            stream: true
          },
          (chunk) => {
            const content = chunk.choices?.[0]?.delta?.content || '';
            if (content) {
              translator.processChunk(content, (translatedChunk) => {
                const tContent = translatedChunk.choices?.[0]?.delta?.content || '';
                const toolCalls = translatedChunk.choices?.[0]?.delta?.tool_calls;
                if (tContent || toolCalls) {
                  res.write(JSON.stringify({
                    model: body.model,
                    created_at: new Date().toISOString(),
                    message: { 
                      role: 'assistant', 
                      content: tContent,
                      tool_calls: toolCalls
                    },
                    done: false
                  }) + '\n');
                }
              });
            }
          },
          controller.signal
        );

        translator.finalize((translatedChunk) => {
          const tContent = translatedChunk.choices?.[0]?.delta?.content || '';
          const toolCalls = translatedChunk.choices?.[0]?.delta?.tool_calls;
          if (tContent || toolCalls) {
            res.write(JSON.stringify({
              model: body.model,
              created_at: new Date().toISOString(),
              message: { 
                role: 'assistant', 
                content: tContent,
                tool_calls: toolCalls
              },
              done: false
            }) + '\n');
          }
        });

        res.write(JSON.stringify({
          model: body.model,
          created_at: new Date().toISOString(),
          message: { role: 'assistant', content: '' },
          done: true
        }) + '\n');
        res.end();
      } else {
        const response = await responder.respond(
          {
            model: body.model,
            messages: body.messages,
            stream: false
          },
          undefined,
          controller.signal
        );

        const content = response.choices?.[0]?.message?.content || '';
        res.status(200).json({
          model: body.model,
          created_at: new Date().toISOString(),
          message: { role: 'assistant', content },
          done: true
        });
      }
    } catch (error: any) {
      console.error('[ChatController] Ollama Error:', error);
      res.status(500).json({ error: error.message || 'Internal server error' });
    }
  }
}
