import * as lark from '@larksuiteoapi/node-sdk';
import type { FeishuConfig } from '../config.js';
import { createFeishuClient } from '../client.js';
import { ensureValidUserToken, type StoredUserToken } from '../atMeTodo/oauth.js';
import {
  createRunLogger,
  extractFeishuApiError,
  formatFeishuApiError,
  parseFeishuTimestampMs,
} from '../atMeTodo/service.js';
import {
  formatDmWithContext,
  parseCommentCommand,
  parseTaskOrigin,
  stripInlineImagePlaceholders,
  type ParsedTaskOrigin,
} from './parser.js';
import {
  buildOutboundMessagePayload,
  listTaskImageAttachments,
  uploadTaskImagesForReply,
  type AttachmentDownloader,
  type ImImageUploader,
  type OutboundMessagePayload,
  type TaskAttachmentItem,
  type UploadedTaskImage,
} from './media.js';
import { TaskWatchStore } from './store.js';

export interface WatchedTaskItem {
  guid: string;
  summary: string;
  description?: string;
  createdAtMs?: number;
  updatedAtMs?: number;
  completedAtMs?: number;
  origin: ParsedTaskOrigin;
}

export interface TaskWatchActionEvent {
  type: 'baseline_seeded' | 'auto_ack' | 'comment_reply' | 'dm_reply' | 'complete_reply' | 'skipped' | 'error';
  taskGuid: string;
  summary?: string;
  chatId?: string;
  chatName?: string;
  messageId?: string;
  recipientOpenId?: string;
  recipientName?: string;
  commentId?: string;
  command?: string;
  replyText?: string;
  replyMessageId?: string;
  imageCount?: number;
  reason?: string;
}

export interface TaskWatchPollOptions {
  dryRun?: boolean;
  nowMs?: number;
  client?: lark.Client;
  store?: TaskWatchStore;
  token?: StoredUserToken;
  botChatCache?: BotChatMembershipCache;
  logger?: (line: string) => void;
  maxCommentCheckTasks?: number;
  downloadAttachment?: AttachmentDownloader;
  uploadImage?: ImImageUploader;
}

export interface TaskWatchPollResult {
  dryRun: boolean;
  baselineInitialized: boolean;
  doneBaselineInitialized: boolean;
  openTasksCount: number;
  groupTasksCount: number;
  completedGroupTasksCount: number;
  botChatsCount: number;
  autoAckSentCount: number;
  commentRepliesSentCount: number;
  completeRepliesSentCount: number;
  skippedCount: number;
  failedCount: number;
  actions: TaskWatchActionEvent[];
}

const TOKEN_INVALID_CODES = new Set([99991663, 99991668, 99991677, 20005]);

function isTokenExpiredError(err: unknown): boolean {
  const info = extractFeishuApiError(err);
  return (
    info.status === 401 ||
    (info.code !== undefined && TOKEN_INVALID_CODES.has(info.code))
  );
}

/**
 * 缓存机器人已加入的群聊 chat_id 集合，减少重复调用 im.v1.chat.list；
 * 遇到缓存未命中且超过 minRefreshIntervalMs 时自动刷新一次，保证刚拉进群即可生效。
 */
export class BotChatMembershipCache {
  private chatIds = new Set<string>();
  private chatNames = new Map<string, string>();
  private lastFetchedAt = 0;

  constructor(
    private readonly ttlMs = 60_000,
    private readonly minRefreshIntervalMs = 10_000,
  ) {}

  async refresh(client: lark.Client, nowMs = Date.now()): Promise<Set<string>> {
    const nextIds = new Set<string>();
    const nextNames = new Map<string, string>();
    let pageToken: string | undefined;

    for (let page = 0; page < 10; page += 1) {
      const res = await client.im.v1.chat.list({
        params: {
          page_size: 100,
          ...(pageToken ? { page_token: pageToken } : {}),
        },
      });
      if (res.code !== undefined && res.code !== 0) {
        throw { code: res.code, msg: res.msg ?? 'im.v1.chat.list failed' };
      }
      const items = res.data?.items ?? [];
      for (const chat of items) {
        if (chat.chat_id) {
          nextIds.add(chat.chat_id);
          if (chat.name) {
            nextNames.set(chat.chat_id, chat.name);
          }
        }
      }
      if (!res.data?.has_more || !res.data?.page_token) {
        break;
      }
      pageToken = res.data.page_token;
    }

    this.chatIds = nextIds;
    this.chatNames = nextNames;
    this.lastFetchedAt = nowMs;
    return this.chatIds;
  }

  async ensureLoaded(client: lark.Client, nowMs = Date.now()): Promise<Set<string>> {
    if (this.lastFetchedAt === 0 || nowMs - this.lastFetchedAt >= this.ttlMs) {
      return this.refresh(client, nowMs);
    }
    return this.chatIds;
  }

  async hasChat(client: lark.Client, chatId: string, nowMs = Date.now()): Promise<boolean> {
    await this.ensureLoaded(client, nowMs);
    if (this.chatIds.has(chatId)) {
      return true;
    }
    if (nowMs - this.lastFetchedAt >= this.minRefreshIntervalMs) {
      await this.refresh(client, nowMs);
    }
    return this.chatIds.has(chatId);
  }

  getChatName(chatId: string): string | undefined {
    return this.chatNames.get(chatId);
  }

  size(): number {
    return this.chatIds.size;
  }

  listChats(): Array<{ chatId: string; name?: string }> {
    return Array.from(this.chatIds).map((chatId) => ({
      chatId,
      name: this.chatNames.get(chatId),
    }));
  }
}

export function checkChatPolicy(
  config: FeishuConfig,
  chatId: string,
): { allowed: boolean; reason?: string } {
  if (config.taskWatch.blockedChatIds.includes(chatId)) {
    return { allowed: false, reason: 'blocked_chat' };
  }
  if (
    config.taskWatch.allowedChatIds.length > 0 &&
    !config.taskWatch.allowedChatIds.includes(chatId)
  ) {
    return { allowed: false, reason: 'not_in_allowlist' };
  }
  return { allowed: true };
}

async function listMyTasks(
  client: lark.Client,
  accessToken: string,
  completed: boolean,
  maxPages = 5,
): Promise<WatchedTaskItem[]> {
  const results: WatchedTaskItem[] = [];
  let pageToken: string | undefined;

  for (let page = 0; page < maxPages; page += 1) {
    const res = await client.task.v2.task.list(
      {
        params: {
          type: 'my_tasks',
          completed,
          page_size: 50,
          user_id_type: 'open_id',
          ...(pageToken ? { page_token: pageToken } : {}),
        },
      },
      lark.withUserAccessToken(accessToken),
    );

    if (res.code !== undefined && res.code !== 0) {
      throw { code: res.code, msg: res.msg ?? 'task.v2.task.list failed' };
    }

    const items = res.data?.items ?? [];
    for (const item of items) {
      if (!item.guid) continue;
      results.push({
        guid: item.guid,
        summary: item.summary ?? '',
        description: item.description,
        createdAtMs: parseFeishuTimestampMs(item.created_at),
        updatedAtMs: parseFeishuTimestampMs(item.updated_at),
        completedAtMs: parseFeishuTimestampMs(item.completed_at),
        origin: parseTaskOrigin(item.description),
      });
    }

    if (!res.data?.has_more || !res.data?.page_token) {
      break;
    }
    pageToken = res.data.page_token;
  }

  return results;
}

