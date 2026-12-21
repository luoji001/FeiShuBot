import fs from 'node:fs';
import path from 'node:path';
import * as lark from '@larksuiteoapi/node-sdk';
import type { AtMeSearchMode, FeishuConfig } from '../config.js';
import { createFeishuClient } from '../client.js';
import { parseMessageContent } from '../handlers/messageHandler.js';
import { ensureValidUserToken, type StoredUserToken } from './oauth.js';
import { SeenMessageStore } from './seenStore.js';
import {
  buildChatAppLink,
  buildTodoDescription,
  deriveClientToken,
  extractTodoSummary,
  formatBeijingTime,
} from './summarizer.js';

export type MessageSourceType = 'at_me' | 'p2p';

export interface SearchHit {
  messageId: string;
  source: MessageSourceType;
  chatId?: string;
  chatName?: string;
  threadId?: string;
  fromId?: string;
  senderType?: string;
  msgType?: string;
  createTimeMs?: number;
  displayInfo?: string;
  isP2pChat?: boolean;
}

export interface AtMeCandidate {
  messageId: string;
  source: MessageSourceType;
  chatId?: string;
  chatName?: string;
  senderId?: string;
  senderName: string;
  senderType?: string;
  msgType: string;
  rawText: string;
  createTimeMs?: number;
  chatLink?: string;
  summary: string;
  description: string;
  clientToken: string;
  alreadySeen: boolean;
}

export interface ThreadDiscoveryCacheEntry {
  fetchedAtMs: number;
  threadIds: string[];
}

export interface PollOnceOptions {
  dryRun?: boolean;
  lookbackSeconds?: number;
  searchMode?: AtMeSearchMode;
  nowMs?: number;
  client?: lark.Client;
  seenStore?: SeenMessageStore;
  token?: StoredUserToken;
  logger?: (line: string) => void;
  threadDiscoveryCache?: Map<string, ThreadDiscoveryCacheEntry>;
}

export interface PollCycleResult {
  dryRun: boolean;
  searchBackendUsed: 'chat_scan' | 'im_v1' | 'search_v2';
  effectiveLookbackSeconds: number;
  threadsScanned: number;
  windowStartSec: number;
  windowEndSec: number;
  scannedCount: number;
  matchedCount: number;
  skippedSeenCount: number;
  createdCount: number;
  failedCount: number;
  candidates: AtMeCandidate[];
  createdTasks: Array<{ messageId: string; taskGuid: string; summary: string }>;
  errors: Array<{ messageId?: string; error: string }>;
}

export interface FeishuApiErrorInfo {
  status?: number;
  code?: number;
  msg: string;
}

const TOKEN_INVALID_CODES = new Set([99991663, 99991668, 99991677, 20005]);

export function parseFeishuTimestampMs(raw: string | number | undefined): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const num = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(num) || num <= 0) return undefined;
  // 10 位为秒级时间戳，13 位为毫秒级时间戳
  return num < 1e11 ? Math.floor(num * 1000) : Math.floor(num);
}

export function extractFeishuApiError(err: unknown): FeishuApiErrorInfo {
  const unwrap = (item: unknown): FeishuApiErrorInfo | null => {
    if (!item || typeof item !== 'object') return null;
    const obj = item as Record<string, unknown>;

    if (typeof obj.code === 'number' && obj.code !== 0) {
      return {
        code: obj.code,
        msg: typeof obj.msg === 'string' ? obj.msg : JSON.stringify(obj),
      };
    }

    if (obj.response && typeof obj.response === 'object') {
      const resp = obj.response as { status?: number; data?: unknown };
      const data = resp.data;
      if (data && typeof data === 'object') {
        const d = data as Record<string, unknown>;
        return {
          status: resp.status,
          code: typeof d.code === 'number' ? d.code : undefined,
          msg:
            typeof d.msg === 'string'
              ? d.msg
              : typeof d.error_description === 'string'
                ? d.error_description
                : JSON.stringify(d),
        };
      }
      if (typeof data === 'string' && data.trim()) {
        return { status: resp.status, msg: data.trim() };
      }
      if (resp.status) {
        return { status: resp.status, msg: `HTTP ${resp.status}` };
      }
    }

    return null;
  };

  if (Array.isArray(err)) {
    for (const part of err) {
      const found = unwrap(part);
      if (found) return found;
    }
  }

  const direct = unwrap(err);
  if (direct) return direct;

  if (err instanceof Error) {
    return { msg: err.message };
  }
  return { msg: String(err) };
}

export function formatFeishuApiError(err: unknown): string {
  const info = extractFeishuApiError(err);
  const parts: string[] = [];
  if (info.code !== undefined) parts.push(`code=${info.code}`);
  if (info.status !== undefined) parts.push(`http=${info.status}`);
  parts.push(info.msg);
  return parts.join(' ');
}

function isTokenExpiredError(err: unknown): boolean {
  const info = extractFeishuApiError(err);
  return (
    info.status === 401 ||
    (info.code !== undefined && TOKEN_INVALID_CODES.has(info.code))
  );
}

export function createRunLogger(runLogPath: string, alsoConsole = true): (line: string) => void {
  fs.mkdirSync(path.dirname(runLogPath), { recursive: true });
  return (line: string) => {
    const stamped = `[${new Date().toISOString()}] ${line}`;
    try {
      fs.appendFileSync(runLogPath, `${stamped}\n`, 'utf8');
    } catch {
      // Avoid crashing daemon on transient log write issues.
    }
    if (alsoConsole) {
      console.log(stamped);
    }
  };
}

