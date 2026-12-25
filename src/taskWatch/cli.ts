#!/usr/bin/env node
import { loadConfig } from '../config.js';
import { createFeishuClient } from '../client.js';
import { formatFeishuApiError } from '../atMeTodo/service.js';
import {
  BotChatMembershipCache,
  pollTaskWatchOnce,
  runTaskWatchDaemon,
} from './service.js';
import { TaskWatchStore } from './store.js';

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

function getNumberFlag(flags: Record<string, string | boolean>, key: string): number | undefined {
  const raw = getStringFlag(flags, key);
  if (raw === undefined) return undefined;
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error(`参数 --${key} 必须是正数，收到: ${raw}`);
  }
  return num;
}

function printHelp(): void {
  console.log(`飞书待办监听与原群机器人自动引用回复服务（task-watch）

用法:
  npm run taskwatch:dry-run                  干跑一次：查看待办监听与拟触发的回执/指令，不发群消息
  npm run taskwatch:once                     正式执行一轮检查
  npm run taskwatch:run                      常驻轮询运行（默认每 5 秒扫一次）
  npm run taskwatch:status                   查看监听基线、机器人所在群、历史回执与评论指令记录

待办评论区支持指令（仅响应本人评论）：
  /reply <内容>      或  /回复 <内容>        （群聊待办）引用回复原群；若待办「附件」区有未发图片则图文一并回复
  /reply-img [内容]  或  /回复图 [内容]      （群聊待办）强制带待办「附件」区图片引用回复原群（无图时拦截提醒）
  /done              或  /完成  或  /reply   （群聊待办）无图片附件时回复完成模板；无参数 /reply 且有图片附件时仅发图
  /ack               或  /回执               （群聊待办）引用回复固定收到回执模板
  /dm [内容]         或  /私聊 [内容]        （私聊/群聊待办）附带来源上下文私聊原发送人（同样支持附带待办图片附件）

图片回复说明：
  飞书评论 API 无法读取直接粘贴在评论框里的图片（仅返回字面 "[Image]"）。
  若需带图回复，请先把图片上传到待办上方的「附件」区，再评论 /reply、/reply-img 或 /dm；
  若直接粘贴在评论框且无待办图片附件，机器人会自动拦截并在待办内提醒，不会向工作群发送 "[Image]"。

高级参数:
  tsx src/taskWatch/cli.ts once [--dry-run] [--json]
  tsx src/taskWatch/cli.ts run [--interval 5] [--dry-run]
  tsx src/taskWatch/cli.ts status [--limit 10]
`);
}

export async function runTaskWatchCli(argv: string[]): Promise<void> {
  const { positionals, flags } = parseArgs(argv);
  const subcommand = positionals[0];

  if (!subcommand || subcommand === 'help' || flags.help || flags.h) {
    printHelp();
    return;
  }

  const config = loadConfig();

  switch (subcommand) {
    case 'once': {
      const dryRun = Boolean(flags['dry-run']);
      const asJson = Boolean(flags.json);
      const result = await pollTaskWatchOnce(config, { dryRun });

      if (asJson) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(
          `\n[${dryRun ? 'dry-run' : 'once'}] 待办扫描完成：未完成待办=${result.openTasksCount}，群聊待办=${result.groupTasksCount}，机器人所在群=${result.botChatsCount}，自动回执=${result.autoAckSentCount}，指令回复=${result.commentRepliesSentCount}，完成回复=${result.completeRepliesSentCount}，跳过=${result.skippedCount}，失败=${result.failedCount}`,
        );
      }

      if (result.failedCount > 0) {
        process.exitCode = 1;
      }
      break;
    }

    case 'run': {
      const dryRun = Boolean(flags['dry-run']);
      const pollIntervalSeconds = getNumberFlag(flags, 'interval');
      await runTaskWatchDaemon(config, {
        dryRun,
        pollIntervalSeconds,
      });
      break;
    }

    case 'status': {
      const limit = getNumberFlag(flags, 'limit') ?? 10;
      const store = new TaskWatchStore(config.taskWatch.dbPath);
      const client = createFeishuClient(config, { logToStderr: true });
      const cache = new BotChatMembershipCache();
      let botChats: Array<{ chatId: string; name?: string }> = [];
      let botChatsError: string | undefined;
      try {
        await cache.refresh(client);
        botChats = cache.listChats();
      } catch (err) {
        botChatsError = formatFeishuApiError(err);
      }

      try {
        const baselineMs = store.getBaselineTimeMs();
        const doneBaselineMs = store.getDoneBaselineTimeMs();
        console.log(
          JSON.stringify(
            {
              pollIntervalSeconds: config.taskWatch.pollIntervalSeconds,
              autoAck: config.taskWatch.autoAck,
              autoDoneOnComplete: config.taskWatch.autoDoneOnComplete,
              ackTemplate: config.taskWatch.ackTemplate,
              doneTemplate: config.taskWatch.doneTemplate,
              feedbackComment: config.taskWatch.feedbackComment,
              allowedChatIds: config.taskWatch.allowedChatIds,
              blockedChatIds: config.taskWatch.blockedChatIds,
              botJoinedChats: botChats,
              ...(botChatsError ? { botChatsError } : {}),
              baselineTime: baselineMs ? new Date(baselineMs).toISOString() : null,
              doneBaselineTime: doneBaselineMs ? new Date(doneBaselineMs).toISOString() : null,
              db: {
                file: store.dbPath,
                stats: store.getStats(),
                recentTasks: store.listRecentTasks(limit),
                recentComments: store.listRecentComments(limit),
              },
              logFile: config.taskWatch.logPath,
            },
            null,
            2,
          ),
        );
      } finally {
        store.close();
      }
      break;
    }

    default:
      throw new Error(`未知子命令: ${subcommand}。运行 "tsx src/taskWatch/cli.ts help" 查看用法。`);
  }
}

const isMainEntry =
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith('/taskWatch/cli.ts') || process.argv[1].endsWith('/taskWatch/cli.js'));

if (isMainEntry) {
  runTaskWatchCli(process.argv.slice(2)).catch((err: unknown) => {
    console.error(`[task-watch] ❌ 执行失败: ${formatFeishuApiError(err)}`);
    process.exit(1);
  });
}