interface TaskCommentItem {
  id: string;
  content: string;
  creatorId?: string;
}

async function listTaskComments(
  client: lark.Client,
  accessToken: string,
  taskGuid: string,
  maxPages = 3,
): Promise<TaskCommentItem[]> {
  const results: TaskCommentItem[] = [];
  let pageToken: string | undefined;

  for (let page = 0; page < maxPages; page += 1) {
    const res = await client.task.v2.comment.list(
      {
        params: {
          resource_type: 'task',
          resource_id: taskGuid,
          direction: 'asc',
          page_size: 50,
          user_id_type: 'open_id',
          ...(pageToken ? { page_token: pageToken } : {}),
        },
      },
      lark.withUserAccessToken(accessToken),
    );

    if (res.code !== undefined && res.code !== 0) {
      throw { code: res.code, msg: res.msg ?? 'task.v2.comment.list failed' };
    }

    const items = res.data?.items ?? [];
    for (const item of items) {
      if (!item.id) continue;
      results.push({
        id: item.id,
        content: item.content ?? '',
        creatorId: item.creator?.id,
      });
    }

    if (!res.data?.has_more || !res.data?.page_token) {
      break;
    }
    pageToken = res.data.page_token;
  }

  return results;
}

async function postTaskFeedbackComment(
  client: lark.Client,
  accessToken: string,
  taskGuid: string,
  content: string,
): Promise<void> {
  await client.task.v2.comment.create(
    {
      params: { user_id_type: 'open_id' },
      data: {
        resource_type: 'task',
        resource_id: taskGuid,
        content,
      },
    },
    lark.withUserAccessToken(accessToken),
  );
}

/**
 * 以机器人身份（tenant_access_token）在原群引用回复原消息（支持 text / image / post）。
 */
async function botQuoteReplyToMessage(
  client: lark.Client,
  messageId: string,
  payloadOrText: string | OutboundMessagePayload,
): Promise<string | undefined> {
  const payload =
    typeof payloadOrText === 'string'
      ? buildOutboundMessagePayload(payloadOrText, [])
      : payloadOrText;

  const res = await client.im.v1.message.reply({
    path: { message_id: messageId },
    data: {
      msg_type: payload.msgType,
      content: payload.content,
    },
  });

  if (res.code !== undefined && res.code !== 0) {
    throw { code: res.code, msg: res.msg ?? 'im.v1.message.reply failed' };
  }
  return res.data?.message_id;
}

/**
 * 以机器人身份（tenant_access_token）给指定同事（open_id）发送私聊消息（支持 text / image / post）。
 */
async function botSendDirectMessage(
  client: lark.Client,
  recipientOpenId: string,
  payloadOrText: string | OutboundMessagePayload,
): Promise<string | undefined> {
  const payload =
    typeof payloadOrText === 'string'
      ? buildOutboundMessagePayload(payloadOrText, [])
      : payloadOrText;

  const res = await client.im.v1.message.create({
    params: {
      receive_id_type: 'open_id',
    },
    data: {
      receive_id: recipientOpenId,
      msg_type: payload.msgType,
      content: payload.content,
    },
  });

  if (res.code !== undefined && res.code !== 0) {
    throw { code: res.code, msg: res.msg ?? 'im.v1.message.create failed' };
  }
  return res.data?.message_id;
}

