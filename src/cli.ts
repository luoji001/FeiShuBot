#!/usr/bin/env node
import { loadConfig } from './config.js';
import { createFeishuClient } from './client.js';
import { EventStore } from './store.js';
import { runAtMeCli } from './atMeTodo/cli.js';
import { runTaskWatchCli } from './taskWatch/cli.js';
import {
  addReaction,
  createBitableRecord,
  createDocument,
  getBotInfo,
  getChat,
  getDocument,
  listBitableRecords,
  listBitableTables,
  listChats,
  listMessages,
  listWikiNodes,
  listWikiSpaces,
  rawRequest,
  readDocumentRawContent,
  replyTextMessage,
  sendRawMessage,
  sendTextMessage,
  type ReceiveIdType,
} from './operations.js';

interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx !== -1) {
        flags[token.slice(2, eqIdx)] = token.slice(eqIdx + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(token);
    }
  }

  return { positionals, flags };
}

function getStringFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const value = flags[key];
  return typeof value === 'string' ? value : undefined;
}

function requireStringFlag(flags: Record<string, string | boolean>, key: string): string {
  const value = getStringFlag(flags, key);
  if (!value) {
    throw new Error(`缺少必填参数 --${key}`);
  }
  return value;
}

function getNumberFlag(flags: Record<string, string | boolean>, key: string): number | undefined {
  const raw = getStringFlag(flags, key);
  if (raw === undefined) return undefined;
  const num = Number(raw);
  if (!Number.isFinite(num)) {
    throw new Error(`参数 --${key} 必须是数字，收到: ${raw}`);
  }
  return num;
}

function printJson(data: unknown): void {
  console.log(JSON.stringify(data, null, 2));
}

function printHelp(): void {
  console.log(`飞书 CLI 操作工具（feishu-bridge）

用法:
  npm run cli -- <command> [options]

基础与监控:
  health                                  检查应用凭证连通性与机器人信息
  events [--limit 20] [--type <t>] [--chat <chat_id>]
                                          查看监听服务写入 data/events.jsonl 的最近事件

会话与消息:
  chats [--limit 20] [--page-token <t>]   列出机器人所在的群聊
  chat --chat-id <oc_xxx>                 查看单个群聊详情
  messages --chat-id <oc_xxx> [--limit 20] [--sort asc|desc]
                                          拉取指定群聊历史消息
  send --to <id> [--to-type chat_id|open_id|user_id|union_id|email] --text "内容"
                                          发送文本消息（默认 to-type=chat_id）
  send-raw --to <id> [--to-type chat_id] --msg-type <type> --content '<json>'
                                          发送任意类型的原始消息（如 interactive 卡片、post 富文本）
  reply --message-id <om_xxx> --text "内容" [--in-thread]
                                          回复指定消息
  react --message-id <om_xxx> --emoji <THUMBSUP>
                                          给指定消息贴表情回应

云文档与知识库:
  doc-meta --doc-id <doc_token>           获取新版云文档元信息
  doc-read --doc-id <doc_token>           读取新版云文档纯文本内容
  doc-create --title "标题" [--folder-token <token>]
                                          创建新版云文档
  wiki-spaces [--limit 20]                列出知识库空间
  wiki-nodes --space-id <id> [--parent <node_token>] [--limit 20]
                                          列出知识库节点

多维表格:
  bitable-tables --app-token <token> [--limit 20]
                                          列出多维表格数据表
  bitable-records --app-token <token> --table-id <tbl_xxx> [--limit 20]
                                          查询多维表格记录
  bitable-add --app-token <token> --table-id <tbl_xxx> --fields '{"字段":"值"}'
                                          新增多维表格记录

通用 OpenAPI 调用:
  api --method GET|POST|PUT|PATCH|DELETE --url /open-apis/... [--params '<json>'] [--data '<json>']
                                          直接调用任意飞书 OpenAPI（自动注入 tenant_access_token）

@我 / 私聊自动建待办（用户身份）:
  atme auth [--scope "..."] [--no-open]   首次 OAuth 授权登录（自动获取 refresh_token 与 open_id）
  atme once [--dry-run] [--lookback 600]  执行一次扫描（强烈建议先加 --dry-run）
  atme run [--interval 30] [--lookback 600]
                                          常驻轮询自动建飞书待办
  atme status [--limit 10]                查看授权状态与 SQLite 去重库记录

待办监听与原群机器人引用回复（task-watch）:
  taskwatch once [--dry-run] [--json]     执行一轮待办监听扫描
  taskwatch run [--interval 5]            常驻监听新待办自动回执与评论指令 (/reply /done /ack)
  taskwatch status [--limit 10]           查看机器人所在群、监听基线与回复记录
`);
}

