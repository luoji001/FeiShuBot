import type * as lark from '@larksuiteoapi/node-sdk';
import type { FeishuConfig } from '../config.js';

export interface ParsedMessage {
  messageType: string;
  text: string;
  rawContent: string;
  parsedJson?: Record<string, unknown>;
}

/**
 * 将飞书消息的 JSON content 字符串解析为便于阅读和处理的纯文本摘要。
 */
export function parseMessageContent(messageType: string, rawContent: string): ParsedMessage {
  let parsedJson: Record<string, unknown> | undefined;
  try {
    const parsed = JSON.parse(rawContent);
    if (parsed && typeof parsed === 'object') {
      parsedJson = parsed as Record<string, unknown>;
    }
  } catch {
    return {
      messageType,
      text: rawContent,
      rawContent,
    };
  }

  if (messageType === 'text' && typeof parsedJson?.text === 'string') {
    return {
      messageType,
      text: parsedJson.text,
      rawContent,
      parsedJson,
    };
  }

  if (messageType === 'post' && parsedJson) {
    const lines: string[] = [];
    const title = typeof parsedJson.title === 'string' ? parsedJson.title : '';
    if (title) {
      lines.push(title);
    }
    const contentBlocks = Array.isArray(parsedJson.content) ? parsedJson.content : [];
    for (const block of contentBlocks) {
      if (!Array.isArray(block)) continue;
      const parts: string[] = [];
      for (const node of block) {
        if (node && typeof node === 'object') {
          const item = node as Record<string, unknown>;
          if (typeof item.text === 'string') {
            parts.push(item.text);
          } else if (item.tag === 'at' && typeof item.user_name === 'string') {
            parts.push(`@${item.user_name}`);
          } else if (item.tag === 'a' && typeof item.href === 'string') {
            parts.push(`${String(item.text ?? item.href)}(${item.href})`);
          }
        }
      }
      if (parts.length > 0) {
        lines.push(parts.join(''));
      }
    }
    return {
      messageType,
      text: lines.join('\n') || rawContent,
      rawContent,
      parsedJson,
    };
  }

  if (messageType === 'image' && typeof parsedJson?.image_key === 'string') {
    return {
      messageType,
      text: `[image: ${parsedJson.image_key}]`,
      rawContent,
      parsedJson,
    };
  }

  if (messageType === 'file' && typeof parsedJson?.file_name === 'string') {
    return {
      messageType,
      text: `[file: ${parsedJson.file_name}]`,
      rawContent,
      parsedJson,
    };
  }

  if (messageType === 'interactive' && parsedJson) {
    const lines: string[] = [];
    if (typeof parsedJson.title === 'string' && parsedJson.title.trim()) {
      lines.push(parsedJson.title.trim());
    } else if (
      parsedJson.header &&
      typeof parsedJson.header === 'object' &&
      'title' in parsedJson.header
    ) {
      const headerTitle = (parsedJson.header as { title?: { content?: string } }).title?.content;
      if (typeof headerTitle === 'string' && headerTitle.trim()) {
        lines.push(headerTitle.trim());
      }
    }

    const elements = Array.isArray(parsedJson.elements) ? parsedJson.elements : [];
    for (const row of elements) {
      if (Array.isArray(row)) {
        const parts: string[] = [];
        for (const node of row) {
          if (!node || typeof node !== 'object') continue;
          const item = node as Record<string, unknown>;
          if (item.tag === 'button') continue;
          if (typeof item.text === 'string' && item.text) {
            parts.push(item.text);
          } else if (typeof item.content === 'string' && item.content) {
            parts.push(item.content);
          }
        }
        const joined = parts.join('').trim();
        if (joined) lines.push(joined);
      } else if (row && typeof row === 'object') {
        const obj = row as Record<string, unknown>;
        if (obj.tag === 'markdown' && typeof obj.content === 'string' && obj.content.trim()) {
          lines.push(obj.content.trim());
        } else if (
          obj.text &&
          typeof obj.text === 'object' &&
          typeof (obj.text as { content?: unknown }).content === 'string'
        ) {
          const content = (obj.text as { content: string }).content.trim();
          if (content) lines.push(content);
        }
      }
    }

    if (lines.length > 0) {
      return {
        messageType,
        text: lines.join('\n'),
        rawContent,
        parsedJson,
      };
    }
  }

  return {
    messageType,
    text: `[${messageType}] ${rawContent}`,
    rawContent,
    parsedJson,
  };
}

/**
 * 去掉群聊中 @机器人 的占位符（如 @_user_1 ），便于匹配指令。
 */
export function stripAtPlaceholders(text: string): string {
  return text.replace(/@_user_\d+/g, '').trim();
}

export interface IncomingMessageContext {
  client: lark.Client;
  config: FeishuConfig;
  eventId?: string;
  messageId: string;
  chatId: string;
  chatType?: string;
  senderOpenId?: string;
  parsed: ParsedMessage;
  rawEvent: unknown;
}

/**
 * 自定义消息处理入口：
 * 可在此扩展你的自动回复、指令路由、AI Agent 转发、工单/通知联动等逻辑。
 */
export async function handleIncomingMessage(ctx: IncomingMessageContext): Promise<void> {
  const cleanText = stripAtPlaceholders(ctx.parsed.text);

  if (ctx.config.autoReplyPing && /^(?:\/)?ping$/i.test(cleanText)) {
    const now = new Date().toLocaleString('zh-CN', { hour12: false });
    await ctx.client.im.v1.message.reply({
      path: { message_id: ctx.messageId },
      data: {
        msg_type: 'text',
        content: JSON.stringify({
          text: `pong (${now})`,
        }),
      },
    });
    console.log(`[handler] 已自动回复 ping -> message_id=${ctx.messageId}`);
  }
}
