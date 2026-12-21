#!/usr/bin/env node
import { loadConfig, parseSearchMode, type AtMeSearchMode } from '../config.js';
import { getRedirectUri, loadStoredToken, runInteractiveAuth } from './oauth.js';
import { SeenMessageStore } from './seenStore.js';
import { formatFeishuApiError, pollAtMeTodoOnce, runAtMeTodoDaemon } from './service.js';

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
  console.log(`飞书 @我 / 私聊自动建待办服务（at-me-todo）

用法:
  npm run atme:auth                          首次 OAuth 浏览器授权（获取 user_access_token 与 refresh_token）
  npm run atme:dry-run                       干跑一次：只打印命中的消息和建议标题，不建待办、不记账
  npm run atme:once                          正式扫描一次并建立待办
  npm run atme:run                           常驻轮询运行（默认每 30 秒扫一次）
  npm run atme:status                        查看授权状态、open_id 与 SQLite 去重库记录

高级参数:
  tsx src/atMeTodo/cli.ts auth [--scope "..."] [--no-open]
  tsx src/atMeTodo/cli.ts once [--dry-run] [--lookback 3600] [--search-mode auto|chat_scan|search_v2|im_v1] [--json]
  tsx src/atMeTodo/cli.ts run [--interval 30] [--lookback 600] [--search-mode auto|chat_scan|search_v2|im_v1] [--dry-run]
  tsx src/atMeTodo/cli.ts status [--limit 10]
`);
}

