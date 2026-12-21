import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const PROJECT_ROOT = path.resolve(__dirname, '..');

export type LogLevelName = 'debug' | 'info' | 'warn' | 'error';
export type AtMeSearchMode = 'auto' | 'chat_scan' | 'im_v1' | 'search_v2';

export interface AtMeTodoConfig {
  myOpenId?: string;
  pollIntervalSeconds: number;
  lookbackSeconds: number;
  maxCatchupSeconds: number;
  scanTopChats: number;
  scanThreads: boolean;
  scanMaxThreads: number;
  redirectHost: string;
  redirectPort: number;
  scope: string;
  searchMode: AtMeSearchMode;
  excludeBots: boolean;
  tokenFilePath: string;
  seenDbPath: string;
  runLogPath: string;
}

export interface TaskWatchConfig {
  pollIntervalSeconds: number;
  autoAck: boolean;
  autoDoneOnComplete: boolean;
  ackTemplate: string;
  doneTemplate: string;
  feedbackComment: boolean;
  allowedChatIds: string[];
  blockedChatIds: string[];
  dbPath: string;
  logPath: string;
}

export interface FeishuConfig {
  appId: string;
  appSecret: string;
  domain: 'feishu' | 'lark' | string;
  domainUrl: string;
  accountsDomainUrl: string;
  appLinkBaseUrl: string;
  logLevel: LogLevelName;
  dataDir: string;
  autoReplyPing: boolean;
  encryptKey?: string;
  verificationToken?: string;
  atMeTodo: AtMeTodoConfig;
  taskWatch: TaskWatchConfig;
}

export function resolveDomainUrl(domainRaw: string): string {
  const normalized = domainRaw.trim().toLowerCase();
  if (!normalized || normalized === 'feishu') {
    return 'https://open.feishu.cn';
  }
  if (normalized === 'lark') {
    return 'https://open.larksuite.com';
  }
  return domainRaw.trim().replace(/\/+$/, '');
}

export function resolveAccountsDomainUrl(domainRaw: string): string {
  const normalized = domainRaw.trim().toLowerCase();
  if (!normalized || normalized === 'feishu') {
    return 'https://accounts.feishu.cn';
  }
  if (normalized === 'lark') {
    return 'https://accounts.larksuite.com';
  }
  return resolveDomainUrl(domainRaw);
}

export function resolveAppLinkBaseUrl(domainRaw: string): string {
  const normalized = domainRaw.trim().toLowerCase();
  if (normalized === 'lark' || normalized.includes('larksuite.com')) {
    return 'https://applink.larksuite.com';
  }
  return 'https://applink.feishu.cn';
}

export function parseLogLevel(raw: string | undefined): LogLevelName {
  const value = (raw ?? 'info').trim().toLowerCase();
  if (value === 'debug' || value === 'info' || value === 'warn' || value === 'error') {
    return value;
  }
  return 'info';
}

export function parseSearchMode(raw: string | undefined): AtMeSearchMode {
  const value = (raw ?? 'auto').trim().toLowerCase();
  if (value === 'chat_scan' || value === 'im_v1' || value === 'search_v2' || value === 'auto') {
    return value;
  }
  return 'auto';
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw || !raw.trim()) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return parsed;
}