async function executeTaskWatchWithToken(
  config: FeishuConfig,
  client: lark.Client,
  token: StoredUserToken,
  store: TaskWatchStore,
  botChatCache: BotChatMembershipCache,
  options: {
    dryRun: boolean;
    nowMs: number;
    log: (line: string) => void;
    maxCommentCheckTasks: number;
    downloadAttachment?: AttachmentDownloader;
    uploadImage?: ImImageUploader;
  },
): Promise<TaskWatchPollResult> {
  const myOpenId = config.atMeTodo.myOpenId ?? token.open_id;
  if (!myOpenId) {
    throw new Error(
      '缺少 my_open_id：请先运行 "npm run atme:auth" 或在 .env 设置 FEISHU_MY_OPEN_ID。',
    );
  }

  await botChatCache.ensureLoaded(client, options.nowMs);
  const openTasks = await listMyTasks(client, token.access_token, false);
  const groupTasks = openTasks.filter(
    (task) => task.origin.isGroup && Boolean(task.origin.chatId) && Boolean(task.origin.messageId),
  );

  let completedGroupTasks: WatchedTaskItem[] = [];
  if (config.taskWatch.autoDoneOnComplete) {
    const completedTasks = await listMyTasks(client, token.access_token, true, 1);
    completedGroupTasks = completedTasks.filter(
      (task) => task.origin.isGroup && Boolean(task.origin.chatId) && Boolean(task.origin.messageId),
    );
  }

  const actions: TaskWatchActionEvent[] = [];
  let baselineInitialized = false;
  let doneBaselineInitialized = false;
  let autoAckSentCount = 0;
  let commentRepliesSentCount = 0;
  let completeRepliesSentCount = 0;
  let skippedCount = 0;
  let failedCount = 0;

  let baselineTimeMs = store.getBaselineTimeMs();

  // 首次启动时建立基线：将当前已存在的历史待办、历史评论与历史已完成待办全部标记跳过，防止一启动给旧消息刷屏回复
  if (baselineTimeMs === null) {
    baselineInitialized = true;
    baselineTimeMs = options.nowMs;
    if (config.taskWatch.autoDoneOnComplete) {
      doneBaselineInitialized = true;
    }

    if (options.dryRun) {
      options.log(
        `[dry-run][初始化基线] 首次运行将把当前 ${groupTasks.length} 条存量未完成待办与 ${completedGroupTasks.length} 条历史已完成待办标记为基线（不回复历史消息）`,
      );
      for (const task of groupTasks) {
        const chatId = task.origin.chatId!;
        const inChat = await botChatCache.hasChat(client, chatId, options.nowMs);
        const chatName = task.origin.chatName ?? botChatCache.getChatName(chatId);
        actions.push({
          type: 'baseline_seeded',
          taskGuid: task.guid,
          summary: task.summary,
          chatId,
          chatName,
          messageId: task.origin.messageId,
          reason: inChat ? 'existing_task_bot_in_chat' : 'existing_task_bot_not_in_chat',
        });
      }
      return {
        dryRun: true,
        baselineInitialized: true,
        doneBaselineInitialized,
        openTasksCount: openTasks.length,
        groupTasksCount: groupTasks.length,
        completedGroupTasksCount: completedGroupTasks.length,
        botChatsCount: botChatCache.size(),
        autoAckSentCount: 0,
        commentRepliesSentCount: 0,
        completeRepliesSentCount: 0,
        skippedCount: groupTasks.length + completedGroupTasks.length,
        failedCount: 0,
        actions,
      };
    }

    store.setBaselineTimeMs(baselineTimeMs);
    if (config.taskWatch.autoDoneOnComplete) {
      store.setDoneBaselineTimeMs(options.nowMs);
    }
    for (const task of groupTasks) {
      const chatId = task.origin.chatId!;
      const chatName = task.origin.chatName ?? botChatCache.getChatName(chatId);
      store.upsertTask({
        taskGuid: task.guid,
        chatId,
        chatName,
        messageId: task.origin.messageId,
        summary: task.summary,
        taskCreatedAtMs: task.createdAtMs,
        ackStatus: 'baseline_existing',
      });
      try {
        const comments = await listTaskComments(client, token.access_token, task.guid);
        for (const comment of comments) {
          store.markCommentProcessed({
            commentId: comment.id,
            taskGuid: task.guid,
            command: 'baseline',
            status: 'baseline_existing',
          });
        }
      } catch {
        // Best-effort baseline comment seeding.
      }
      actions.push({
        type: 'baseline_seeded',
        taskGuid: task.guid,
        summary: task.summary,
        chatId,
        chatName,
        messageId: task.origin.messageId,
      });
    }
    for (const task of completedGroupTasks) {
      const chatId = task.origin.chatId!;
      const chatName = task.origin.chatName ?? botChatCache.getChatName(chatId);
      store.upsertTask({
        taskGuid: task.guid,
        chatId,
        chatName,
        messageId: task.origin.messageId,
        summary: task.summary,
        taskCreatedAtMs: task.createdAtMs,
        ackStatus: 'baseline_existing',
        doneStatus: 'baseline_existing',
      });
      actions.push({
        type: 'baseline_seeded',
        taskGuid: task.guid,
        summary: task.summary,
        chatId,
        chatName,
        messageId: task.origin.messageId,
        reason: 'existing_completed_task',
      });
    }
    options.log(
      `[task-watch] 初始化基线完成：已跳过 ${groupTasks.length} 条存量未完成待办、${completedGroupTasks.length} 条历史已完成待办，当前机器人已加入 ${botChatCache.size()} 个群`,
    );
    return {
      dryRun: false,
      baselineInitialized: true,
      doneBaselineInitialized,
      openTasksCount: openTasks.length,
      groupTasksCount: groupTasks.length,
      completedGroupTasksCount: completedGroupTasks.length,
      botChatsCount: botChatCache.size(),
      autoAckSentCount: 0,
      commentRepliesSentCount: 0,
      completeRepliesSentCount: 0,
      skippedCount: groupTasks.length + completedGroupTasks.length,
      failedCount: 0,
      actions,
    };
  }

  // 按更新时间倒序检查：
  // - 触发器 1（新待办自动收到回执）：仅针对群聊来源待办
  // - 触发器 2（评论区指令）：覆盖群聊来源待办（/reply /done /ack /dm）及带发送人 open_id 的私聊来源待办（/dm）
  const sortedGroupTasks = [...groupTasks].sort(
    (a, b) => (b.updatedAtMs ?? b.createdAtMs ?? 0) - (a.updatedAtMs ?? a.createdAtMs ?? 0),
  );
  const commentEligibleTasks = openTasks
    .filter(
      (task) =>
        (task.origin.isGroup && Boolean(task.origin.chatId) && Boolean(task.origin.messageId)) ||
        Boolean(task.origin.senderId),
    )
    .sort(
      (a, b) => (b.updatedAtMs ?? b.createdAtMs ?? 0) - (a.updatedAtMs ?? a.createdAtMs ?? 0),
    );
  const templates = {
    ackTemplate: config.taskWatch.ackTemplate,
    doneTemplate: config.taskWatch.doneTemplate,
  };

  for (const task of sortedGroupTasks) {
    const chatId = task.origin.chatId!;
    const messageId = task.origin.messageId!;
    const chatName = task.origin.chatName ?? botChatCache.getChatName(chatId);
    const existingTask = store.getTask(task.guid);

    // ===== 触发器 1：监听到新待办时自动发收到回执（仅群聊） =====
    if (!existingTask) {
      const isHistorical =
        task.createdAtMs !== undefined && task.createdAtMs < baselineTimeMs;
      const policy = checkChatPolicy(config, chatId);
      const botInChat = policy.allowed
        ? await botChatCache.hasChat(client, chatId, options.nowMs)
        : false;

      if (isHistorical) {
        skippedCount += 1;
        actions.push({
          type: 'skipped',
          taskGuid: task.guid,
          summary: task.summary,
          chatId,
          chatName,
          messageId,
          reason: 'historical_before_baseline',
        });
        if (!options.dryRun) {
          store.upsertTask({
            taskGuid: task.guid,
            chatId,
            chatName,
            messageId,
            summary: task.summary,
            taskCreatedAtMs: task.createdAtMs,
            ackStatus: 'skipped_historical',
          });
        }
      } else if (!config.taskWatch.autoAck) {
        skippedCount += 1;
        actions.push({
          type: 'skipped',
          taskGuid: task.guid,
          summary: task.summary,
          chatId,
          chatName,
          messageId,
          reason: 'auto_ack_disabled',
        });
        if (!options.dryRun) {
          store.upsertTask({
            taskGuid: task.guid,
            chatId,
            chatName,
            messageId,
            summary: task.summary,
            taskCreatedAtMs: task.createdAtMs,
            ackStatus: 'skipped_auto_ack_disabled',
          });
        }
      } else if (!policy.allowed) {
        skippedCount += 1;
        actions.push({
          type: 'skipped',
          taskGuid: task.guid,
          summary: task.summary,
          chatId,
          chatName,
          messageId,
          reason: policy.reason,
        });
        if (!options.dryRun) {
          store.upsertTask({
            taskGuid: task.guid,
            chatId,
            chatName,
            messageId,
            summary: task.summary,
            taskCreatedAtMs: task.createdAtMs,
            ackStatus: 'skipped_filtered',
          });
        }
      } else if (!botInChat) {
        skippedCount += 1;
        actions.push({
          type: 'skipped',
          taskGuid: task.guid,
          summary: task.summary,
          chatId,
          chatName,
          messageId,
          reason: 'bot_not_in_chat',
        });
        if (!options.dryRun) {
          store.upsertTask({
            taskGuid: task.guid,
            chatId,
            chatName,
            messageId,
            summary: task.summary,
            taskCreatedAtMs: task.createdAtMs,
            ackStatus: 'skipped_bot_not_in_chat',
          });
        }
      } else if (options.dryRun) {
        options.log(
          `[dry-run][拟自动回执] 群=${chatName ?? chatId} | 待办="${task.summary}" | 引用=${messageId} | 内容="${templates.ackTemplate}"`,
        );
        actions.push({
          type: 'auto_ack',
          taskGuid: task.guid,
          summary: task.summary,
          chatId,
          chatName,
          messageId,
          replyText: templates.ackTemplate,
        });
      } else {
        try {
          const replyMsgId = await botQuoteReplyToMessage(client, messageId, templates.ackTemplate);
          store.upsertTask({
            taskGuid: task.guid,
            chatId,
            chatName,
            messageId,
            summary: task.summary,
            taskCreatedAtMs: task.createdAtMs,
            ackStatus: 'sent',
            ackReplyMessageId: replyMsgId,
          });
          autoAckSentCount += 1;
          actions.push({
            type: 'auto_ack',
            taskGuid: task.guid,
            summary: task.summary,
            chatId,
            chatName,
            messageId,
            replyText: templates.ackTemplate,
            replyMessageId: replyMsgId,
          });
          options.log(
            `✅ 已自动发送收到回执 | 群=${chatName ?? chatId} | 待办="${task.summary}" | 引用=${messageId} | reply_id=${replyMsgId ?? 'unknown'} | 内容="${templates.ackTemplate}"`,
          );
        } catch (err) {
          failedCount += 1;
          const errText = formatFeishuApiError(err);
          store.upsertTask({
            taskGuid: task.guid,
            chatId,
            chatName,
            messageId,
            summary: task.summary,
            taskCreatedAtMs: task.createdAtMs,
            ackStatus: 'failed',
          });
          actions.push({
            type: 'error',
            taskGuid: task.guid,
            summary: task.summary,
            chatId,
            chatName,
            messageId,
            reason: errText,
          });
          options.log(
            `❌ 自动发送收到回执失败 | 群=${chatName ?? chatId} | 待办="${task.summary}" | message_id=${messageId} | ${errText}`,
          );
        }
      }
    }
  }

  // ===== 触发器 2：待办评论区指令（/reply、/done、/ack、/dm） =====
  const tasksToCheckComments = commentEligibleTasks.slice(0, options.maxCommentCheckTasks);
  for (const task of tasksToCheckComments) {
    const chatId = task.origin.chatId;
    const messageId = task.origin.messageId;
    const chatName = task.origin.chatName ?? (chatId ? botChatCache.getChatName(chatId) : undefined);

    let comments: TaskCommentItem[];
    try {
      comments = await listTaskComments(client, token.access_token, task.guid);
    } catch (err) {
      if (isTokenExpiredError(err)) {
        throw err;
      }
      if (config.logLevel === 'debug') {
        options.log(
          `[debug] 拉取待办评论失败 task=${task.guid}: ${formatFeishuApiError(err)}`,
        );
      }
      continue;
    }

    let cachedTaskImageAttachments: TaskAttachmentItem[] | undefined;
    let taskImageFetchError: unknown;
    const getUnsentTaskImages = async (strict: boolean): Promise<TaskAttachmentItem[]> => {
      if (cachedTaskImageAttachments === undefined && taskImageFetchError === undefined) {
        try {
          cachedTaskImageAttachments = await listTaskImageAttachments(
            client,
            token.access_token,
            task.guid,
          );
        } catch (err) {
          if (isTokenExpiredError(err)) {
            throw err;
          }
          taskImageFetchError = err;
          cachedTaskImageAttachments = [];
          options.log(
            `⚠️ 拉取待办图片附件失败 task=${task.guid}: ${formatFeishuApiError(err)}`,
          );
        }
      }
      if (strict && taskImageFetchError !== undefined) {
        throw taskImageFetchError;
      }
      return (cachedTaskImageAttachments ?? []).filter((att) => !store.hasSentAttachment(att.guid));
    };

    for (const comment of comments) {
      if (store.hasProcessedComment(comment.id)) {
        continue;
      }

      // 安全校验：仅响应你本人发出的待办评论指令
      if (comment.creatorId && comment.creatorId !== myOpenId) {
        if (!options.dryRun) {
          store.markCommentProcessed({
            commentId: comment.id,
            taskGuid: task.guid,
            command: 'ignored',
            status: 'skipped_not_owner',
          });
        }
        continue;
      }

      const parsedCmd = parseCommentCommand(comment.content, templates);
      if (!parsedCmd) {
        if (!options.dryRun) {
          store.markCommentProcessed({
            commentId: comment.id,
            taskGuid: task.guid,
            command: 'none',
            status: 'skipped_non_command',
          });
        }
        continue;
      }

      // --- 分支 2A：/dm 或 /私聊 -> 机器人单独私聊原发送人（附来源上下文与待办图片附件） ---
      if (parsedCmd.action === 'dm') {
        const recipientOpenId = task.origin.senderId;
        const recipientName = task.origin.senderName;

        if (!recipientOpenId || recipientOpenId === myOpenId) {
          skippedCount += 1;
          const reason = !recipientOpenId ? 'missing_sender_open_id' : 'cannot_dm_self';
          actions.push({
            type: 'skipped',
            taskGuid: task.guid,
            summary: task.summary,
            commentId: comment.id,
            command: parsedCmd.rawCommand,
            reason,
          });
          if (!options.dryRun) {
            store.markCommentProcessed({
              commentId: comment.id,
              taskGuid: task.guid,
              command: parsedCmd.rawCommand,
              status: 'skipped_filtered',
              replyText: parsedCmd.text,
            });
            if (config.taskWatch.feedbackComment) {
              const note = !recipientOpenId
                ? '⚠️ 无法私聊发送：待办描述中未找到原发送人的 open_id。'
                : '⚠️ 无法私聊发送：原发送人为本人，已跳过。';
              try {
                await postTaskFeedbackComment(client, token.access_token, task.guid, note);
              } catch {
                // Best-effort feedback comment.
              }
            }
          }
          continue;
        }

        let unsentImages: TaskAttachmentItem[] = [];
        try {
          unsentImages = await getUnsentTaskImages(parsedCmd.containsInlineImagePlaceholder);
        } catch (err) {
          failedCount += 1;
          const errText = formatFeishuApiError(err);
          if (!options.dryRun) {
            store.markCommentProcessed({
              commentId: comment.id,
              taskGuid: task.guid,
              command: parsedCmd.rawCommand,
              status: 'failed',
              replyText: parsedCmd.text,
            });
            if (config.taskWatch.feedbackComment) {
              try {
                await postTaskFeedbackComment(
                  client,
                  token.access_token,
                  task.guid,
                  `⚠️ 未发送私聊：读取待办附件失败（${errText}），为避免发送 "[Image]" 占位符已拦截。`,
                );
              } catch {
                // Best-effort feedback comment.
              }
            }
          }
          actions.push({
            type: 'error',
            taskGuid: task.guid,
            summary: task.summary,
            recipientOpenId,
            recipientName,
            commentId: comment.id,
            command: parsedCmd.rawCommand,
            reason: errText,
          });
          continue;
        }

        if (!parsedCmd.hasExplicitText && unsentImages.length === 0) {
          skippedCount += 1;
          actions.push({
            type: 'skipped',
            taskGuid: task.guid,
            summary: task.summary,
            recipientOpenId,
            recipientName,
            commentId: comment.id,
            command: parsedCmd.rawCommand,
            reason: 'empty_dm_command',
          });
          if (!options.dryRun) {
            store.markCommentProcessed({
              commentId: comment.id,
              taskGuid: task.guid,
              command: parsedCmd.rawCommand,
              status: 'skipped_non_command',
            });
            if (config.taskWatch.feedbackComment) {
              try {
                await postTaskFeedbackComment(
                  client,
                  token.access_token,
                  task.guid,
                  '⚠️ 未发送私聊：/dm 未填写回复文字，且本待办没有尚未发送的图片附件。请补充文字或先将图片上传到待办上方「附件」区后重试。',
                );
              } catch {
                // Best-effort feedback comment.
              }
            }
          }
          continue;
        }

        if (parsedCmd.containsInlineImagePlaceholder && unsentImages.length === 0) {
          skippedCount += 1;
          actions.push({
            type: 'skipped',
            taskGuid: task.guid,
            summary: task.summary,
            recipientOpenId,
            recipientName,
            commentId: comment.id,
            command: parsedCmd.rawCommand,
            replyText: parsedCmd.text,
            reason: 'inline_image_without_attachment',
          });
          if (options.dryRun) {
            options.log(
              `[dry-run][拦截评论贴图] 收件人=${recipientName ?? recipientOpenId} | 待办="${task.summary}" | 评论包含 [Image] 占位符且无待办图片附件`,
            );
          } else {
            store.markCommentProcessed({
              commentId: comment.id,
              taskGuid: task.guid,
              command: parsedCmd.rawCommand,
              status: 'skipped_inline_image',
              replyText: parsedCmd.text,
            });
            options.log(
              `⚠️ 已拦截含评论贴图占位符的私聊指令（未发给对方）| 收件人=${recipientName ?? recipientOpenId} | 待办="${task.summary}" | comment_id=${comment.id}`,
            );
            if (config.taskWatch.feedbackComment) {
              try {
                await postTaskFeedbackComment(
                  client,
                  token.access_token,
                  task.guid,
                  '⚠️ 未发送私聊：检测到评论中直接粘贴了图片（飞书评论 API 仅返回字面 "[Image]"，无法读取图片本体）。请把图片上传到本待办上方的「附件」区，再重新评论 /dm 你的文字（或直接 /dm 仅发图）即可图文一并私聊对方。',
                );
              } catch {
                // Best-effort feedback comment.
              }
            }
          }
          continue;
        }

        const cleanDmReplyText = parsedCmd.containsInlineImagePlaceholder
          ? stripInlineImagePlaceholders(parsedCmd.text)
          : parsedCmd.text;
        const formattedDmText = formatDmWithContext({
          ownerName: token.name,
          taskSummary: task.summary,
          replyText: cleanDmReplyText,
        });

        if (options.dryRun) {
          const imgSuffix =
            unsentImages.length > 0
              ? ` | 图片=${unsentImages.length}张 (${unsentImages.map((a) => a.name).join(', ')})`
              : '';
          options.log(
            `[dry-run][拟执行私聊指令] 收件人=${recipientName ?? recipientOpenId} (${recipientOpenId}) | 待办="${task.summary}" | 内容="${formattedDmText.replace(/\n/g, ' ')}"${imgSuffix}`,
          );
          actions.push({
            type: 'dm_reply',
            taskGuid: task.guid,
            summary: task.summary,
            recipientOpenId,
            recipientName,
            commentId: comment.id,
            command: parsedCmd.rawCommand,
            replyText: formattedDmText,
            imageCount: unsentImages.length,
          });
          continue;
        }

        try {
          let uploadedImages: UploadedTaskImage[] = [];
          if (unsentImages.length > 0) {
            uploadedImages = await uploadTaskImagesForReply({
              client,
              accessToken: token.access_token,
              attachments: unsentImages,
              downloadAttachment: options.downloadAttachment,
              uploadImage: options.uploadImage,
            });
          }
          const dmPayload = buildOutboundMessagePayload(
            formattedDmText,
            uploadedImages.map((item) => item.imageKey),
          );
          const dmMsgId = await botSendDirectMessage(client, recipientOpenId, dmPayload);
          for (const item of uploadedImages) {
            store.markAttachmentSent({
              attachmentGuid: item.attachment.guid,
              taskGuid: task.guid,
              commentId: comment.id,
              fileName: item.attachment.name,
              imageKey: item.imageKey,
            });
          }
          store.markCommentProcessed({
            commentId: comment.id,
            taskGuid: task.guid,
            command: parsedCmd.rawCommand,
            status: 'sent',
            replyMessageId: dmMsgId,
            replyText: formattedDmText,
          });
          commentRepliesSentCount += 1;
          actions.push({
            type: 'dm_reply',
            taskGuid: task.guid,
            summary: task.summary,
            recipientOpenId,
            recipientName,
            commentId: comment.id,
            command: parsedCmd.rawCommand,
            replyText: formattedDmText,
            replyMessageId: dmMsgId,
            imageCount: uploadedImages.length,
          });
          const imgLogPart = uploadedImages.length > 0 ? ` | 图片=${uploadedImages.length}张` : '';
          options.log(
            `✅ 已按指令私聊发送 | 收件人=${recipientName ?? recipientOpenId} (${recipientOpenId}) | 待办="${task.summary}" | msg_id=${dmMsgId ?? 'unknown'}${imgLogPart} | 内容="${formattedDmText.replace(/\n/g, ' ')}"`,
          );
          if (config.taskWatch.feedbackComment) {
            const imgFeedbackPart =
              uploadedImages.length > 0 ? `（含 ${uploadedImages.length} 张图片）` : '';
            try {
              await postTaskFeedbackComment(
                client,
                token.access_token,
                task.guid,
                `✅ 机器人已私聊发送给「${recipientName ?? recipientOpenId}」${imgFeedbackPart}：\n${formattedDmText}`,
              );
            } catch {
              // Best-effort feedback comment.
            }
          }
        } catch (err) {
          failedCount += 1;
          const errText = formatFeishuApiError(err);
          store.markCommentProcessed({
            commentId: comment.id,
            taskGuid: task.guid,
            command: parsedCmd.rawCommand,
            status: 'failed',
            replyText: formattedDmText,
          });
          actions.push({
            type: 'error',
            taskGuid: task.guid,
            summary: task.summary,
            recipientOpenId,
            recipientName,
            commentId: comment.id,
            command: parsedCmd.rawCommand,
            reason: errText,
          });
          options.log(
            `❌ 指令私聊发送失败 | 收件人=${recipientName ?? recipientOpenId} | 待办="${task.summary}" | comment_id=${comment.id} | ${errText}`,
          );
          if (config.taskWatch.feedbackComment && unsentImages.length > 0) {
            try {
              await postTaskFeedbackComment(
                client,
                token.access_token,
                task.guid,
                `⚠️ 未发送私聊：待办图片附件上传或私聊发送失败（${errText}）。`,
              );
            } catch {
              // Best-effort feedback comment.
            }
          }
        }
        continue;
      }

      // --- 分支 2B：/reply、/reply-img、/done、/ack -> 群聊引用回复（支持待办图片附件） ---
      if (!task.origin.isGroup || !chatId || !messageId) {
        skippedCount += 1;
        actions.push({
          type: 'skipped',
          taskGuid: task.guid,
          summary: task.summary,
          commentId: comment.id,
          command: parsedCmd.rawCommand,
          reason: 'not_a_group_task',
        });
        if (!options.dryRun) {
          store.markCommentProcessed({
            commentId: comment.id,
            taskGuid: task.guid,
            command: parsedCmd.rawCommand,
            status: 'skipped_filtered',
            replyText: parsedCmd.text,
          });
          if (config.taskWatch.feedbackComment) {
            try {
              await postTaskFeedbackComment(
                client,
                token.access_token,
                task.guid,
                '⚠️ 无法回复原群：该待办来自私聊消息，机器人无法进入私人单聊；如需让机器人单独私聊对方，请改用 /dm 回复内容。',
              );
            } catch {
              // Best-effort feedback comment.
            }
          }
        }
        continue;
      }

      const policy = checkChatPolicy(config, chatId);
      const botInChat = policy.allowed
        ? await botChatCache.hasChat(client, chatId, options.nowMs)
        : false;

      if (!policy.allowed || !botInChat) {
        skippedCount += 1;
        const reason = !policy.allowed ? (policy.reason ?? 'filtered') : 'bot_not_in_chat';
        actions.push({
          type: 'skipped',
          taskGuid: task.guid,
          summary: task.summary,
          chatId,
          chatName,
          messageId,
          commentId: comment.id,
          command: parsedCmd.rawCommand,
          reason,
        });
        if (options.dryRun) {
          options.log(
            `[dry-run][跳过指令] 群=${chatName ?? chatId} | 待办="${task.summary}" | 指令=${parsedCmd.rawCommand} | 原因=${reason}`,
          );
        } else {
          store.markCommentProcessed({
            commentId: comment.id,
            taskGuid: task.guid,
            command: parsedCmd.rawCommand,
            status: !policy.allowed ? 'skipped_filtered' : 'skipped_bot_not_in_chat',
            replyText: parsedCmd.text,
          });
          options.log(
            `⚠️ 跳过评论指令（${reason}）| 群=${chatName ?? chatId} | 待办="${task.summary}" | comment_id=${comment.id}`,
          );
          if (config.taskWatch.feedbackComment) {
            const note =
              reason === 'bot_not_in_chat'
                ? `⚠️ 无法回复原群：机器人当前不在群「${chatName ?? chatId}」中，请先将机器人拉入该群后重发指令。`
                : `⚠️ 无法回复原群：群「${chatName ?? chatId}」未通过白名单/黑名单策略（${reason}）。`;
            try {
              await postTaskFeedbackComment(client, token.access_token, task.guid, note);
            } catch {
              // Best-effort feedback comment.
            }
          }
        }
        continue;
      }

      const shouldAttachImages = parsedCmd.action !== 'ack';
      let effectiveUnsentImages: TaskAttachmentItem[] = [];
      if (shouldAttachImages) {
        try {
          effectiveUnsentImages = await getUnsentTaskImages(
            Boolean(parsedCmd.requireImageAttachment || parsedCmd.containsInlineImagePlaceholder),
          );
        } catch (err) {
          failedCount += 1;
          const errText = formatFeishuApiError(err);
          if (!options.dryRun) {
            store.markCommentProcessed({
              commentId: comment.id,
              taskGuid: task.guid,
              command: parsedCmd.rawCommand,
              status: 'failed',
              replyText: parsedCmd.text,
            });
            if (config.taskWatch.feedbackComment) {
              try {
                await postTaskFeedbackComment(
                  client,
                  token.access_token,
                  task.guid,
                  `⚠️ 未发送原群：读取待办附件失败（${errText}），为避免发送异常占位符已拦截。`,
                );
              } catch {
                // Best-effort feedback comment.
              }
            }
          }
          actions.push({
            type: 'error',
            taskGuid: task.guid,
            summary: task.summary,
            chatId,
            chatName,
            messageId,
            commentId: comment.id,
            command: parsedCmd.rawCommand,
            reason: errText,
          });
          continue;
        }
      }

      if (parsedCmd.containsInlineImagePlaceholder && effectiveUnsentImages.length === 0) {
        skippedCount += 1;
        actions.push({
          type: 'skipped',
          taskGuid: task.guid,
          summary: task.summary,
          chatId,
          chatName,
          messageId,
          commentId: comment.id,
          command: parsedCmd.rawCommand,
          replyText: parsedCmd.text,
          reason: 'inline_image_without_attachment',
        });
        if (options.dryRun) {
          options.log(
            `[dry-run][拦截评论贴图] 群=${chatName ?? chatId} | 待办="${task.summary}" | 指令=${parsedCmd.rawCommand} | 评论含 [Image] 占位符且无待办图片附件`,
          );
        } else {
          store.markCommentProcessed({
            commentId: comment.id,
            taskGuid: task.guid,
            command: parsedCmd.rawCommand,
            status: 'skipped_inline_image',
            replyText: parsedCmd.text,
          });
          options.log(
            `⚠️ 已拦截含评论贴图占位符的群回复指令（未发送到原群）| 群=${chatName ?? chatId} | 待办="${task.summary}" | comment_id=${comment.id}`,
          );
          if (config.taskWatch.feedbackComment) {
            try {
              await postTaskFeedbackComment(
                client,
                token.access_token,
                task.guid,
                '⚠️ 未发送原群：检测到评论中直接粘贴了图片（飞书评论 API 仅返回字面 "[Image]"，无法读取图片本体）。请把图片上传到本待办上方的「附件」区，再重新评论 /reply 你的文字（或直接 /reply 仅发图）即可图文一并引用回复原群。',
              );
            } catch {
              // Best-effort feedback comment.
            }
          }
        }
        continue;
      }

      if (parsedCmd.requireImageAttachment && effectiveUnsentImages.length === 0) {
        skippedCount += 1;
        actions.push({
          type: 'skipped',
          taskGuid: task.guid,
          summary: task.summary,
          chatId,
          chatName,
          messageId,
          commentId: comment.id,
          command: parsedCmd.rawCommand,
          replyText: parsedCmd.text,
          reason: 'missing_image_attachment',
        });
        if (options.dryRun) {
          options.log(
            `[dry-run][拦截缺图指令] 群=${chatName ?? chatId} | 待办="${task.summary}" | 指令=${parsedCmd.rawCommand} | 未检测到尚未发送的待办图片附件`,
          );
        } else {
          store.markCommentProcessed({
            commentId: comment.id,
            taskGuid: task.guid,
            command: parsedCmd.rawCommand,
            status: 'skipped_inline_image',
            replyText: parsedCmd.text,
          });
          options.log(
            `⚠️ 已拦截 ${parsedCmd.rawCommand}（无未发送图片附件）| 群=${chatName ?? chatId} | 待办="${task.summary}" | comment_id=${comment.id}`,
          );
          if (config.taskWatch.feedbackComment) {
            try {
              await postTaskFeedbackComment(
                client,
                token.access_token,
                task.guid,
                `⚠️ 未发送原群：使用 ${parsedCmd.rawCommand} 需要先将图片上传到本待办上方的「附件」区（当前没有尚未发送的图片附件，支持 jpg/png/webp/gif 等且 ≤10MB）。上传后请重发指令。`,
              );
            } catch {
              // Best-effort feedback comment.
            }
          }
        }
        continue;
      }

      const isBareReplyWithImages =
        !parsedCmd.hasExplicitText &&
        effectiveUnsentImages.length > 0 &&
        /^\/(reply|回复|reply-img|回复图)$/i.test(parsedCmd.rawCommand);
      const finalReplyText = isBareReplyWithImages
        ? ''
        : parsedCmd.containsInlineImagePlaceholder
          ? stripInlineImagePlaceholders(parsedCmd.text)
          : parsedCmd.text;

      if (options.dryRun) {
        const imgSuffix =
          effectiveUnsentImages.length > 0
            ? ` | 图片=${effectiveUnsentImages.length}张 (${effectiveUnsentImages.map((a) => a.name).join(', ')})`
            : '';
        options.log(
          `[dry-run][拟执行指令回复] 群=${chatName ?? chatId} | 待办="${task.summary}" | 指令=${parsedCmd.rawCommand} | 引用=${messageId} | 回复="${finalReplyText}"${imgSuffix}`,
        );
        actions.push({
          type: 'comment_reply',
          taskGuid: task.guid,
          summary: task.summary,
          chatId,
          chatName,
          messageId,
          commentId: comment.id,
          command: parsedCmd.rawCommand,
          replyText: finalReplyText,
          imageCount: effectiveUnsentImages.length,
        });
        continue;
      }

      try {
        let uploadedImages: UploadedTaskImage[] = [];
        if (effectiveUnsentImages.length > 0) {
          uploadedImages = await uploadTaskImagesForReply({
            client,
            accessToken: token.access_token,
            attachments: effectiveUnsentImages,
            downloadAttachment: options.downloadAttachment,
            uploadImage: options.uploadImage,
          });
        }
        const replyPayload = buildOutboundMessagePayload(
          finalReplyText,
          uploadedImages.map((item) => item.imageKey),
        );
        const replyMsgId = await botQuoteReplyToMessage(client, messageId, replyPayload);
        for (const item of uploadedImages) {
          store.markAttachmentSent({
            attachmentGuid: item.attachment.guid,
            taskGuid: task.guid,
            commentId: comment.id,
            fileName: item.attachment.name,
            imageKey: item.imageKey,
          });
        }
        const storedReplyText =
          finalReplyText || (uploadedImages.length > 0 ? `[图片 x${uploadedImages.length}]` : '');
        store.markCommentProcessed({
          commentId: comment.id,
          taskGuid: task.guid,
          command: parsedCmd.rawCommand,
          status: 'sent',
          replyMessageId: replyMsgId,
          replyText: storedReplyText,
        });
        commentRepliesSentCount += 1;
        actions.push({
          type: 'comment_reply',
          taskGuid: task.guid,
          summary: task.summary,
          chatId,
          chatName,
          messageId,
          commentId: comment.id,
          command: parsedCmd.rawCommand,
          replyText: finalReplyText,
          replyMessageId: replyMsgId,
          imageCount: uploadedImages.length,
        });
        const imgLogPart = uploadedImages.length > 0 ? ` | 图片=${uploadedImages.length}张` : '';
        options.log(
          `✅ 已按指令引用回复原群 | 群=${chatName ?? chatId} | 待办="${task.summary}" | 指令=${parsedCmd.rawCommand} | 引用=${messageId} | reply_id=${replyMsgId ?? 'unknown'}${imgLogPart} | 内容="${storedReplyText}"`,
        );
        if (config.taskWatch.feedbackComment) {
          const feedbackContent =
            uploadedImages.length > 0 && finalReplyText
              ? `✅ 机器人已引用回复原群「${chatName ?? chatId}」（含 ${uploadedImages.length} 张图片）：${finalReplyText}`
              : uploadedImages.length > 0
                ? `✅ 机器人已引用回复原群「${chatName ?? chatId}」：已发送 ${uploadedImages.length} 张图片`
                : `✅ 机器人已引用回复原群「${chatName ?? chatId}」：${finalReplyText}`;
          try {
            await postTaskFeedbackComment(client, token.access_token, task.guid, feedbackContent);
          } catch {
            // Best-effort feedback comment.
          }
        }
      } catch (err) {
        failedCount += 1;
        const errText = formatFeishuApiError(err);
        store.markCommentProcessed({
          commentId: comment.id,
          taskGuid: task.guid,
          command: parsedCmd.rawCommand,
          status: 'failed',
          replyText: finalReplyText,
        });
        actions.push({
          type: 'error',
          taskGuid: task.guid,
          summary: task.summary,
          chatId,
          chatName,
          messageId,
          commentId: comment.id,
          command: parsedCmd.rawCommand,
          reason: errText,
        });
        options.log(
          `❌ 指令回复原群失败 | 群=${chatName ?? chatId} | 待办="${task.summary}" | comment_id=${comment.id} | ${errText}`,
        );
        if (config.taskWatch.feedbackComment && effectiveUnsentImages.length > 0) {
          try {
            await postTaskFeedbackComment(
              client,
              token.access_token,
              task.guid,
              `⚠️ 未发送原群：待办图片附件上传或回复原群失败（${errText}）。`,
            );
          } catch {
            // Best-effort feedback comment.
          }
        }
      }
    }
  }

  // ===== 触发器 3：在飞书里点击「完成任务」时自动引用回复原群 =====
  if (config.taskWatch.autoDoneOnComplete) {
    const doneBaselineTimeMs = store.getDoneBaselineTimeMs();
    if (doneBaselineTimeMs === null) {
      doneBaselineInitialized = true;
      if (options.dryRun) {
        options.log(
          `[dry-run][完成基线初始化] 将跳过当前 ${completedGroupTasks.length} 条历史已完成群聊待办（仅对后续新点击「完成任务」生效）`,
        );
        skippedCount += completedGroupTasks.length;
      } else {
        store.setDoneBaselineTimeMs(options.nowMs);
        for (const task of completedGroupTasks) {
          const chatId = task.origin.chatId!;
          const chatName = task.origin.chatName ?? botChatCache.getChatName(chatId);
          store.upsertTask({
            taskGuid: task.guid,
            chatId,
            chatName,
            messageId: task.origin.messageId,
            summary: task.summary,
            taskCreatedAtMs: task.createdAtMs,
            doneStatus: 'baseline_existing',
          });
        }
        skippedCount += completedGroupTasks.length;
        options.log(
          `[task-watch] 完成任务自动回复基线已初始化：已跳过 ${completedGroupTasks.length} 条历史已完成待办（仅对后续新点击「完成任务」生效）`,
        );
      }
    } else {
      for (const task of completedGroupTasks) {
        const existingTask = store.getTask(task.guid);
        if (existingTask?.doneStatus) {
          continue;
        }
        const chatId = task.origin.chatId!;
        const messageId = task.origin.messageId!;
        const chatName = task.origin.chatName ?? botChatCache.getChatName(chatId);

        const isHistoricalDone =
          task.completedAtMs === undefined || task.completedAtMs < doneBaselineTimeMs;
        if (isHistoricalDone) {
          skippedCount += 1;
          actions.push({
            type: 'skipped',
            taskGuid: task.guid,
            summary: task.summary,
            chatId,
            chatName,
            messageId,
            reason: 'completed_before_done_baseline',
          });
          if (!options.dryRun) {
            store.upsertTask({
              taskGuid: task.guid,
              chatId,
              chatName,
              messageId,
              summary: task.summary,
              taskCreatedAtMs: task.createdAtMs,
              doneStatus: 'skipped_historical',
            });
          }
          continue;
        }

        // 若该待办已通过评论指令 /done 回复过完成话术，避免勾选完成时重复发第二条
        if (store.hasSentDoneComment(task.guid, templates.doneTemplate)) {
          skippedCount += 1;
          actions.push({
            type: 'skipped',
            taskGuid: task.guid,
            summary: task.summary,
            chatId,
            chatName,
            messageId,
            reason: 'already_replied_done_via_comment',
          });
          if (!options.dryRun) {
            store.upsertTask({
              taskGuid: task.guid,
              chatId,
              chatName,
              messageId,
              summary: task.summary,
              taskCreatedAtMs: task.createdAtMs,
              doneStatus: 'skipped_already_replied_done',
            });
          }
          continue;
        }

        const policy = checkChatPolicy(config, chatId);
        const botInChat = policy.allowed
          ? await botChatCache.hasChat(client, chatId, options.nowMs)
          : false;

        if (!policy.allowed || !botInChat) {
          skippedCount += 1;
          const reason = !policy.allowed ? (policy.reason ?? 'filtered') : 'bot_not_in_chat';
          actions.push({
            type: 'skipped',
            taskGuid: task.guid,
            summary: task.summary,
            chatId,
            chatName,
            messageId,
            reason,
          });
          if (!options.dryRun) {
            store.upsertTask({
              taskGuid: task.guid,
              chatId,
              chatName,
              messageId,
              summary: task.summary,
              taskCreatedAtMs: task.createdAtMs,
              doneStatus: !policy.allowed ? 'skipped_filtered' : 'skipped_bot_not_in_chat',
            });
          }
          continue;
        }

        if (options.dryRun) {
          options.log(
            `[dry-run][拟发送完成回复] 群=${chatName ?? chatId} | 待办="${task.summary}" | 引用=${messageId} | 内容="${templates.doneTemplate}"`,
          );
          actions.push({
            type: 'complete_reply',
            taskGuid: task.guid,
            summary: task.summary,
            chatId,
            chatName,
            messageId,
            replyText: templates.doneTemplate,
          });
          continue;
        }

        try {
          const replyMsgId = await botQuoteReplyToMessage(client, messageId, templates.doneTemplate);
          store.upsertTask({
            taskGuid: task.guid,
            chatId,
            chatName,
            messageId,
            summary: task.summary,
            taskCreatedAtMs: task.createdAtMs,
            doneStatus: 'sent',
            doneReplyMessageId: replyMsgId,
          });
          completeRepliesSentCount += 1;
          actions.push({
            type: 'complete_reply',
            taskGuid: task.guid,
            summary: task.summary,
            chatId,
            chatName,
            messageId,
            replyText: templates.doneTemplate,
            replyMessageId: replyMsgId,
          });
          options.log(
            `✅ 任务完成已自动引用回复原群 | 群=${chatName ?? chatId} | 待办="${task.summary}" | 引用=${messageId} | reply_id=${replyMsgId ?? 'unknown'} | 内容="${templates.doneTemplate}"`,
          );
          if (config.taskWatch.feedbackComment) {
            try {
              await postTaskFeedbackComment(
                client,
                token.access_token,
                task.guid,
                `✅ 机器人已引用回复原群「${chatName ?? chatId}」（完成任务自动触发）：${templates.doneTemplate}`,
              );
            } catch {
              // Best-effort feedback comment.
            }
          }
        } catch (err) {
          failedCount += 1;
          const errText = formatFeishuApiError(err);
          store.upsertTask({
            taskGuid: task.guid,
            chatId,
            chatName,
            messageId,
            summary: task.summary,
            taskCreatedAtMs: task.createdAtMs,
            doneStatus: 'failed',
          });
          actions.push({
            type: 'error',
            taskGuid: task.guid,
            summary: task.summary,
            chatId,
            chatName,
            messageId,
            reason: errText,
          });
          options.log(
            `❌ 完成任务自动回复原群失败 | 群=${chatName ?? chatId} | 待办="${task.summary}" | message_id=${messageId} | ${errText}`,
          );
        }
      }
    }
  }

  return {
    dryRun: options.dryRun,
    baselineInitialized,
    doneBaselineInitialized,
    openTasksCount: openTasks.length,
    groupTasksCount: groupTasks.length,
    completedGroupTasksCount: completedGroupTasks.length,
    botChatsCount: botChatCache.size(),
    autoAckSentCount,
    commentRepliesSentCount,
    completeRepliesSentCount,
    skippedCount,
    failedCount,
    actions,
  };
}