function mergeSearchHits(hits: SearchHit[]): SearchHit[] {
  const byId = new Map<string, SearchHit>();
  for (const hit of hits) {
    if (!hit.messageId) continue;
    const existing = byId.get(hit.messageId);
    if (!existing) {
      byId.set(hit.messageId, hit);
    } else {
      // 合并补充元数据；若是私聊同时被 @，保持 p2p 标记或已有非空字段
      byId.set(hit.messageId, {
        ...existing,
        source: existing.source === 'p2p' || hit.source === 'p2p' ? 'p2p' : existing.source,
        chatId: existing.chatId ?? hit.chatId,
        fromId: existing.fromId ?? hit.fromId,
        msgType: existing.msgType ?? hit.msgType,
        createTimeMs: existing.createTimeMs ?? hit.createTimeMs,
        displayInfo: existing.displayInfo ?? hit.displayInfo,
        isP2pChat: existing.isP2pChat ?? hit.isP2pChat,
      });
    }
  }
  return Array.from(byId.values());
}

async function runImV1SearchQuery(
  client: lark.Client,
  accessToken: string,
  source: MessageSourceType,
  filter: {
    time_range: { start_time: string; end_time: string };
    is_at_me?: boolean;
    at_chatter_ids?: string[];
    chat_type?: 'group' | 'p2p';
    exclude_from_types?: Array<'user' | 'bot'>;
  },
  maxPages = 5,
): Promise<SearchHit[]> {
  const results: SearchHit[] = [];
  let pageToken: string | undefined;

  for (let page = 0; page < maxPages; page += 1) {
    const res = await client.im.v1.message.search(
      {
        params: {
          page_size: 50,
          user_id_type: 'open_id',
          ...(pageToken ? { page_token: pageToken } : {}),
        },
        data: {
          filter,
        },
      },
      lark.withUserAccessToken(accessToken),
    );

    if (res.code !== undefined && res.code !== 0) {
      const errObj = { code: res.code, msg: res.msg ?? 'im.v1.message.search failed' };
      throw errObj;
    }

    const items = res.data?.items ?? [];
    for (const item of items) {
      const messageId = item.meta_data?.message_id ?? item.id;
      if (!messageId) continue;
      results.push({
        messageId,
        source: item.meta_data?.is_p2p_chat ? 'p2p' : source,
        chatId: item.meta_data?.chat_id,
        fromId: item.meta_data?.from_id,
        msgType: item.meta_data?.type,
        createTimeMs: parseFeishuTimestampMs(item.meta_data?.create_time),
        displayInfo: item.display_info,
        isP2pChat: item.meta_data?.is_p2p_chat,
      });
    }

    if (!res.data?.has_more || !res.data?.page_token) {
      break;
    }
    pageToken = res.data.page_token;
  }

  return results;
}

async function searchWithImV1(
  client: lark.Client,
  accessToken: string,
  myOpenId: string,
  windowStartSec: number,
  windowEndSec: number,
  excludeBots: boolean,
): Promise<SearchHit[]> {
  const timeRange = {
    start_time: String(windowStartSec),
    end_time: String(windowEndSec),
  };
  const commonFilter = excludeBots
    ? { time_range: timeRange, exclude_from_types: ['bot' as const] }
    : { time_range: timeRange };

  let atHits: SearchHit[];
  try {
    atHits = await runImV1SearchQuery(client, accessToken, 'at_me', {
      ...commonFilter,
      is_at_me: true,
    });
  } catch (err) {
    // 若租户不支持 is_at_me 字段，退回使用 at_chatter_ids=[myOpenId]
    const info = extractFeishuApiError(err);
    if (info.status === 400 || (info.code !== undefined && info.code !== 0 && !isTokenExpiredError(err))) {
      atHits = await runImV1SearchQuery(client, accessToken, 'at_me', {
        ...commonFilter,
        at_chatter_ids: [myOpenId],
      });
    } else {
      throw err;
    }
  }

  const p2pHits = await runImV1SearchQuery(client, accessToken, 'p2p', {
    ...commonFilter,
    chat_type: 'p2p',
  });

  return mergeSearchHits([...atHits, ...p2pHits]);
}

async function runSearchV2Query(
  client: lark.Client,
  accessToken: string,
  source: MessageSourceType,
  data: {
    query: string;
    at_chatter_ids?: string[];
    chat_type?: 'group_chat' | 'p2p_chat';
    from_type?: 'user' | 'bot';
    start_time: string;
    end_time: string;
  },
  maxPages = 5,
): Promise<SearchHit[]> {
  const results: SearchHit[] = [];
  let pageToken: string | undefined;

  for (let page = 0; page < maxPages; page += 1) {
    const res = await client.search.v2.message.create(
      {
        params: {
          user_id_type: 'open_id',
          page_size: 50,
          ...(pageToken ? { page_token: pageToken } : {}),
        },
        data,
      },
      lark.withUserAccessToken(accessToken),
    );

    if (res.code !== undefined && res.code !== 0) {
      throw { code: res.code, msg: res.msg ?? 'search.v2.message.create failed' };
    }

    const items = res.data?.items ?? [];
    for (const messageId of items) {
      if (!messageId) continue;
      results.push({ messageId, source });
    }

    if (!res.data?.has_more || !res.data?.page_token) {
      break;
    }
    pageToken = res.data.page_token;
  }

  return results;
}

