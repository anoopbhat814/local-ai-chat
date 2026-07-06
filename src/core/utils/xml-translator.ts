import { ChatCompletionChunk } from '../domain/chat.domain';

export class XmlToToolCallTranslator {
  private accumulatedText = '';
  private processedIndices = new Set<number>();
  private currentToolId = '';
  private toolNames: string[] = [];

  constructor(private modelName: string, customToolNames?: string[]) {
    this.currentToolId = `call_${Math.random().toString(36).substring(2, 15)}`;

    const baseTools = [
      'execute_command',
      'read_file',
      'write_to_file',
      'write_file',          // Alias support
      'write_file_content',  // Alias support
      'apply_diff',
      'search_grep',
      'search_files',
      'list_files',
      'ask_followup_question',
      'attempt_completion',
      'update_todo_list',
      'switch_mode'
    ];

    // Merge standard tools with custom tools sent by the client (e.g. MCP tools)
    this.toolNames = Array.from(new Set([...baseTools, ...(customToolNames || [])]));
  }

  /**
   * Process a text content chunk. Streams it directly as content,
   * but also detects completed XML tool calls and emits them as native tool_calls.
   */
  public processChunk(
    text: string,
    onChunk: (chunk: ChatCompletionChunk) => void
  ): void {
    // 1. Always pass the raw text chunk straight through so history matches perfectly!
    onChunk({
      id: 'chatcmpl-stream',
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model: this.modelName,
      choices: [{
        index: 0,
        delta: { role: 'assistant', content: text },
        finish_reason: null
      }]
    });

    this.accumulatedText += text;

    // 2. Scan for completed XML tool calls in the accumulated text
    for (const toolName of this.toolNames) {
      const openTag = `<${toolName}>`;
      const closeTag = `</${toolName}>`;
      
      let startIdx = 0;
      while (true) {
        const oIdx = this.accumulatedText.indexOf(openTag, startIdx);
        if (oIdx === -1) break;

        const cIdx = this.accumulatedText.indexOf(closeTag, oIdx + openTag.length);
        if (cIdx === -1) {
          // Tag is opened but not closed yet. Break to wait for more chunks.
          break;
        }

        // We found a complete tool call block!
        const uniqueKey = oIdx;
        if (!this.processedIndices.has(uniqueKey)) {
          this.processedIndices.add(uniqueKey);

          const innerContent = this.accumulatedText.substring(oIdx + openTag.length, cIdx);
          
          // Map tool aliases to standard Roo Code names
          let actualToolName = toolName;
          if (toolName === 'write_file' || toolName === 'write_file_content') {
            actualToolName = 'write_to_file';
          }

          // Parse tool arguments
          const args: Record<string, any> = {};
          const paramRegex = /<(\w+)>([\s\S]*?)<\/\1>/g;
          let match;
          let hasParams = false;

          while ((match = paramRegex.exec(innerContent)) !== null) {
            hasParams = true;
            const paramName = match[1];
            const paramValue = match[2];

            let parsedVal: any = paramValue;
            if (paramValue.trim() !== '' && !isNaN(Number(paramValue))) {
              parsedVal = Number(paramValue);
            } else if (paramValue.trim().toLowerCase() === 'true') {
              parsedVal = true;
            } else if (paramValue.trim().toLowerCase() === 'false') {
              parsedVal = false;
            }

            if (args[paramName]) {
              if (Array.isArray(args[paramName])) {
                args[paramName].push(parsedVal);
              } else {
                args[paramName] = [args[paramName], parsedVal];
              }
            } else {
              args[paramName] = parsedVal;
            }
          }

          // Fallback for single parameter tools
          const singleParamTools: Record<string, string> = {
            'execute_command': 'command',
            'attempt_completion': 'result',
            'update_todo_list': 'todos',
            'read_file': 'path'
          };

          if (!hasParams && singleParamTools[actualToolName]) {
            args[singleParamTools[actualToolName]] = innerContent.trim();
          }

          // Normalizations for ask_followup_question
          if (actualToolName === 'ask_followup_question') {
            if (!args.follow_up) {
              args.follow_up = [
                { text: 'Yes, proceed', mode: 'code' },
                { text: 'No, cancel', mode: 'code' }
              ];
            } else if (Array.isArray(args.follow_up)) {
              args.follow_up = args.follow_up.map((item: any) => {
                if (typeof item === 'string') {
                  return { text: item, mode: null };
                }
                return item;
              });
            }
          }

          // Emit the native tool call chunk
          onChunk({
            id: 'chatcmpl-stream',
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: this.modelName,
            choices: [{
              index: 0,
              delta: {
                role: 'assistant',
                content: null,
                tool_calls: [{
                  index: 0,
                  id: this.currentToolId,
                  type: 'function',
                  function: {
                    name: actualToolName,
                    arguments: JSON.stringify(args)
                  }
                }]
              },
              finish_reason: null
            }]
          });

          this.currentToolId = `call_${Math.random().toString(36).substring(2, 15)}`;
        }

        startIdx = cIdx + closeTag.length;
      }
    }
  }

  public finalize(onChunk: (chunk: ChatCompletionChunk) => void): void {
    // No-op since we stream raw chunks immediately
  }
}
