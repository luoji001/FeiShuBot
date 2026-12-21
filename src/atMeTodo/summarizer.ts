import crypto from 'node:crypto';

export interface TodoDescriptionInput {
  messageId: string;
  source: 'at_me' | 'p2p';
  senderName?: string;
  senderId?: string;
  chatId?: string;
  chatName?: string;
  createTimeMs?: number;
  rawText: string;
  chatLink?: string;
}

const TRIVIAL_MESSAGE_RE =
  /^(?:\+?1|ok|okay|k|yes|no|yep|thx|thanks|ty|roger|got it|收到|好的|好滴|好哒|好嘞|好呀|好哦|多谢|谢谢|感谢|非常感谢|谢谢大佬|感谢大佬|嗯|嗯嗯|哦|哦哦|明白|明白了|了解|了解了|知道了|知道|没问题|可以|行|行的|中|哈哈|哈哈哈|哈哈哈哈|辛苦|辛苦了|已阅|已看|点赞|赞|牛|厉害|棒|太好了|晚安|早安|加油|来了|在吗|在吗\?|在\?)$/i;

const LEADING_GREETING_RE =
  /^(?:(?:你好|您好|哈喽|hello|hi|hey|在吗|打扰一下|不好意思|麻烦问下|请问一下|请问)[\s,，!！~～:：]*)+/i;

/**
 * 由 message_id 确定性派生 36 字符 UUID 格式的 client_token，
 * 用于飞书 Task V2 服务端幂等，避免网络重试导致重复建待办。
 */
export function deriveClientToken(messageId: string): string {
  const hash = crypto.createHash('sha256').update(`at-me-todo:${messageId}`).digest('hex');
  const variantNibble = ((Number.parseInt(hash[16], 16) & 0x3) | 0x8).toString(16);
  return [
    hash.slice(0, 8),
    hash.slice(8, 12),
    `5${hash.slice(13, 16)}`,
    `${variantNibble}${hash.slice(17, 20)}`,
    hash.slice(20, 32),
  ].join('-');
}

export function truncateChars(input: string, maxChars: number): string {
  const chars = Array.from(input);
  if (chars.length <= maxChars) {
    return input;
  }
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…`;
}

export function cleanTextForSummary(
  text: string,
  options: { myName?: string } = {},
): string {
  let cleaned = text.replace(/@_user_\d+/g, ' ');
  if (options.myName) {
    const escaped = options.myName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    cleaned = cleaned.replace(new RegExp(`@${escaped}\\b`, 'gi'), ' ');
  }
  // 去掉开头孤立的 @人名（通常是群里 @自己）
  cleaned = cleaned.replace(/^(?:@[^\s@，,。!！:：]+[\s,，:：]*)+/, '');
  return cleaned.replace(/\r\n/g, '\n').trim();
}

function stripPunctuationAndEmoji(text: string): string {
  return text.replace(/[\s\p{P}\p{S}]+/gu, '');
}

/**
 * 按规则生成待办标题：
 * - 能提炼事项的用一句话概括；
 * - 提炼不出（如「1」「好的」「多谢」、纯表情或极短内容）用「发送人：前 20 字」。
 */
export function extractTodoSummary(
  senderDisplay: string,
  rawText: string,
  options: { myName?: string; maxLength?: number } = {},
): string {
  const sender = senderDisplay.trim() || '飞书联系人';
  const maxLength = options.maxLength ?? 52;
  const cleaned = cleanTextForSummary(rawText, { myName: options.myName });
  const singleLine = cleaned.replace(/\s+/g, ' ').trim();

  if (!singleLine) {
    return `${sender}：[非文本消息]`;
  }

  // 非文本占位（图片/文件/卡片等）直接带发送人前缀
  if (/^\[(?:image|file|sticker|audio|media|card|system|unknown)/i.test(singleLine)) {
    return `${sender}：${truncateChars(singleLine, 20)}`;
  }

  const coreText = stripPunctuationAndEmoji(singleLine);
  const withoutTrailingPunct = singleLine.replace(/[\s\p{P}\p{S}]+$/gu, '').trim();

  if (
    !coreText ||
    Array.from(coreText).length <= 3 ||
    TRIVIAL_MESSAGE_RE.test(withoutTrailingPunct)
  ) {
    return `${sender}：${truncateChars(singleLine, 20)}`;
  }

  // 去掉开头的寒暄，提炼真正事项
  let candidate = singleLine.replace(LEADING_GREETING_RE, '').trim();
  if (!candidate || Array.from(stripPunctuationAndEmoji(candidate)).length <= 3) {
    candidate = singleLine;
  }

  // 优先取第一句完整表述
  const firstLine = cleaned
    .split('\n')
    .map((line) => line.trim())
    .find((line) => Array.from(stripPunctuationAndEmoji(line.replace(LEADING_GREETING_RE, ''))).length >= 4);

  const basis = (firstLine ? firstLine.replace(LEADING_GREETING_RE, '').trim() : candidate) || candidate;
  const sentences = basis
    .split(/(?<=[。！？!?；;])/)
    .map((s) => s.trim())
    .filter(Boolean);

  let chosen = basis;
  if (sentences.length > 1) {
    const firstSentence = sentences[0];
    if (Array.from(stripPunctuationAndEmoji(firstSentence)).length >= 6) {
      chosen = firstSentence;
    } else if (sentences[1]) {
      chosen = `${firstSentence} ${sentences[1]}`.trim();
    }
  }

  chosen = chosen.replace(/[。；;]+$/u, '').trim();
  if (!chosen) {
    return `${sender}：${truncateChars(singleLine, 20)}`;
  }

  return truncateChars(chosen, maxLength);
}

export function formatBeijingTime(timestampMs?: number): string {
  if (!timestampMs || !Number.isFinite(timestampMs)) {
    return '未知时间';
  }
  const formatter = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  return `${formatter.format(new Date(timestampMs))} (北京时间)`;
}

export function buildChatAppLink(appLinkBaseUrl: string, chatId?: string): string | undefined {
  if (!chatId) return undefined;
  return `${appLinkBaseUrl.replace(/\/+$/, '')}/client/chat/open?openChatId=${encodeURIComponent(chatId)}`;
}

/**
 * 构造飞书待办描述：包含 message_id、发送人、来源、原文、会话链接，限制在 3000 字符以内。
 */
export function buildTodoDescription(input: TodoDescriptionInput): string {
  const sourceLabel = input.source === 'p2p' ? '私聊消息' : '群聊 @我';
  const chatPart = input.chatName
    ? `${input.chatName} (${input.chatId ?? '未知会话'})`
    : (input.chatId ?? '未知会话');
  const senderPart =
    input.senderName && input.senderId && input.senderName !== input.senderId
      ? `${input.senderName} (${input.senderId})`
      : (input.senderName || input.senderId || '未知发送人');

  const headerLines = [
    `来源：${sourceLabel} · ${chatPart}`,
    `发送人：${senderPart}`,
    `时间：${formatBeijingTime(input.createTimeMs)}`,
    `message_id：${input.messageId}`,
  ];
  if (input.chatLink) {
    headerLines.push(`会话链接：${input.chatLink}`);
  }

  const header = headerLines.join('\n');
  const prefix = `${header}\n\n原文：\n`;
  const maxBodyChars = Math.max(100, 2900 - Array.from(prefix).length);
  const body = truncateChars((input.rawText || '').trim() || '[空消息]', maxBodyChars);

  return `${prefix}${body}`;
}