async function searchWithSearchV2(
  client: lark.Client,
  accessToken: string,
  myOpenId: string,
  windowStartSec: number,
  windowEndSec: number,
  excludeBots: boolean,
): Promise<SearchHit[]> {
  const baseData = {
    query: '',
    start_time: String(windowStartSec),
    end_time: String(windowEndSec),
    ...(excludeBots ? { from_type: 'user' as const } : {}),
  };

  const atHits = await runSearchV2Query(client, accessToken, 'at_me', {
    ...baseData,
    at_chatter_ids: [myOpenId],
  });

  const p2pHits = await runSearchV2Query(client, accessToken, 'p2p', {
    ...baseData,
    chat_type: 'p2p_chat',
  });

  return mergeSearchHits([...atHits, ...p2pHits]);
}

interface ActiveChatItem {
  chat_id?: string;
  name?: string;
  chat_mode?: string;
}

interface ChatListResponse {
  code?: number;
  msg?: string;
  data?: {
    items?: ActiveChatItem[];
  };
}

export function resolveEffectiveLookbackSeconds(params: {
  explicitLookbackSeconds?: number;
  baseLookbackSeconds: number;
  maxCatchupSeconds: number;
  lastSuccessPollMs: number | null;
  nowMs: number;
}): { effectiveLookbackSeconds: number; gapSeconds: number | null; isCatchup: boolean } {
  if (params.explicitLookbackSeconds !== undefined) {
    return {
      effectiveLookbackSeconds: params.explicitLookbackSeconds,
      gapSeconds: null,
      isCatchup: params.explicitLookbackSeconds > params.baseLookbackSeconds,
    };
  }
  if (params.lastSuccessPollMs !== null && params.nowMs > params.lastSuccessPollMs) {
    const gapSeconds = Math.ceil((params.nowMs - params.lastSuccessPollMs) / 1000);
    const expanded = Math.min(
      params.maxCatchupSeconds,
      Math.max(params.baseLookbackSeconds, gapSeconds + 120),
    );
    return {
      effectiveLookbackSeconds: expanded,
      gapSeconds,
      isCatchup: expanded > params.baseLookbackSeconds,
    };
  }
  return {
    effectiveLookbackSeconds: params.baseLookbackSeconds,
    gapSeconds: null,
    isCatchup: false,
  };
}

/**
 * 实时直扫最近活跃的群聊与私聊（GET /open-apis/im/v1/chats?types=p2p,group&sort_type=ByActiveTimeDesc
 * + GET /open-apis/im/v1/messages），并可选深入扫描活跃群聊的话题楼中楼回复（container_id_type=thread），
 * 完全绕过飞书 search/v2/message 搜索索引延迟。
 */
