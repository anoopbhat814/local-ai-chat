import { ChatCompletionChunk } from '../domain/chat.domain';

export class XmlToToolCallTranslator {
  private accumulatedText = '';
  private processedIndices = new Set<number>();
  private currentToolId = '';
  private toolNames: string[] = [];
  private toolCallCount = 0;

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
   * Parse inline XML attributes from a tag like: <tool_name key1="val1" key2="val2"/>
   * Returns a map of attribute name -> value.
   */
  private static parseAttributes(attrString: string): Record<string, string> {
    const attrs: Record<string, string> = {};
    // Match key="value" or key='value'
    const attrRegex = /(\w+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let match;
    while ((match = attrRegex.exec(attrString)) !== null) {
      attrs[match[1]] = match[2] !== undefined ? match[2] : match[3];
    }
    return attrs;
  }

  /**
   * Parse arguments from inner content (nested tags) and/or inline attributes.
   * Returns { args, hasParams }.
   */
  private static parseToolArgs(
    innerContent: string,
    inlineAttrs: Record<string, string>,
    actualToolName: string
  ): { args: Record<string, any>; hasParams: boolean } {
    const args: Record<string, any> = {};
    let hasParams = false;

    // 1. First, incorporate inline attributes (from self-closing or open tag with attrs)
    for (const [key, val] of Object.entries(inlineAttrs)) {
      hasParams = true;
      args[key] = XmlToToolCallTranslator.coerceValue(val);
    }

    // 2. Then, parse nested child tags from innerContent (these take priority / merge)
    if (innerContent) {
      const paramRegex = /<(\w+)>([\s\S]*?)<\/\1>/g;
      let match;

      while ((match = paramRegex.exec(innerContent)) !== null) {
        hasParams = true;
        const paramName = match[1];
        const paramValue = match[2];
        const parsedVal = XmlToToolCallTranslator.coerceValue(paramValue);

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
    }

    // 3. Fallback for single parameter tools with no detected params
    const singleParamTools: Record<string, string> = {
      'execute_command': 'command',
      'attempt_completion': 'result',
      'update_todo_list': 'todos',
      'read_file': 'path'
    };

    if (!hasParams && innerContent && singleParamTools[actualToolName]) {
      args[singleParamTools[actualToolName]] = innerContent.trim();
    }

    return { args, hasParams };
  }

  /**
   * Coerce a string value to number/boolean if applicable.
   */
  private static coerceValue(value: string): any {
    if (value.trim() !== '' && !isNaN(Number(value))) {
      return Number(value);
    } else if (value.trim().toLowerCase() === 'true') {
      return true;
    } else if (value.trim().toLowerCase() === 'false') {
      return false;
    }
    return value;
  }

  /**
   * Resolve tool name aliases to the canonical name Roo Code expects.
   */
  private static resolveToolAlias(toolName: string): string {
    if (toolName === 'write_file' || toolName === 'write_file_content') {
      return 'write_to_file';
    }
    return toolName;
  }

  /**
   * Normalize ask_followup_question arguments.
   */
  private static normalizeFollowUp(args: Record<string, any>): void {
    // Check if suggestions was provided instead of follow_up
    if (!args.follow_up && args.suggestions) {
      const suggestionsText = String(args.suggestions);
      const lines = suggestionsText
        .split('\n')
        .map(l => l.trim().replace(/^[-*+•\d.]\s*/, '').replace(/^["']|["']$/g, '').trim())
        .filter(Boolean);

      if (lines.length > 0) {
        args.follow_up = lines.slice(0, 4).map(text => ({
          text,
          mode: null
        }));
      }
    }

    if (!args.follow_up) {
      args.follow_up = [
        { text: 'Yes, proceed', mode: null },
        { text: 'No, cancel', mode: null }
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

  /**
   * Emit a native tool_calls chunk for a detected XML tool call.
   */
  private emitToolCall(
    actualToolName: string,
    args: Record<string, any>,
    onChunk: (chunk: ChatCompletionChunk) => void
  ): void {
    if (actualToolName === 'ask_followup_question') {
      XmlToToolCallTranslator.normalizeFollowUp(args);
    }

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
            index: this.toolCallCount,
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

    this.toolCallCount++;
    this.currentToolId = `call_${Math.random().toString(36).substring(2, 15)}`;
  }

  /**
   * Process a text content chunk. Streams it directly as content,
   * but also detects completed XML tool calls and emits them as native tool_calls.
   *
   * Handles three XML formats:
   *   1. Nested:       <tool><param>value</param></tool>
   *   2. Self-closing:  <tool param="value"/>  or  <tool param="value" />
   *   3. Mixed:        <tool param="value"><other>val2</other></tool>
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
      const actualToolName = XmlToToolCallTranslator.resolveToolAlias(toolName);

      // ── Pattern A: Standard open/close tags ──────────────────────────
      //   <tool_name>...</tool_name>  or  <tool_name attr="val">...</tool_name>
      {
        // Match opening tag with optional attributes: <tool_name ...>
        const openTagRegex = new RegExp(`<${toolName}(\\s[^>]*)?>`, 'g');
        const closeTag = `</${toolName}>`;
        
        let openMatch;
        while ((openMatch = openTagRegex.exec(this.accumulatedText)) !== null) {
          const oIdx = openMatch.index;
          const fullOpenTag = openMatch[0];
          const attrStr = openMatch[1] || '';

          const cIdx = this.accumulatedText.indexOf(closeTag, oIdx + fullOpenTag.length);
          if (cIdx === -1) {
            // Not closed yet — wait for more chunks
            break;
          }

          const uniqueKey = oIdx;
          if (!this.processedIndices.has(uniqueKey)) {
            this.processedIndices.add(uniqueKey);

            const innerContent = this.accumulatedText.substring(oIdx + fullOpenTag.length, cIdx);
            const inlineAttrs = XmlToToolCallTranslator.parseAttributes(attrStr);

            const { args } = XmlToToolCallTranslator.parseToolArgs(innerContent, inlineAttrs, actualToolName);
            this.emitToolCall(actualToolName, args, onChunk);
          }
        }
      }

      // ── Pattern B: Self-closing tags ─────────────────────────────────
      //   <tool_name attr="val"/>  or  <tool_name attr="val" />
      {
        const selfCloseRegex = new RegExp(`<${toolName}(\\s[^>]*?)\\s*/>`, 'g');
        let selfMatch;
        while ((selfMatch = selfCloseRegex.exec(this.accumulatedText)) !== null) {
          const oIdx = selfMatch.index;
          const uniqueKey = oIdx;

          if (!this.processedIndices.has(uniqueKey)) {
            this.processedIndices.add(uniqueKey);

            const attrStr = selfMatch[1] || '';
            const inlineAttrs = XmlToToolCallTranslator.parseAttributes(attrStr);

            const { args } = XmlToToolCallTranslator.parseToolArgs('', inlineAttrs, actualToolName);
            this.emitToolCall(actualToolName, args, onChunk);
          }
        }
      }
    }
  }

  public finalize(onChunk: (chunk: ChatCompletionChunk) => void): void {
    // No-op since we stream raw chunks immediately
  }
}