export async function runAtMeCli(argv: string[]): Promise<void> {
  const { positionals, flags } = parseArgs(argv);
  const subcommand = positionals[0];

  if (!subcommand || subcommand === 'help' || flags.help || flags.h) {
    printHelp();
    return;
  }

  const config = loadConfig();

  switch (subcommand) {
    case 'auth': {
      const scopeOverride = getStringFlag(flags, 'scope');
      const noOpen = Boolean(flags['no-open']);
      const redirectUri = getRedirectUri(config);

      console.log('[at-me-auth] 准备发起飞书个人身份 OAuth 2.0 授权');
      console.log(`[at-me-auth] 回调地址: ${redirectUri}`);
      console.log(
        `[at-me-auth] 请求权限: ${(scopeOverride ?? config.atMeTodo.scope) || '(留空：使用应用默认权限)'}`,
      );
      console.log(
        '[at-me-auth] 请确保飞书开放平台「安全设置 -> 重定向 URL」已添加上述回调地址，且权限已发布生效。',
      );

      const token = await runInteractiveAuth(config, {
        scope: scopeOverride,
        openBrowser: !noOpen,
        onAuthorizeUrl: (url) => {
          console.log('\n请在浏览器打开以下链接完成授权（如果未自动弹出）：\n');
          console.log(url);
          console.log('\n等待浏览器回调中...\n');
        },
      });

      console.log('✅ 授权成功！');
      console.log(`   用户姓名: ${token.name ?? '未知'}`);
      console.log(`   my_open_id: ${token.open_id ?? '未获取到（请手动配置 FEISHU_MY_OPEN_ID）'}`);
      console.log(`   refresh_token: ${token.refresh_token ? '已获取（自动续期可用）' : '未获取（请检查 offline_access 权限）'}`);
      console.log(`   access_token 过期时间: ${new Date(token.expires_at).toLocaleString('zh-CN', { hour12: false })}`);
      console.log(`   已保存至: ${config.atMeTodo.tokenFilePath}`);
      console.log('\n下一步建议先干跑验证命中情况：');
      console.log('   npm run atme:dry-run');
      break;
    }

    case 'once': {
      const dryRun = Boolean(flags['dry-run']);
      const lookbackSeconds = getNumberFlag(flags, 'lookback');
      const searchModeRaw = getStringFlag(flags, 'search-mode');
      const searchMode: AtMeSearchMode | undefined = searchModeRaw
        ? parseSearchMode(searchModeRaw)
        : undefined;
      const asJson = Boolean(flags.json);

      const result = await pollAtMeTodoOnce(config, {
        dryRun,
        lookbackSeconds,
        searchMode,
      });

      if (asJson) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(
          `\n[${dryRun ? 'dry-run' : 'once'}] 扫描完成 (backend=${result.searchBackendUsed}, lookback=${result.effectiveLookbackSeconds}s, threads=${result.threadsScanned})：窗口=${result.windowStartSec}~${result.windowEndSec}，扫描=${result.scannedCount}，命中=${result.matchedCount}，已跳过=${result.skippedSeenCount}，新建=${result.createdCount}，失败=${result.failedCount}`,
        );
        if (result.matchedCount === 0) {
          console.log('提示：当前时间窗口内没有命中的新消息；如需扩大回溯窗口可运行：npm run atme:dry-run -- --lookback 3600');
        }
      }

      if (result.failedCount > 0) {
        process.exitCode = 1;
      }
      break;
    }

    case 'run': {
      const dryRun = Boolean(flags['dry-run']);
      const pollIntervalSeconds = getNumberFlag(flags, 'interval');
      const lookbackSeconds = getNumberFlag(flags, 'lookback');
      const searchModeRaw = getStringFlag(flags, 'search-mode');
      const searchMode: AtMeSearchMode | undefined = searchModeRaw
        ? parseSearchMode(searchModeRaw)
        : undefined;

      await runAtMeTodoDaemon(config, {
        dryRun,
        pollIntervalSeconds,
        lookbackSeconds,
        searchMode,
      });
      break;
    }

    case 'status': {
      const limit = getNumberFlag(flags, 'limit') ?? 10;
      const token = loadStoredToken(config.atMeTodo.tokenFilePath);
      const store = new SeenMessageStore(config.atMeTodo.seenDbPath);
      try {
        const now = Date.now();
        const lastPollMs = store.getLastSuccessPollMs();
        console.log(
          JSON.stringify(
            {
              appId: config.appId,
              domain: config.domainUrl,
              redirectUri: getRedirectUri(config),
              scope: config.atMeTodo.scope,
              pollIntervalSeconds: config.atMeTodo.pollIntervalSeconds,
              lookbackSeconds: config.atMeTodo.lookbackSeconds,
              maxCatchupSeconds: config.atMeTodo.maxCatchupSeconds,
              scanTopChats: config.atMeTodo.scanTopChats,
              scanThreads: config.atMeTodo.scanThreads,
              scanMaxThreads: config.atMeTodo.scanMaxThreads,
              searchMode: config.atMeTodo.searchMode,
              myOpenId: config.atMeTodo.myOpenId ?? token?.open_id ?? null,
              lastSuccessPollAt: lastPollMs ? new Date(lastPollMs).toISOString() : null,
              token: token
                ? {
                    file: config.atMeTodo.tokenFilePath,
                    authorized: true,
                    userName: token.name ?? null,
                    openId: token.open_id ?? null,
                    hasRefreshToken: Boolean(token.refresh_token),
                    accessTokenValid: token.expires_at > now,
                    accessTokenExpiresAt: new Date(token.expires_at).toISOString(),
                    refreshTokenExpiresAt: token.refresh_expires_at
                      ? new Date(token.refresh_expires_at).toISOString()
                      : null,
                    grantedScope: token.scope ?? null,
                    obtainedAt: token.obtained_at,
                  }
                : {
                    file: config.atMeTodo.tokenFilePath,
                    authorized: false,
                  },
              seenDb: {
                file: store.dbPath,
                totalRecorded: store.count(),
                recent: store.listRecent(limit),
              },
              runLogFile: config.atMeTodo.runLogPath,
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
      throw new Error(`未知子命令: ${subcommand}。运行 "tsx src/atMeTodo/cli.ts help" 查看用法。`);
  }
}

const isMainEntry =
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith('/atMeTodo/cli.ts') || process.argv[1].endsWith('/atMeTodo/cli.js'));

if (isMainEntry) {
  runAtMeCli(process.argv.slice(2)).catch((err: unknown) => {
    console.error(`[at-me-todo] ❌ 执行失败: ${formatFeishuApiError(err)}`);
    process.exit(1);
  });
}