async function searchWithChatScan(
  client: lark.Client,
  accessToken: string,
  myOpenId: string,
  windowStartSec: number,
  windowEndSec: number,
  options: {
    excludeBots: boolean;
    scanTopChats: number;
    scanThreads: boolean;
    scanMaxThreads: number;
    isCatchup: boolean;
    nowMs: number;
    chatNameCache: Map<string, string | undefined>;
    threadDiscoveryCache: Map<string, ThreadDiscoveryCacheEntry>;
    log: (line: string) => void;
    debugMode: boolean;
  },
): Promise<{ hits: SearchHit[]; threadsScanned: number }> {
  const effectiveTopChats = options.isCatchup
    ? Math.min(50, options.scanTopChats * 2)
    : Math.max(1, Math.min(options.scanTopChats, 50));

  const chatRes = await client.request<ChatListResponse>(
    {
      method: 'GET',
      url: '/open-apis/im/v1/chats',
      params: {
        page_size: effectiveTopChats,
        sort_type: 'ByActiveTimeDesc',
        types: 'p2p,group',
        user_id_type: 'open_id',
      },
    },
    lark.withUserAccessToken(accessToken),
  );

  if (chatRes.code !== undefined && chatRes.code !== 0) {
    throw { code: chatRes.code, msg: chatRes.msg ?? 'im.v1.chats list failed' };
  }

  const chats = (chatRes.data?.items ?? []).filter((c) => Boolean(c.chat_id));
  for (const chat of chats) {
    if (chat.chat_id && chat.name) {
      options.chatNameCache.set(chat.chat_id, chat.name);
    }
  }

  const hits: SearchHit[] = [];
  const discoveredThreads = new Map<string, { chatId: string; chatName?: string }>();
  const batchSize = 5;
  const maxChatPages = options.isCatchup ? 5 : 1;
  const chatPageSize = options.isCatchup ? 50 : 20;
  const threadDiscoveryGroupLimit = options.isCatchup ? 10 : 6;
  const threadDiscoveryCacheTtlMs = 30_000;
  let groupOrdinal = 0;

  const chatsWithOrdinal = chats.map((chat) => {
    const isP2p = chat.chat_mode === 'p2p';
    const ordinal = isP2p ? -1 : groupOrdinal++;
    return { chat, isP2p, groupIndex: ordinal };
  });

  for (let i = 0; i < chatsWithOrdinal.length; i += batchSize) {
    const batch = chatsWithOrdinal.slice(i, i + batchSize);
    const batchResults = await Promise.all(
      batch.map(async ({ chat, isP2p, groupIndex }) => {
        const chatId = chat.chat_id!;
        const matched: SearchHit[] = [];
        const localThreadIds: string[] = [];

        try {
          let pageToken: string | undefined;
          for (let page = 0; page < maxChatPages; page += 1) {
            const msgRes = await client.im.v1.message.list(
              {
                params: {
                  container_id_type: 'chat',
                  container_id: chatId,
                  start_time: String(windowStartSec),
                  end_time: String(windowEndSec),
                  sort_type: 'ByCreateTimeDesc',
                  page_size: chatPageSize,
                  ...(pageToken ? { page_token: pageToken } : {}),
                },
              },
              lark.withUserAccessToken(accessToken),
            );

            if (msgRes.code !== undefined && msgRes.code !== 0) {
              if (options.debugMode) {
                options.log(
                  `[debug] chat_scan 跳过会话 ${chat.name ?? chatId}: code=${msgRes.code} ${msgRes.msg ?? ''}`,
                );
              }
              break;
            }

            for (const msg of msgRes.data?.items ?? []) {
              if (!isP2p && msg.thread_id) {
                localThreadIds.push(msg.thread_id);
              }
              if (!msg.message_id || msg.deleted || msg.msg_type === 'system') {
                continue;
              }
              const senderId = msg.sender?.id;
              const senderType = msg.sender?.sender_type;
              if (senderId && senderId === myOpenId) {
                continue;
              }
              if (options.excludeBots && senderType === 'app') {
                continue;
              }

              const mentionsMe = (msg.mentions ?? []).some((m) => m.id === myOpenId);
              if (!isP2p && !mentionsMe) {
                continue;
              }

              let preview = '';
              if (msg.body?.content) {
                const parsed = parseMessageContent(msg.msg_type ?? 'text', msg.body.content);
                preview = replaceMentionsInText(parsed.text, msg.mentions);
              }

              matched.push({
                messageId: msg.message_id,
                source: isP2p ? 'p2p' : 'at_me',
                chatId,
                chatName: chat.name || undefined,
                threadId: msg.thread_id || undefined,
                fromId: senderId,
                senderType,
                msgType: msg.msg_type,
                createTimeMs: parseFeishuTimestampMs(msg.create_time),
                displayInfo: preview,
                isP2pChat: isP2p,
              });
            }

            if (!msgRes.data?.has_more || !msgRes.data?.page_token) {
              break;
            }
            pageToken = msgRes.data.page_token;
          }

          // 发现近期旧话题（根消息早于当前窗口，但楼中楼刚有新回复导致该群跃升到活跃榜前列）
          if (
            options.scanThreads &&
            !isP2p &&
            groupIndex >= 0 &&
            groupIndex < threadDiscoveryGroupLimit
          ) {
            const cached = options.threadDiscoveryCache.get(chatId);
            if (cached && options.nowMs - cached.fetchedAtMs < threadDiscoveryCacheTtlMs) {
              localThreadIds.push(...cached.threadIds);
            } else {
              const rootRes = await client.im.v1.message.list(
                {
                  params: {
                    container_id_type: 'chat',
                    container_id: chatId,
                    sort_type: 'ByCreateTimeDesc',
                    page_size: 20,
                  },
                },
                lark.withUserAccessToken(accessToken),
              );
              const rootThreads: string[] = [];
              if (rootRes.code === undefined || rootRes.code === 0) {
                for (const m of rootRes.data?.items ?? []) {
                  if (m.thread_id && !rootThreads.includes(m.thread_id)) {
                    rootThreads.push(m.thread_id);
                  }
                }
              }
              options.threadDiscoveryCache.set(chatId, {
                fetchedAtMs: options.nowMs,
                threadIds: rootThreads,
              });
              localThreadIds.push(...rootThreads);
            }
          }
        } catch (err) {
          if (isTokenExpiredError(err)) {
            throw err;
          }
          if (options.debugMode) {
            options.log(
              `[debug] chat_scan 拉取会话消息失败 ${chat.name ?? chatId}: ${formatFeishuApiError(err)}`,
            );
          }
        }

        return { matched, chatId, chatName: chat.name || undefined, localThreadIds };
      }),
    );

    for (const part of batchResults) {
      hits.push(...part.matched);
      for (const tid of part.localThreadIds) {
        if (!discoveredThreads.has(tid)) {
          discoveredThreads.set(tid, { chatId: part.chatId, chatName: part.chatName });
        }
      }
    }
  }

  let threadsScanned = 0;
  if (options.scanThreads && discoveredThreads.size > 0) {
    const windowStartMs = windowStartSec * 1000;
    const maxThreads = options.isCatchup
      ? Math.min(40, options.scanMaxThreads * 2)
      : options.scanMaxThreads;
    const threadEntries = Array.from(discoveredThreads.entries()).slice(0, maxThreads);
    const threadPageSize = options.isCatchup ? 50 : 20;

    for (let i = 0; i < threadEntries.length; i += batchSize) {
      const batch = threadEntries.slice(i, i + batchSize);
      const batchThreadHits = await Promise.all(
        batch.map(async ([threadId, meta]) => {
          const matched: SearchHit[] = [];
          try {
            // 飞书 thread 容器不支持 start_time / end_time，必须按时间倒序拉取后在客户端按时间窗过滤
            const tRes = await client.im.v1.message.list(
              {
                params: {
                  container_id_type: 'thread',
                  container_id: threadId,
                  sort_type: 'ByCreateTimeDesc',
                  page_size: threadPageSize,
                },
              },
              lark.withUserAccessToken(accessToken),
            );
            threadsScanned += 1;

            if (tRes.code !== undefined && tRes.code !== 0) {
              if (options.debugMode) {
                options.log(
                  `[debug] chat_scan 跳过话题 ${threadId}: code=${tRes.code} ${tRes.msg ?? ''}`,
                );
              }
              return matched;
            }

            for (const msg of tRes.data?.items ?? []) {
              const createdMs = parseFeishuTimestampMs(msg.create_time);
              if (createdMs !== undefined && createdMs < windowStartMs) {
                break;
              }
              if (!msg.message_id || msg.deleted || msg.msg_type === 'system') {
                continue;
              }
              const senderId = msg.sender?.id;
              const senderType = msg.sender?.sender_type;
              if (senderId && senderId === myOpenId) {
                continue;
              }
              if (options.excludeBots && senderType === 'app') {
                continue;
              }
              const mentionsMe = (msg.mentions ?? []).some((m) => m.id === myOpenId);
              if (!mentionsMe) {
                continue;
              }

              let preview = '';
              if (msg.body?.content) {
                const parsed = parseMessageContent(msg.msg_type ?? 'text', msg.body.content);
                preview = replaceMentionsInText(parsed.text, msg.mentions);
              }

              matched.push({
                messageId: msg.message_id,
                source: 'at_me',
                chatId: msg.chat_id ?? meta.chatId,
                chatName: meta.chatName,
                threadId,
                fromId: senderId,
                senderType,
                msgType: msg.msg_type,
                createTimeMs: createdMs,
                displayInfo: preview,
                isP2pChat: false,
              });
            }
          } catch (err) {
            if (isTokenExpiredError(err)) {
              throw err;
            }
            if (options.debugMode) {
              options.log(
                `[debug] chat_scan 拉取话题回复失败 ${threadId}: ${formatFeishuApiError(err)}`,
              );
            }
          }
          return matched;
        }),
      );

      for (const part of batchThreadHits) {
        hits.push(...part);
      }
    }
  }

  return { hits: mergeSearchHits(hits), threadsScanned };
}