function parseCsvList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[,，\s]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, loadDotenv = true): FeishuConfig {
  if (loadDotenv) {
    dotenv.config({ path: path.join(PROJECT_ROOT, '.env'), quiet: true } as dotenv.DotenvConfigOptions);
  }

  const appId = (env.FEISHU_APP_ID ?? '').trim();
  const appSecret = (env.FEISHU_APP_SECRET ?? '').trim();

  if (!appId) {
    throw new Error('缺少环境变量 FEISHU_APP_ID，请在 .env 中配置飞书应用 App ID。');
  }
  if (!appSecret) {
    throw new Error('缺少环境变量 FEISHU_APP_SECRET，请在 .env 中配置飞书应用 App Secret。');
  }

  const domain = (env.FEISHU_DOMAIN ?? 'feishu').trim() || 'feishu';
  const rawDataDir = (env.FEISHU_DATA_DIR ?? './data').trim() || './data';
  const dataDir = path.isAbsolute(rawDataDir)
    ? rawDataDir
    : path.resolve(PROJECT_ROOT, rawDataDir);

  const encryptKey = env.FEISHU_ENCRYPT_KEY?.trim() || undefined;
  const verificationToken = env.FEISHU_VERIFICATION_TOKEN?.trim() || undefined;

  const pollIntervalSeconds = parsePositiveInt(env.FEISHU_AT_ME_POLL_INTERVAL_SECONDS, 30);
  const lookbackSeconds = parsePositiveInt(env.FEISHU_AT_ME_LOOKBACK_SECONDS, 600);
  const maxCatchupSeconds = Math.max(
    lookbackSeconds,
    parsePositiveInt(env.FEISHU_AT_ME_MAX_CATCHUP_SECONDS, 86400),
  );
  const scanTopChats = parsePositiveInt(env.FEISHU_AT_ME_SCAN_TOP_CHATS, 15);
  const scanThreads = (env.FEISHU_AT_ME_SCAN_THREADS ?? 'true').trim().toLowerCase() !== 'false';
  const scanMaxThreads = parsePositiveInt(env.FEISHU_AT_ME_SCAN_MAX_THREADS, 20);
  const redirectHost = (env.FEISHU_AT_ME_REDIRECT_HOST ?? '127.0.0.1').trim() || '127.0.0.1';
  const redirectPort = parsePositiveInt(env.FEISHU_AT_ME_REDIRECT_PORT, 8848);
  const defaultScope = 'offline_access im:message:readonly task:task:write';
  const scope =
    env.FEISHU_AT_ME_SCOPE !== undefined
      ? env.FEISHU_AT_ME_SCOPE.trim()
      : defaultScope;

  const atMeTodo: AtMeTodoConfig = {
    myOpenId: env.FEISHU_MY_OPEN_ID?.trim() || undefined,
    pollIntervalSeconds,
    lookbackSeconds,
    maxCatchupSeconds,
    scanTopChats,
    scanThreads,
    scanMaxThreads,
    redirectHost,
    redirectPort,
    scope,
    searchMode: parseSearchMode(env.FEISHU_AT_ME_SEARCH_MODE),
    excludeBots: (env.FEISHU_AT_ME_EXCLUDE_BOTS ?? 'true').trim().toLowerCase() !== 'false',
    tokenFilePath: path.join(dataDir, 'token.json'),
    seenDbPath: path.join(dataDir, 'seen.db'),
    runLogPath: path.join(dataDir, 'run.log'),
  };

  const taskWatch: TaskWatchConfig = {
    pollIntervalSeconds: parsePositiveInt(env.FEISHU_TASK_WATCH_POLL_INTERVAL_SECONDS, 5),
    autoAck: (env.FEISHU_TASK_WATCH_AUTO_ACK ?? 'true').trim().toLowerCase() !== 'false',
    autoDoneOnComplete:
      (env.FEISHU_TASK_WATCH_AUTO_DONE_ON_COMPLETE ?? 'true').trim().toLowerCase() !== 'false',
    ackTemplate:
      env.FEISHU_TASK_WATCH_ACK_TEMPLATE?.trim() || '已收到，已加入梁鹏展的待办跟进',
    doneTemplate:
      env.FEISHU_TASK_WATCH_DONE_TEMPLATE?.trim() || '该事项已处理完成，请查收',
    feedbackComment:
      (env.FEISHU_TASK_WATCH_FEEDBACK_COMMENT ?? 'true').trim().toLowerCase() !== 'false',
    allowedChatIds: parseCsvList(env.FEISHU_TASK_WATCH_ALLOWED_CHATS),
    blockedChatIds: parseCsvList(env.FEISHU_TASK_WATCH_BLOCKED_CHATS),
    dbPath: path.join(dataDir, 'task-watch.db'),
    logPath: path.join(dataDir, 'task-watch.log'),
  };

  return {
    appId,
    appSecret,
    domain,
    domainUrl: resolveDomainUrl(domain),
    accountsDomainUrl: resolveAccountsDomainUrl(domain),
    appLinkBaseUrl: resolveAppLinkBaseUrl(domain),
    logLevel: parseLogLevel(env.FEISHU_LOG_LEVEL),
    dataDir,
    autoReplyPing: (env.FEISHU_AUTO_REPLY_PING ?? 'false').trim().toLowerCase() === 'true',
    encryptKey,
    verificationToken,
    atMeTodo,
    taskWatch,
  };
}
