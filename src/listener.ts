#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type * as lark from '@larksuiteoapi/node-sdk';
import { loadConfig, type FeishuConfig } from './config.js';
import { createEventDispatcher, createFeishuClient, createFeishuWSClient } from './client.js';
import { getBotInfo } from './operations.js';
import { EventDeduplicator, EventStore, type StoredEvent } from './store.js';
import { handleIncomingMessage, parseMessageContent } from './handlers/messageHandler.js';

export interface ListenerHandle {
  client: lark.Client;
  wsClient: lark.WSClient;
  store: EventStore;
  stop: () => void;
}

export interface StartListenerOptions {
  config?: FeishuConfig;
  exitOnReady?: boolean;
  readyTimeoutMs?: number;
}

function nowIso(): string {
  return new Date().toISOString();
}

function formatLogPrefix(tag: string): string {
  return `[${nowIso()}] [${tag}]`;
}

export async function startFeishuListener(
  options: StartListenerOptions = {},
): Promise<ListenerHandle> {
  const config = options.config ?? loadConfig();
  const client = createFeishuClient(config);
  const store = new EventStore(config.dataDir);
  const dedup = new EventDeduplicator();

  try {
    const botInfo = await getBotInfo(client);
    if (botInfo.code === 0 && botInfo.bot) {
      console.log(
        `${formatLogPrefix('feishu-listener')} 凭证校验成功: app="${botInfo.bot.app_name ?? config.appId}" open_id=${botInfo.bot.open_id ?? 'unknown'}`,
      );
    } else {
      console.warn(
        `${formatLogPrefix('feishu-listener')} 获取机器人信息返回异常: code=${botInfo.code} msg=${botInfo.msg}`,
      );
    }
  } catch (err) {
    console.warn(
      `${formatLogPrefix('feishu-listener')} 启动前获取机器人信息失败（仍将尝试建立长连接）:`,
      err instanceof Error ? err.message : err,
    );
  }

  const recordSimpleEvent = (
    eventType: string,
    payload: Record<string, any>,
    summary: string,
  ): void => {
    const eventId = typeof payload?.event_id === 'string' ? payload.event_id : undefined;
    if (dedup.isDuplicate(eventId)) {
      return;
    }

    const stored: StoredEvent = {
      receivedAt: nowIso(),
      eventType,
      eventId,
      chatId: typeof payload?.chat_id === 'string' ? payload.chat_id : undefined,
      messageId: typeof payload?.message_id === 'string' ? payload.message_id : undefined,
      payload,
    };

    store.append(stored);
    console.log(`${formatLogPrefix(eventType)} ${summary}`);
  };

  const dispatcher = createEventDispatcher(config).register({
    'im.message.receive_v1': async (data: any) => {
      const eventId = typeof data?.event_id === 'string' ? data.event_id : undefined;
      const message = data?.message ?? {};
      const messageId = typeof message.message_id === 'string' ? message.message_id : '';
      const chatId = typeof message.chat_id === 'string' ? message.chat_id : '';
      const chatType = typeof message.chat_type === 'string' ? message.chat_type : undefined;
      const messageType = typeof message.message_type === 'string' ? message.message_type : 'unknown';
      const rawContent = typeof message.content === 'string' ? message.content : '';
      const senderOpenId =
        typeof data?.sender?.sender_id?.open_id === 'string'
          ? data.sender.sender_id.open_id
          : undefined;

      const dedupKey = eventId || messageId;
      if (dedup.isDuplicate(dedupKey)) {
        return;
      }

      const parsed = parseMessageContent(messageType, rawContent);

      const stored: StoredEvent = {
        receivedAt: nowIso(),
        eventType: 'im.message.receive_v1',
        eventId,
        messageId: messageId || undefined,
        chatId: chatId || undefined,
        chatType,
        senderOpenId,
        messageType,
        text: parsed.text,
        payload: data,
      };
      store.append(stored);

      console.log(
        `${formatLogPrefix('im.message.receive_v1')} chat_type=${chatType ?? '-'} chat_id=${chatId || '-'} sender=${senderOpenId ?? '-'} msg_id=${messageId || '-'} type=${messageType} text=${JSON.stringify(parsed.text)}`,
      );

      // 异步执行自定义处理逻辑，避免阻塞飞书 3 秒事件 ACK 超时
      if (messageId && chatId) {
        void handleIncomingMessage({
          client,
          config,
          eventId,
          messageId,
          chatId,
          chatType,
          senderOpenId,
          parsed,
          rawEvent: data,
        }).catch((err: unknown) => {
          console.error(
            `${formatLogPrefix('handler-error')} 处理消息 ${messageId} 失败:`,
            err instanceof Error ? err.message : err,
          );
        });
      }
    },

    'im.message.reaction.created_v1': async (data: any) => {
      const emoji = data?.reaction_type?.emoji_type ?? 'unknown';
      const msgId = data?.message_id ?? '-';
      const userId = data?.user_id?.open_id ?? '-';
      recordSimpleEvent(
        'im.message.reaction.created_v1',
        data,
        `msg_id=${msgId} emoji=${emoji} user=${userId}`,
      );
    },

    'im.message.reaction.deleted_v1': async (data: any) => {
      const emoji = data?.reaction_type?.emoji_type ?? 'unknown';
      const msgId = data?.message_id ?? '-';
      const userId = data?.user_id?.open_id ?? '-';
      recordSimpleEvent(
        'im.message.reaction.deleted_v1',
        data,
        `msg_id=${msgId} emoji=${emoji} user=${userId}`,
      );
    },

    'im.chat.member.bot.added_v1': async (data: any) => {
      const chatId = data?.chat_id ?? '-';
      const name = data?.name ?? '';
      recordSimpleEvent(
        'im.chat.member.bot.added_v1',
        data,
        `机器人被拉入群聊 chat_id=${chatId} name=${JSON.stringify(name)}`,
      );
    },

    'im.chat.member.bot.deleted_v1': async (data: any) => {
      const chatId = data?.chat_id ?? '-';
      const name = data?.name ?? '';
      recordSimpleEvent(
        'im.chat.member.bot.deleted_v1',
        data,
        `机器人被移出群聊 chat_id=${chatId} name=${JSON.stringify(name)}`,
      );
    },

    'im.message.message_read_v1': async (data: any) => {
      const reader = data?.reader?.reader_id?.open_id ?? '-';
      const count = Array.isArray(data?.message_id_list) ? data.message_id_list.length : 0;
      recordSimpleEvent(
        'im.message.message_read_v1',
        data,
        `reader=${reader} read_messages=${count}`,
      );
    },

    p2p_chat_create: async (data: any) => {
      recordSimpleEvent(
        'p2p_chat_create',
        data,
        `单聊创建 chat_id=${data?.chat_id ?? '-'} user=${data?.user?.open_id ?? '-'}`,
      );
    },
  });

  let readyResolve: (() => void) | undefined;
  let readyReject: ((err: Error) => void) | undefined;
  const readyPromise = new Promise<void>((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });

  const wsClient = createFeishuWSClient(config, {
    onReady: () => {
      console.log(
        `${formatLogPrefix('feishu-ws')} 长连接已建立！事件日志落盘路径: ${store.filePath}`,
      );
      readyResolve?.();
    },
    onReconnecting: () => {
      console.warn(`${formatLogPrefix('feishu-ws')} 连接断开，正在自动重连...`);
    },
    onReconnected: () => {
      console.log(`${formatLogPrefix('feishu-ws')} 长连接已重新建立。`);
    },
    onError: (err: Error) => {
      console.error(`${formatLogPrefix('feishu-ws')} 长连接发生错误:`, err.message);
      readyReject?.(err);
    },
  });

  const stop = (): void => {
    wsClient.close({ force: true });
  };

  console.log(
    `${formatLogPrefix('feishu-listener')} 正在通过 WebSocket 长连接接入 ${config.domainUrl} (appId=${config.appId})...`,
  );

  await wsClient.start({ eventDispatcher: dispatcher });

  if (options.exitOnReady) {
    const timeoutMs = options.readyTimeoutMs ?? 15_000;
    await Promise.race([
      readyPromise,
      new Promise<never>((_, reject) => {
        setTimeout(
          () => reject(new Error(`等待 WebSocket 握手超时（${timeoutMs}ms）`)),
          timeoutMs,
        );
      }),
    ]);
    const status = wsClient.getConnectionStatus();
    console.log(
      `${formatLogPrefix('feishu-ws')} 连通性自检通过: ${JSON.stringify(status)}`,
    );
    stop();
  }

  return { client, wsClient, store, stop };
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url));
}

if (isMainModule()) {
  const exitOnReady = process.argv.includes('--check');

  startFeishuListener({ exitOnReady })
    .then((handle) => {
      if (exitOnReady) {
        process.exit(0);
      }

      const shutdown = (signal: string) => {
        console.log(`${formatLogPrefix('feishu-listener')} 收到 ${signal}，正在关闭飞书长连接...`);
        handle.stop();
        process.exit(0);
      };

      process.on('SIGINT', () => shutdown('SIGINT'));
      process.on('SIGTERM', () => shutdown('SIGTERM'));
    })
    .catch((err: unknown) => {
      console.error(
        `${formatLogPrefix('feishu-listener')} 启动失败:`,
        err instanceof Error ? err.message : err,
      );
      process.exit(1);
    });
}