function replaceMentionsInText(
  text: string,
  mentions?: Array<{ key?: string; id?: string; name?: string }>,
): string {
  if (!mentions || mentions.length === 0) return text;
  let result = text;
  for (const mention of mentions) {
    if (!mention.key) continue;
    const replacement = mention.name ? `@${mention.name}` : '';
    result = result.split(mention.key).join(replacement);
  }
  return result;
}

async function enrichHitToCandidate(
  client: lark.Client,
  config: FeishuConfig,
  accessToken: string,
  myOpenId: string,
  myName: string | undefined,
  hit: SearchHit,
  windowStartMs: number,
  chatNameCache: Map<string, string | undefined>,
  alreadySeen: boolean,
  log: (line: string) => void,
): Promise<AtMeCandidate | null> {
  let msgType = hit.msgType ?? 'text';
  let rawText = hit.displayInfo ?? '';
  let chatId = hit.chatId;
  let senderId = hit.fromId;
  let senderName: string | undefined = hit.source === 'p2p' ? hit.chatName : undefined;
  let senderType: string | undefined = hit.senderType;
  let createTimeMs = hit.createTimeMs;

  try {
    const res = await client.im.v1.message.get(
      {
        path: { message_id: hit.messageId },
        params: {
          user_id_type: 'open_id',
          with_sender_name: true,
        },
      },
      lark.withUserAccessToken(accessToken),
    );

    if (res.code === 0 || res.code === undefined) {
      const detail = res.data?.items?.[0];
      if (detail) {
        if (detail.deleted) {
          return null;
        }
        msgType = detail.msg_type ?? msgType;
        if (msgType === 'system') {
          return null;
        }
        chatId = detail.chat_id ?? chatId;
        senderId = detail.sender?.id ?? senderId;
        senderType = detail.sender?.sender_type ?? senderType;
        senderName =
          detail.sender?.sender_name ??
          detail.sender?.sender_i18n_names?.zh_cn ??
          detail.sender?.sender_i18n_names?.en_us ??
          senderName;
        createTimeMs = parseFeishuTimestampMs(detail.create_time) ?? createTimeMs;

        if (detail.body?.content) {
          const parsed = parseMessageContent(msgType, detail.body.content);
          rawText = replaceMentionsInText(parsed.text, detail.mentions);
        }
      }
    } else if (config.logLevel === 'debug') {
      log(`[debug] 拉取消息详情返回非 0 (${hit.messageId}): code=${res.code} ${res.msg ?? ''}`);
    }
  } catch (err) {
    if (config.logLevel === 'debug') {
      log(`[debug] 拉取消息详情失败，回退使用搜索预览 (${hit.messageId}): ${formatFeishuApiError(err)}`);
    }
  }

  // 过滤自己发出的消息（如自己给别人发私聊、或自己 @ 自己）
  if (senderId && senderId === myOpenId) {
    return null;
  }

  // 过滤系统消息与可选的机器人消息
  if (msgType === 'system') {
    return null;
  }
  if (config.atMeTodo.excludeBots && senderType === 'app') {
    return null;
  }

  // 时间窗口兜底校验（容忍 60 秒时钟偏移）
  if (createTimeMs !== undefined && createTimeMs < windowStartMs - 60_000) {
    return null;
  }

  // 可选获取群名（优先使用 chat_scan 已带回或缓存的群名）
  let chatName: string | undefined = hit.source !== 'p2p' ? hit.chatName : undefined;
  if (!chatName && chatId && hit.source !== 'p2p') {
    if (chatNameCache.has(chatId)) {
      chatName = chatNameCache.get(chatId);
    } else {
      try {
        const chatRes = await client.im.v1.chat.get(
          { path: { chat_id: chatId } },
          lark.withUserAccessToken(accessToken),
        );
        chatName = chatRes.data?.name || undefined;
      } catch {
        chatName = undefined;
      }
      chatNameCache.set(chatId, chatName);
    }
  }

  const displaySender = senderName || senderId || '飞书联系人';
  const chatLink = buildChatAppLink(config.appLinkBaseUrl, chatId);
  const summary = extractTodoSummary(displaySender, rawText, { myName });
  const description = buildTodoDescription({
    messageId: hit.messageId,
    source: hit.source,
    senderName: displaySender,
    senderId,
    chatId,
    chatName,
    createTimeMs,
    rawText,
    chatLink,
  });

  return {
    messageId: hit.messageId,
    source: hit.source,
    chatId,
    chatName,
    senderId,
    senderName: displaySender,
    senderType,
    msgType,
    rawText,
    createTimeMs,
    chatLink,
    summary,
    description,
    clientToken: deriveClientToken(hit.messageId),
    alreadySeen,
  };
}

