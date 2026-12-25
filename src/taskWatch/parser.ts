export interface ParsedTaskOrigin {
  isGroup: boolean;
  chatId?: string;
  chatName?: string;
  messageId?: string;
  senderId?: string;
  senderName?: string;
}

export type CommentCommandAction = 'reply' | 'done' | 'ack' | 'dm';

export interface ParsedCommentCommand {
  action: CommentCommandAction;
  rawCommand: string;
  text: string;
  hasExplicitText: boolean;
  requireImageAttachment?: boolean;
  containsInlineImagePlaceholder: boolean;
}

export interface ReplyTemplates {
  ackTemplate: string;
  doneTemplate: string;
}

export const FEEDBACK_COMMENT_PREFIXES = [
  '✅ 机器人已引用回复原群',
  '✅ 机器人已私聊发送给',
  '⚠️ 无法回复原群',
  '⚠️ 无法私聊发送',
  '⚠️ 未发送原群',
  '⚠️ 未发送私聊',
];

const INLINE_IMAGE_PLACEHOLDER_RE = /\[(?:Image|图片)\]/i;
const INLINE_IMAGE_PLACEHOLDER_GLOBAL_RE = /\[(?:Image|图片)\]/gi;

export function hasInlineImagePlaceholder(text: string): boolean {
  return INLINE_IMAGE_PLACEHOLDER_RE.test(text);
}

export function stripInlineImagePlaceholders(text: string): string {
  return text
    .replace(INLINE_IMAGE_PLACEHOLDER_GLOBAL_RE, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 从飞书待办描述中解析原消息来源（兼容 at-me-todo 自动生成的格式及手动附带 chat_id/message_id 的描述）。
 */
export function parseTaskOrigin(description: string | undefined): ParsedTaskOrigin {
  if (!description || !description.trim()) {
    return { isGroup: false };
  }

  const isExplicitP2p = /来源[：:]\s*私聊/.test(description);
  const isExplicitGroup = /来源[：:]\s*群聊/.test(description);

  // 优先匹配 `来源：群聊 @我 · 群名称 (oc_xxx)`
  let chatName: string | undefined;
  let chatId: string | undefined;
  const sourceLineMatch = description.match(/来源[：:]\s*群聊[^\n·]*·\s*([^\n(（]+?)\s*[（(](oc_[A-Za-z0-9_]+)[)）]/);
  if (sourceLineMatch) {
    chatName = sourceLineMatch[1].trim() || undefined;
    chatId = sourceLineMatch[2];
  }

  if (!chatId) {
    const linkMatch = description.match(/openChatId=(oc_[A-Za-z0-9_]+)/);
    if (linkMatch) {
      chatId = linkMatch[1];
    }
  }
  if (!chatId) {
    const genericChatMatch = description.match(/\b(oc_[A-Za-z0-9_]+)\b/);
    if (genericChatMatch) {
      chatId = genericChatMatch[1];
    }
  }

  const msgMatch =
    description.match(/message_id[：:]\s*(om_[A-Za-z0-9_]+)/i) ??
    description.match(/\b(om_[A-Za-z0-9_]+)\b/);
  const messageId = msgMatch?.[1];

  const senderMatch = description.match(/发送人[：:]\s*([^\n(（]+?)(?:\s*[（(](ou_[A-Za-z0-9_]+)[)）])?(?:\n|$)/);
  const senderName = senderMatch?.[1]?.trim() || undefined;
  const senderId = senderMatch?.[2] || undefined;

  const isGroup = !isExplicitP2p && Boolean(chatId && messageId) && (isExplicitGroup || true);

  return {
    isGroup,
    chatId,
    chatName,
    messageId,
    senderId,
    senderName,
  };
}

/**
 * 解析待办评论区的机器人回复指令：
 * - `/reply 内容` 或 `/回复 内容` -> 自定义文本（如有待办图片附件则图文一并）引用回复原群消息
 * - `/reply-img [内容]` 或 `/回复图 [内容]` -> 强制带待办图片附件引用回复原群消息（无图时拦截提醒）
 * - `/reply`、`/回复`、`/done`、`/完成` -> 无待办图片附件时使用固定完成话术模板；若有待办图片附件，无参数 `/reply` 仅发图片
 * - `/ack`、`/回执` -> 使用固定收到回执模板引用回复原群消息
 * - `/dm [内容]` 或 `/私聊 [内容]` -> 由机器人单独私聊发给原消息发送人（自动附带来源上下文与待办图片附件）
 */
export function parseCommentCommand(
  rawContent: string | undefined,
  templates: ReplyTemplates,
): ParsedCommentCommand | null {
  if (!rawContent) return null;
  const trimmed = rawContent.trim();
  if (!trimmed) return null;

  for (const prefix of FEEDBACK_COMMENT_PREFIXES) {
    if (trimmed.startsWith(prefix)) {
      return null;
    }
  }

  const match = trimmed.match(
    /^\/(reply-img|回复图|reply|回复|done|完成|ack|回执|dm|私聊)(?:[\s:：]+([\s\S]*))?$/i,
  );
  if (!match) {
    return null;
  }

  const cmd = match[1].toLowerCase();
  const arg = (match[2] ?? '').trim();
  const containsInlineImagePlaceholder = hasInlineImagePlaceholder(arg);

  if (cmd === 'dm' || cmd === '私聊') {
    return {
      action: 'dm',
      rawCommand: `/${match[1]}`,
      text: arg,
      hasExplicitText: Boolean(arg),
      containsInlineImagePlaceholder,
    };
  }

  if (cmd === 'reply-img' || cmd === '回复图') {
    return {
      action: 'reply',
      rawCommand: `/${match[1]}`,
      text: arg,
      hasExplicitText: Boolean(arg),
      requireImageAttachment: true,
      containsInlineImagePlaceholder,
    };
  }

  if (cmd === 'ack' || cmd === '回执') {
    return {
      action: 'ack',
      rawCommand: `/${match[1]}`,
      text: arg || templates.ackTemplate,
      hasExplicitText: Boolean(arg),
      containsInlineImagePlaceholder,
    };
  }

  if (cmd === 'done' || cmd === '完成') {
    return {
      action: 'done',
      rawCommand: `/${match[1]}`,
      text: arg || templates.doneTemplate,
      hasExplicitText: Boolean(arg),
      containsInlineImagePlaceholder,
    };
  }

  // /reply 或 /回复：带参数发自定义内容；不带参数时若有待办图片附件则仅发图，否则发固定完成话术
  if (arg) {
    return {
      action: 'reply',
      rawCommand: `/${match[1]}`,
      text: arg,
      hasExplicitText: true,
      containsInlineImagePlaceholder,
    };
  }
  return {
    action: 'done',
    rawCommand: `/${match[1]}`,
    text: templates.doneTemplate,
    hasExplicitText: false,
    containsInlineImagePlaceholder: false,
  };
}

/**
 * 为机器人私聊通知构造带来源上下文的正文，让收件人一目了然回复的是哪件事。
 */
export function formatDmWithContext(params: {
  ownerName?: string;
  taskSummary?: string;
  replyText: string;
}): string {
  const who = params.ownerName?.trim() || '梁鹏展';
  const summary = params.taskSummary?.trim() || '';
  const body = params.replyText.trim();
  if (summary && body) {
    return `【${who}的待办回复】关于「${summary}」：\n${body}`;
  }
  if (summary) {
    return `【${who}的待办回复】关于「${summary}」：`;
  }
  if (body) {
    return `【${who}的待办回复】\n${body}`;
  }
  return `【${who}的待办回复】`;
}