async function main(): Promise<void> {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const command = positionals[0];

  if (!command || command === 'help' || flags.help || flags.h) {
    printHelp();
    return;
  }

  if (command === 'atme') {
    await runAtMeCli(process.argv.slice(3));
    return;
  }

  if (command === 'taskwatch') {
    await runTaskWatchCli(process.argv.slice(3));
    return;
  }

  const config = loadConfig();

  if (command === 'events') {
    const store = new EventStore(config.dataDir);
    const events = store.readRecent({
      limit: getNumberFlag(flags, 'limit') ?? 20,
      eventType: getStringFlag(flags, 'type'),
      chatId: getStringFlag(flags, 'chat'),
    });
    printJson({
      file: store.filePath,
      count: events.length,
      events,
    });
    return;
  }

  const client = createFeishuClient(config, { logToStderr: true });

  switch (command) {
    case 'health': {
      const botInfo = await getBotInfo(client);
      printJson({
        ok: botInfo.code === 0,
        domain: config.domainUrl,
        appId: config.appId,
        bot: botInfo.bot ?? null,
        code: botInfo.code,
        msg: botInfo.msg,
      });
      break;
    }

    case 'chats': {
      const res = await listChats(client, {
        pageSize: getNumberFlag(flags, 'limit'),
        pageToken: getStringFlag(flags, 'page-token'),
      });
      printJson(res);
      break;
    }

    case 'chat': {
      const chatId = requireStringFlag(flags, 'chat-id');
      const res = await getChat(client, chatId);
      printJson(res);
      break;
    }

    case 'messages': {
      const chatId = requireStringFlag(flags, 'chat-id');
      const sortRaw = getStringFlag(flags, 'sort')?.toLowerCase();
      const sortType =
        sortRaw === 'asc'
          ? 'ByCreateTimeAsc'
          : sortRaw === 'desc'
            ? 'ByCreateTimeDesc'
            : undefined;
      const res = await listMessages(client, {
        containerId: chatId,
        pageSize: getNumberFlag(flags, 'limit'),
        pageToken: getStringFlag(flags, 'page-token'),
        startTime: getStringFlag(flags, 'start-time'),
        endTime: getStringFlag(flags, 'end-time'),
        sortType,
      });
      printJson(res);
      break;
    }

    case 'send': {
      const receiveId = requireStringFlag(flags, 'to');
      const text = requireStringFlag(flags, 'text');
      const receiveIdType = (getStringFlag(flags, 'to-type') ?? 'chat_id') as ReceiveIdType;
      const res = await sendTextMessage(client, { receiveId, receiveIdType, text });
      printJson(res);
      break;
    }

    case 'send-raw': {
      const receiveId = requireStringFlag(flags, 'to');
      const msgType = requireStringFlag(flags, 'msg-type');
      const content = requireStringFlag(flags, 'content');
      const receiveIdType = (getStringFlag(flags, 'to-type') ?? 'chat_id') as ReceiveIdType;
      const res = await sendRawMessage(client, { receiveId, receiveIdType, msgType, content });
      printJson(res);
      break;
    }

    case 'reply': {
      const messageId = requireStringFlag(flags, 'message-id');
      const text = requireStringFlag(flags, 'text');
      const replyInThread = Boolean(flags['in-thread']);
      const res = await replyTextMessage(client, { messageId, text, replyInThread });
      printJson(res);
      break;
    }

    case 'react': {
      const messageId = requireStringFlag(flags, 'message-id');
      const emojiType = requireStringFlag(flags, 'emoji');
      const res = await addReaction(client, { messageId, emojiType });
      printJson(res);
      break;
    }

    case 'doc-meta': {
      const docId = requireStringFlag(flags, 'doc-id');
      printJson(await getDocument(client, docId));
      break;
    }

    case 'doc-read': {
      const docId = requireStringFlag(flags, 'doc-id');
      printJson(await readDocumentRawContent(client, docId));
      break;
    }

    case 'doc-create': {
      const title = requireStringFlag(flags, 'title');
      const folderToken = getStringFlag(flags, 'folder-token');
      printJson(await createDocument(client, { title, folderToken }));
      break;
    }

    case 'wiki-spaces': {
      printJson(
        await listWikiSpaces(client, {
          pageSize: getNumberFlag(flags, 'limit'),
          pageToken: getStringFlag(flags, 'page-token'),
        }),
      );
      break;
    }

    case 'wiki-nodes': {
      const spaceId = requireStringFlag(flags, 'space-id');
      printJson(
        await listWikiNodes(client, {
          spaceId,
          parentNodeToken: getStringFlag(flags, 'parent'),
          pageSize: getNumberFlag(flags, 'limit'),
          pageToken: getStringFlag(flags, 'page-token'),
        }),
      );
      break;
    }

    case 'bitable-tables': {
      const appToken = requireStringFlag(flags, 'app-token');
      printJson(
        await listBitableTables(client, {
          appToken,
          pageSize: getNumberFlag(flags, 'limit'),
          pageToken: getStringFlag(flags, 'page-token'),
        }),
      );
      break;
    }

    case 'bitable-records': {
      const appToken = requireStringFlag(flags, 'app-token');
      const tableId = requireStringFlag(flags, 'table-id');
      printJson(
        await listBitableRecords(client, {
          appToken,
          tableId,
          pageSize: getNumberFlag(flags, 'limit'),
          pageToken: getStringFlag(flags, 'page-token'),
        }),
      );
      break;
    }

    case 'bitable-add': {
      const appToken = requireStringFlag(flags, 'app-token');
      const tableId = requireStringFlag(flags, 'table-id');
      const fieldsRaw = requireStringFlag(flags, 'fields');
      const fields = JSON.parse(fieldsRaw) as Record<string, unknown>;
      printJson(await createBitableRecord(client, { appToken, tableId, fields }));
      break;
    }

    case 'api': {
      const method = (getStringFlag(flags, 'method') ?? 'GET').toUpperCase() as
        | 'GET'
        | 'POST'
        | 'PUT'
        | 'PATCH'
        | 'DELETE';
      const url = requireStringFlag(flags, 'url');
      const paramsRaw = getStringFlag(flags, 'params');
      const dataRaw = getStringFlag(flags, 'data');
      const res = await rawRequest(client, {
        method,
        url,
        params: paramsRaw ? (JSON.parse(paramsRaw) as Record<string, unknown>) : undefined,
        data: dataRaw ? JSON.parse(dataRaw) : undefined,
      });
      printJson(res);
      break;
    }

    default:
      throw new Error(`未知命令: ${command}。运行 "npm run cli -- help" 查看可用命令。`);
  }
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`[feishu-cli] 执行失败: ${message}`);
  if (err && typeof err === 'object' && 'response' in err) {
    const resp = (err as { response?: { status?: number; data?: unknown } }).response;
    if (resp?.data) {
      console.error(JSON.stringify(resp.data, null, 2));
    }
  }
  process.exit(1);
});