/**
 * 仅调用飞书 Task V2 创建待办并指派给自己；不回复、不修改、不添加发送人为协作者。
 */
export async function createFeishuTodoForCandidate(
  client: lark.Client,
  accessToken: string,
  myOpenId: string,
  candidate: AtMeCandidate,
): Promise<{ taskGuid: string; summary: string }> {
  const res = await client.task.v2.task.create(
    {
      params: {
        user_id_type: 'open_id',
      },
      data: {
        summary: candidate.summary,
        description: candidate.description,
        client_token: candidate.clientToken,
        members: [
          {
            id: myOpenId,
            type: 'user',
            role: 'assignee',
          },
        ],
      },
    },
    lark.withUserAccessToken(accessToken),
  );

  if (res.code !== undefined && res.code !== 0) {
    throw { code: res.code, msg: res.msg ?? 'task.v2.task.create failed' };
  }

  const taskGuid = res.data?.task?.guid ?? '';
  if (!taskGuid) {
    throw new Error(`创建待办未返回 task.guid: ${JSON.stringify(res)}`);
  }

  return {
    taskGuid,
    summary: res.data?.task?.summary ?? candidate.summary,
  };
}

async function executePollWithToken(
  config: FeishuConfig,
  client: lark.Client,
  token: StoredUserToken,
  seenStore: SeenMessageStore,
  options: {
    dryRun: boolean;
    explicitLookbackSeconds?: number;
    searchMode: AtMeSearchMode;
    nowMs: number;
    log: (line: string) => void;
    chatNameCache: Map<string, string | undefined>;
    threadDiscoveryCache: Map<string, ThreadDiscoveryCacheEntry>;
  },
): Promise<PollCycleResult> {
  const myOpenId = config.atMeTodo.myOpenId ?? token.open_id;
  if (!myOpenId) {
    throw new Error(
      '缺少 my_open_id：请重新运行 "npm run atme:auth" 自动获取，或在 .env 中设置 FEISHU_MY_OPEN_ID。',
    );
  }

  const lastSuccessPollMs = seenStore.getLastSuccessPollMs();
  const { effectiveLookbackSeconds, gapSeconds, isCatchup } = resolveEffectiveLookbackSeconds({
    explicitLookbackSeconds: options.explicitLookbackSeconds,
    baseLookbackSeconds: config.atMeTodo.lookbackSeconds,
    maxCatchupSeconds: config.atMeTodo.maxCatchupSeconds,
    lastSuccessPollMs,
    nowMs: options.nowMs,
  });

  if (isCatchup && gapSeconds !== null) {
    options.log(
      `[at-me-todo] 检测到休眠/断网间隔 ${gapSeconds}s，自动扩大回溯窗口至 ${effectiveLookbackSeconds}s 进行补扫`,
    );
  }

  const windowEndSec = Math.floor(options.nowMs / 1000);
  const windowStartSec = Math.max(0, windowEndSec - effectiveLookbackSeconds);
  const windowStartMs = windowStartSec * 1000;

  let hits: SearchHit[] = [];
  let threadsScanned = 0;
  let backendUsed: 'chat_scan' | 'im_v1' | 'search_v2' = 'chat_scan';

  const runChatScan = () =>
    searchWithChatScan(client, token.access_token, myOpenId, windowStartSec, windowEndSec, {
      excludeBots: config.atMeTodo.excludeBots,
      scanTopChats: config.atMeTodo.scanTopChats,
      scanThreads: config.atMeTodo.scanThreads,
      scanMaxThreads: config.atMeTodo.scanMaxThreads,
      isCatchup,
      nowMs: options.nowMs,
      chatNameCache: options.chatNameCache,
      threadDiscoveryCache: options.threadDiscoveryCache,
      log: options.log,
      debugMode: config.logLevel === 'debug',
    });

  if (options.searchMode === 'chat_scan') {
    const scanRes = await runChatScan();
    hits = scanRes.hits;
    threadsScanned = scanRes.threadsScanned;
    backendUsed = 'chat_scan';
  } else if (options.searchMode === 'im_v1') {
    hits = await searchWithImV1(
      client,
      token.access_token,
      myOpenId,
      windowStartSec,
      windowEndSec,
      config.atMeTodo.excludeBots,
    );
    backendUsed = 'im_v1';
  } else if (options.searchMode === 'search_v2') {
    hits = await searchWithSearchV2(
      client,
      token.access_token,
      myOpenId,
      windowStartSec,
      windowEndSec,
      config.atMeTodo.excludeBots,
    );
    backendUsed = 'search_v2';
  } else {
    // auto: 优先活跃会话实时直扫 chat_scan（零搜索索引延迟 + 话题楼中楼），失败时回退 search_v2 -> im_v1
    try {
      const scanRes = await runChatScan();
      hits = scanRes.hits;
      threadsScanned = scanRes.threadsScanned;
      backendUsed = 'chat_scan';
    } catch (scanErr) {
      if (isTokenExpiredError(scanErr)) {
        throw scanErr;
      }
      const scanErrText = formatFeishuApiError(scanErr);
      options.log(
        `[at-me-todo] chat_scan 实时扫描失败 (${scanErrText})，自动尝试回退 search.v2.message`,
      );
      try {
        hits = await searchWithSearchV2(
          client,
          token.access_token,
          myOpenId,
          windowStartSec,
          windowEndSec,
          config.atMeTodo.excludeBots,
        );
        backendUsed = 'search_v2';
      } catch (v2Err) {
        if (isTokenExpiredError(v2Err)) {
          throw v2Err;
        }
        const v2ErrText = formatFeishuApiError(v2Err);
        options.log(
          `[at-me-todo] search.v2.message 搜索失败 (${v2ErrText})，自动尝试回退 im.v1.message.search`,
        );
        try {
          hits = await searchWithImV1(
            client,
            token.access_token,
            myOpenId,
            windowStartSec,
            windowEndSec,
            config.atMeTodo.excludeBots,
          );
          backendUsed = 'im_v1';
        } catch (imErr) {
          if (isTokenExpiredError(imErr)) {
            throw imErr;
          }
          throw new Error(
            `搜索失败：chat_scan -> (${scanErrText})；search/v2/message -> (${v2ErrText})；im/v1/messages/search -> (${formatFeishuApiError(imErr)})`,
          );
        }
      }
    }
  }

  const candidates: AtMeCandidate[] = [];
  for (const hit of hits) {
    const alreadySeen = seenStore.has(hit.messageId);
    const candidate = await enrichHitToCandidate(
      client,
      config,
      token.access_token,
      myOpenId,
      token.name,
      hit,
      windowStartMs,
      options.chatNameCache,
      alreadySeen,
      options.log,
    );
    if (candidate) {
      candidates.push(candidate);
    }
  }

  // 按发送时间升序处理
  candidates.sort((a, b) => (a.createTimeMs ?? 0) - (b.createTimeMs ?? 0));

  let skippedSeenCount = 0;
  let createdCount = 0;
  let failedCount = 0;
  const createdTasks: Array<{ messageId: string; taskGuid: string; summary: string }> = [];
  const errors: Array<{ messageId?: string; error: string }> = [];

  for (const candidate of candidates) {
    const sourceTag = candidate.source === 'p2p' ? '私聊' : '@我';
    if (candidate.alreadySeen) {
      skippedSeenCount += 1;
      if (options.dryRun) {
        options.log(
          `[dry-run][已处理跳过] [${sourceTag}] ${candidate.senderName} | ${candidate.summary} | message_id=${candidate.messageId}`,
        );
      }
      continue;
    }

    if (options.dryRun) {
      options.log(
        `[dry-run][命中待建] [${sourceTag}] ${formatBeijingTime(candidate.createTimeMs)} | 发送人=${candidate.senderName} | 建议标题="${candidate.summary}" | 原文="${candidate.rawText.replace(/\s+/g, ' ').slice(0, 120)}" | message_id=${candidate.messageId}`,
      );
      continue;
    }

    try {
      const created = await createFeishuTodoForCandidate(
        client,
        token.access_token,
        myOpenId,
        candidate,
      );
      seenStore.markSeen({
        messageId: candidate.messageId,
        source: candidate.source,
        chatId: candidate.chatId,
        senderId: candidate.senderId,
        taskGuid: created.taskGuid,
        summary: created.summary,
      });
      createdCount += 1;
      createdTasks.push({
        messageId: candidate.messageId,
        taskGuid: created.taskGuid,
        summary: created.summary,
      });
      options.log(
        `✅ 已建待办 [${sourceTag}] task_guid=${created.taskGuid} | 标题="${created.summary}" | 发送人=${candidate.senderName} | message_id=${candidate.messageId}`,
      );
    } catch (err) {
      failedCount += 1;
      const errText = formatFeishuApiError(err);
      errors.push({ messageId: candidate.messageId, error: errText });
      options.log(
        `❌ 建待办失败 [${sourceTag}] message_id=${candidate.messageId} | 标题="${candidate.summary}" | ${errText}`,
      );
    }
  }

  if (!options.dryRun && failedCount === 0) {
    seenStore.setLastSuccessPollMs(options.nowMs);
  }

  return {
    dryRun: options.dryRun,
    searchBackendUsed: backendUsed,
    effectiveLookbackSeconds,
    threadsScanned,
    windowStartSec,
    windowEndSec,
    scannedCount: hits.length,
    matchedCount: candidates.length,
    skippedSeenCount,
    createdCount,
    failedCount,
    candidates,
    createdTasks,
    errors,
  };
}