export async function pollTaskWatchOnce(
  config: FeishuConfig,
  options: TaskWatchPollOptions = {},
): Promise<TaskWatchPollResult> {
  const dryRun = Boolean(options.dryRun);
  const nowMs = options.nowMs ?? Date.now();
  const log = options.logger ?? createRunLogger(config.taskWatch.logPath, true);
  const client = options.client ?? createFeishuClient(config, { logToStderr: true });
  const botChatCache = options.botChatCache ?? new BotChatMembershipCache();
  const maxCommentCheckTasks = options.maxCommentCheckTasks ?? 30;

  const ownStore = !options.store;
  const store = options.store ?? new TaskWatchStore(config.taskWatch.dbPath);

  try {
    let token = options.token ?? (await ensureValidUserToken(config));
    try {
      return await executeTaskWatchWithToken(config, client, token, store, botChatCache, {
        dryRun,
        nowMs,
        log,
        maxCommentCheckTasks,
        downloadAttachment: options.downloadAttachment,
        uploadImage: options.uploadImage,
      });
    } catch (err) {
      if (!options.token && isTokenExpiredError(err)) {
        log(
          `[task-watch] 检测到 user_access_token 失效 (${formatFeishuApiError(err)})，正在刷新并重试...`,
        );
        token = await ensureValidUserToken(config, { forceRefresh: true });
        return await executeTaskWatchWithToken(config, client, token, store, botChatCache, {
          dryRun,
          nowMs,
          log,
          maxCommentCheckTasks,
          downloadAttachment: options.downloadAttachment,
          uploadImage: options.uploadImage,
        });
      }
      throw err;
    }
  } finally {
    if (ownStore) {
      store.close();
    }
  }
}

