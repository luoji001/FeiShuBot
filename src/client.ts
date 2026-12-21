import * as lark from '@larksuiteoapi/node-sdk';
import type { FeishuConfig, LogLevelName } from './config.js';

export function toSdkDomain(domain: string): lark.Domain | string {
  const normalized = domain.trim().toLowerCase();
  if (!normalized || normalized === 'feishu') {
    return lark.Domain.Feishu;
  }
  if (normalized === 'lark') {
    return lark.Domain.Lark;
  }
  return domain.trim().replace(/\/+$/, '');
}

export function toSdkLoggerLevel(level: LogLevelName): lark.LoggerLevel {
  switch (level) {
    case 'debug':
      return lark.LoggerLevel.debug;
    case 'warn':
      return lark.LoggerLevel.warn;
    case 'error':
      return lark.LoggerLevel.error;
    case 'info':
    default:
      return lark.LoggerLevel.info;
  }
}

const stderrLogger = {
  error: (...msg: unknown[]) => console.error('[lark-sdk:error]', ...msg),
  warn: (...msg: unknown[]) => console.error('[lark-sdk:warn]', ...msg),
  info: (...msg: unknown[]) => console.error('[lark-sdk:info]', ...msg),
  debug: (...msg: unknown[]) => console.error('[lark-sdk:debug]', ...msg),
  trace: (...msg: unknown[]) => console.error('[lark-sdk:trace]', ...msg),
};

export interface CreateClientOptions {
  logToStderr?: boolean;
}

export function createFeishuClient(
  config: FeishuConfig,
  options: CreateClientOptions = {},
): lark.Client {
  return new lark.Client({
    appId: config.appId,
    appSecret: config.appSecret,
    appType: lark.AppType.SelfBuild,
    domain: toSdkDomain(config.domain),
    loggerLevel: options.logToStderr && config.logLevel === 'info'
      ? lark.LoggerLevel.warn
      : toSdkLoggerLevel(config.logLevel),
    ...(options.logToStderr ? { logger: stderrLogger } : {}),
  });
}

export interface WSClientLifecycleCallbacks {
  onReady?: () => void;
  onError?: (err: Error) => void;
  onReconnecting?: () => void;
  onReconnected?: () => void;
}

export function createFeishuWSClient(
  config: FeishuConfig,
  callbacks: WSClientLifecycleCallbacks = {},
): lark.WSClient {
  return new lark.WSClient({
    appId: config.appId,
    appSecret: config.appSecret,
    domain: toSdkDomain(config.domain),
    loggerLevel: toSdkLoggerLevel(config.logLevel),
    autoReconnect: true,
    handshakeTimeoutMs: 15_000,
    wsConfig: {
      pingTimeout: 15,
    },
    onReady: callbacks.onReady,
    onError: callbacks.onError,
    onReconnecting: callbacks.onReconnecting,
    onReconnected: callbacks.onReconnected,
  });
}

export function createEventDispatcher(config: FeishuConfig): lark.EventDispatcher {
  return new lark.EventDispatcher({
    encryptKey: config.encryptKey,
    verificationToken: config.verificationToken,
    loggerLevel: toSdkLoggerLevel(config.logLevel),
  });
}