export async function pollAtMeTodoOnce(
  config: FeishuConfig,
  options: PollOnceOptions = {},
): Promise<PollCycleResult> {
  const dryRun = Boolean(options.dryRun);
  const explicitLookbackSeconds = options.lookbackSeconds;
  const searchMode = options.searchMode ?? config.atMeTodo.searchMode;
  const nowMs = options.nowMs ?? Date.now();
  const log = options.logger ?? createRunLogger(config.atMeTodo.runLogPath, true);
  const client = options.client ?? createFeishuClient(config, { logToStderr: true });

  const ownStore = !options.seenStore;
  const seenStore = options.seenStore ?? new SeenMessageStore(config.atMeTodo.seenDbPath);
  const chatNameCache = new Map<string, string | undefined>();
  const threadDiscoveryCache =
    options.threadDiscoveryCache ?? new Map<string, ThreadDiscoveryCacheEntry>();

  try {
    let token = options.token ?? (await ensureValidUserToken(config));
    try {
      return await executePollWithToken(config, client, token, seenStore, {
        dryRun,
        explicitLookbackSeconds,
        searchMode,
        nowMs,
        log,
        chatNameCache,
        threadDiscoveryCache,
      });
    } catch (err) {
      // 如果收到 token 失效错误且允许自动刷新，强制刷新一次后重试
      if (!options.token && isTokenExpiredError(err)) {
        log(`[at-me-todo] 检测到 user_access_token 失效 (${formatFeishuApiError(err)})，正在刷新并重试...`);
        token = await ensureValidUserToken(config, { forceRefresh: true });
        return await executePollWithToken(config, client, token, seenStore, {
          dryRun,
          explicitLookbackSeconds,
          searchMode,
          nowMs,
          log,
          chatNameCache,
          threadDiscoveryCache,
        });
      }
      throw err;
    }
  } finally {
    if (ownStore) {
      seenStore.close();
    }
  }
}