export interface RunTaskWatchDaemonOptions {
  pollIntervalSeconds?: number;
  dryRun?: boolean;
}

export async function runTaskWatchDaemon(
  config: FeishuConfig,
  options: RunTaskWatchDaemonOptions = {},
): Promise<void> {
  const pollIntervalSec = options.pollIntervalSeconds ?? config.taskWatch.pollIntervalSeconds;
  const dryRun = Boolean(options.dryRun);
  const log = createRunLogger(config.taskWatch.logPath, true);
  const client = createFeishuClient(config, { logToStderr: true });
  const store = new TaskWatchStore(config.taskWatch.dbPath);
  const botChatCache = new BotChatMembershipCache();

  let stopping = false;
  let running = false;
  let timer: NodeJS.Timeout | undefined;

  log(
    `[task-watch] 启动待办监听与原群自动回复服务：interval=${pollIntervalSec}s, autoAck=${config.taskWatch.autoAck}, autoDoneOnComplete=${config.taskWatch.autoDoneOnComplete}, allowedChats=${config.taskWatch.allowedChatIds.length || 'ALL_BOT_CHATS'}, dryRun=${dryRun}, db=${store.dbPath}, log=${config.taskWatch.logPath}`,
  );

  const runCycle = async () => {
    if (running || stopping) return;
    running = true;
    try {
      const result = await pollTaskWatchOnce(config, {
        dryRun,
        client,
        store,
        botChatCache,
        logger: log,
      });
      if (
        result.autoAckSentCount > 0 ||
        result.commentRepliesSentCount > 0 ||
        result.completeRepliesSentCount > 0 ||
        result.failedCount > 0 ||
        dryRun
      ) {
        log(
          `[task-watch] 本轮完成：未完成待办=${result.openTasksCount}, 群聊待办=${result.groupTasksCount}, 机器人所在群=${result.botChatsCount}, 自动回执=${result.autoAckSentCount}, 指令回复=${result.commentRepliesSentCount}, 完成回复=${result.completeRepliesSentCount}, 失败=${result.failedCount}`,
        );
      }
    } catch (err) {
      log(`❌ 本轮待办监听失败：${formatFeishuApiError(err)}`);
    } finally {
      running = false;
    }
  };

  await runCycle();

  await new Promise<void>((resolve) => {
    const shutdown = (signal: string) => {
      if (stopping) return;
      stopping = true;
      if (timer) clearInterval(timer);
      log(`[task-watch] 收到 ${signal}，正在安全退出...`);
      store.close();
      resolve();
    };

    process.once('SIGINT', () => shutdown('SIGINT'));
    process.once('SIGTERM', () => shutdown('SIGTERM'));

    timer = setInterval(() => {
      void runCycle();
    }, pollIntervalSec * 1000);
  });
}