export interface RunDaemonOptions {
  pollIntervalSeconds?: number;
  lookbackSeconds?: number;
  searchMode?: AtMeSearchMode;
  dryRun?: boolean;
}

export async function runAtMeTodoDaemon(
  config: FeishuConfig,
  options: RunDaemonOptions = {},
): Promise<void> {
  const pollIntervalSec = options.pollIntervalSeconds ?? config.atMeTodo.pollIntervalSeconds;
  const lookbackSec = options.lookbackSeconds ?? config.atMeTodo.lookbackSeconds;
  const searchMode = options.searchMode ?? config.atMeTodo.searchMode;
  const dryRun = Boolean(options.dryRun);

  if (lookbackSec <= pollIntervalSec) {
    console.warn(
      `[at-me-todo] 警告：lookbackSeconds(${lookbackSec}s) <= pollIntervalSeconds(${pollIntervalSec}s)，建议 lookback 大于轮询间隔以留出重叠。`,
    );
  }

  const log = createRunLogger(config.atMeTodo.runLogPath, true);
  const client = createFeishuClient(config, { logToStderr: true });
  const seenStore = new SeenMessageStore(config.atMeTodo.seenDbPath);
  const threadDiscoveryCache = new Map<string, ThreadDiscoveryCacheEntry>();

  let stopping = false;
  let running = false;
  let timer: NodeJS.Timeout | undefined;

  log(
    `[at-me-todo] 启动常驻服务：interval=${pollIntervalSec}s, lookback=${lookbackSec}s, maxCatchup=${config.atMeTodo.maxCatchupSeconds}s, scanThreads=${config.atMeTodo.scanThreads}(max=${config.atMeTodo.scanMaxThreads}), searchMode=${searchMode}, dryRun=${dryRun}, seenDb=${seenStore.dbPath}, log=${config.atMeTodo.runLogPath}`,
  );

  const runCycle = async () => {
    if (running || stopping) return;
    running = true;
    try {
      const result = await pollAtMeTodoOnce(config, {
        dryRun,
        lookbackSeconds: options.lookbackSeconds,
        searchMode,
        client,
        seenStore,
        logger: log,
        threadDiscoveryCache,
      });
      if (result.createdCount > 0 || result.failedCount > 0 || dryRun) {
        log(
          `[at-me-todo] 本轮完成 (${result.searchBackendUsed}, lookback=${result.effectiveLookbackSeconds}s, threads=${result.threadsScanned})：扫描=${result.scannedCount}, 命中=${result.matchedCount}, 已跳过=${result.skippedSeenCount}, 新建=${result.createdCount}, 失败=${result.failedCount}`,
        );
      }
    } catch (err) {
      log(`❌ 本轮轮询失败：${formatFeishuApiError(err)}`);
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
      log(`[at-me-todo] 收到 ${signal}，正在安全退出...`);
      seenStore.close();
      resolve();
    };

    process.once('SIGINT', () => shutdown('SIGINT'));
    process.once('SIGTERM', () => shutdown('SIGTERM'));

    timer = setInterval(() => {
      void runCycle();
    }, pollIntervalSec * 1000);
  });
}
