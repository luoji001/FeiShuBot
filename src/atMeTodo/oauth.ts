import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFile } from 'node:child_process';
import type { FeishuConfig } from '../config.js';

export interface StoredUserToken {
  access_token: string;
  refresh_token?: string;
  token_type: string;
  scope?: string;
  expires_at: number;
  refresh_expires_at?: number;
  open_id?: string;
  union_id?: string;
  user_id?: string;
  name?: string;
  obtained_at: string;
}

interface FeishuOAuthTokenResponse {
  code?: number;
  msg?: string;
  error?: string;
  error_description?: string;
  access_token?: string;
  expires_in?: number;
  refresh_token?: string;
  refresh_token_expires_in?: number;
  token_type?: string;
  scope?: string;
}

interface FeishuUserInfoResponse {
  code?: number;
  msg?: string;
  data?: {
    name?: string;
    en_name?: string;
    open_id?: string;
    union_id?: string;
    user_id?: string;
  };
}

export interface InteractiveAuthOptions {
  scope?: string;
  openBrowser?: boolean;
  timeoutMs?: number;
  onAuthorizeUrl?: (url: string) => void;
}

function base64UrlEncode(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function generatePkcePair(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = base64UrlEncode(crypto.randomBytes(32));
  const codeChallenge = base64UrlEncode(crypto.createHash('sha256').update(codeVerifier).digest());
  return { codeVerifier, codeChallenge };
}

export function getRedirectUri(config: FeishuConfig): string {
  return `http://${config.atMeTodo.redirectHost}:${config.atMeTodo.redirectPort}/callback`;
}

export function buildAuthorizeUrl(
  config: FeishuConfig,
  params: {
    state: string;
    codeChallenge: string;
    scope?: string;
    redirectUri?: string;
  },
): string {
  const url = new URL(`${config.accountsDomainUrl}/open-apis/authen/v1/authorize`);
  url.searchParams.set('client_id', config.appId);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('redirect_uri', params.redirectUri ?? getRedirectUri(config));
  url.searchParams.set('state', params.state);
  url.searchParams.set('code_challenge', params.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  const scope = (params.scope ?? config.atMeTodo.scope).trim();
  if (scope) {
    url.searchParams.set('scope', scope);
  }
  return url.toString();
}

export function loadStoredToken(tokenFilePath: string): StoredUserToken | null {
  if (!fs.existsSync(tokenFilePath)) {
    return null;
  }
  const raw = fs.readFileSync(tokenFilePath, 'utf8');
  const parsed = JSON.parse(raw) as Partial<StoredUserToken>;
  if (!parsed || typeof parsed.access_token !== 'string' || !parsed.access_token) {
    return null;
  }
  return {
    access_token: parsed.access_token,
    refresh_token: parsed.refresh_token,
    token_type: parsed.token_type ?? 'Bearer',
    scope: parsed.scope,
    expires_at: typeof parsed.expires_at === 'number' ? parsed.expires_at : 0,
    refresh_expires_at: parsed.refresh_expires_at,
    open_id: parsed.open_id,
    union_id: parsed.union_id,
    user_id: parsed.user_id,
    name: parsed.name,
    obtained_at: parsed.obtained_at ?? new Date().toISOString(),
  };
}

export function saveStoredToken(tokenFilePath: string, token: StoredUserToken): void {
  fs.mkdirSync(path.dirname(tokenFilePath), { recursive: true });
  const tempPath = `${tokenFilePath}.tmp.${process.pid}`;
  fs.writeFileSync(tempPath, `${JSON.stringify(token, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tempPath, tokenFilePath);
  try {
    fs.chmodSync(tokenFilePath, 0o600);
  } catch {
    // Best effort on non-POSIX filesystems.
  }
}

async function postOAuthToken(
  config: FeishuConfig,
  payload: Record<string, string>,
): Promise<FeishuOAuthTokenResponse> {
  const tokenUrl = `${config.domainUrl}/open-apis/authen/v2/oauth/token`;
  const response = await fetch(tokenUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify(payload),
  });

  const text = await response.text();
  let parsed: FeishuOAuthTokenResponse;
  try {
    parsed = JSON.parse(text) as FeishuOAuthTokenResponse;
  } catch {
    throw new Error(`飞书 OAuth 接口返回非 JSON（HTTP ${response.status}）: ${text.slice(0, 300)}`);
  }

  if (!response.ok || (parsed.code !== undefined && parsed.code !== 0) || !parsed.access_token) {
    const codePart = parsed.code !== undefined ? `code=${parsed.code}` : `http=${response.status}`;
    const errPart = parsed.error ? ` error=${parsed.error}` : '';
    const descPart = parsed.error_description || parsed.msg || text.slice(0, 200);
    throw new Error(`飞书 OAuth 换取/刷新 Token 失败 (${codePart}${errPart}): ${descPart}`);
  }

  return parsed;
}

export async function fetchAuthorizedUserInfo(
  config: FeishuConfig,
  accessToken: string,
): Promise<{ open_id?: string; union_id?: string; user_id?: string; name?: string }> {
  const url = `${config.domainUrl}/open-apis/authen/v1/user_info`;
  const response = await fetch(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  });
  const text = await response.text();
  let parsed: FeishuUserInfoResponse;
  try {
    parsed = JSON.parse(text) as FeishuUserInfoResponse;
  } catch {
    throw new Error(`获取用户信息返回非 JSON（HTTP ${response.status}）: ${text.slice(0, 200)}`);
  }
  if (!response.ok || (parsed.code !== undefined && parsed.code !== 0)) {
    throw new Error(`获取用户信息失败 (code=${parsed.code ?? response.status}): ${parsed.msg ?? text}`);
  }
  return {
    open_id: parsed.data?.open_id,
    union_id: parsed.data?.union_id,
    user_id: parsed.data?.user_id,
    name: parsed.data?.name ?? parsed.data?.en_name,
  };
}

export async function exchangeCodeForToken(
  config: FeishuConfig,
  params: { code: string; codeVerifier: string; redirectUri: string },
): Promise<StoredUserToken> {
  const now = Date.now();
  const data = await postOAuthToken(config, {
    grant_type: 'authorization_code',
    client_id: config.appId,
    client_secret: config.appSecret,
    code: params.code,
    redirect_uri: params.redirectUri,
    code_verifier: params.codeVerifier,
  });

  const accessToken = data.access_token!;
  const expiresInSec = data.expires_in ?? 7200;
  const refreshExpiresInSec = data.refresh_token_expires_in;

  let userInfo: { open_id?: string; union_id?: string; user_id?: string; name?: string } = {};
  try {
    userInfo = await fetchAuthorizedUserInfo(config, accessToken);
  } catch (err) {
    console.error(
      `[at-me-oauth] 已拿到 Token，但获取 user_info 失败（可手动在 .env 设置 FEISHU_MY_OPEN_ID）: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }

  return {
    access_token: accessToken,
    refresh_token: data.refresh_token,
    token_type: data.token_type ?? 'Bearer',
    scope: data.scope,
    expires_at: now + expiresInSec * 1000,
    refresh_expires_at: refreshExpiresInSec ? now + refreshExpiresInSec * 1000 : undefined,
    open_id: userInfo.open_id,
    union_id: userInfo.union_id,
    user_id: userInfo.user_id,
    name: userInfo.name,
    obtained_at: new Date(now).toISOString(),
  };
}

export async function refreshUserToken(
  config: FeishuConfig,
  existing: StoredUserToken,
): Promise<StoredUserToken> {
  if (!existing.refresh_token) {
    throw new Error(
      '当前 token.json 中缺少 refresh_token（请确认 FEISHU_AT_ME_SCOPE 包含 offline_access 并重新运行 npm run atme:auth）。',
    );
  }

  const now = Date.now();
  const data = await postOAuthToken(config, {
    grant_type: 'refresh_token',
    client_id: config.appId,
    client_secret: config.appSecret,
    refresh_token: existing.refresh_token,
  });

  const accessToken = data.access_token!;
  const expiresInSec = data.expires_in ?? 7200;
  const refreshExpiresInSec = data.refresh_token_expires_in;

  let openId = existing.open_id;
  let unionId = existing.union_id;
  let userId = existing.user_id;
  let name = existing.name;

  if (!openId) {
    try {
      const info = await fetchAuthorizedUserInfo(config, accessToken);
      openId = info.open_id ?? openId;
      unionId = info.union_id ?? unionId;
      userId = info.user_id ?? userId;
      name = info.name ?? name;
    } catch {
      // Keep existing info if user_info lookup fails.
    }
  }

  const updated: StoredUserToken = {
    access_token: accessToken,
    refresh_token: data.refresh_token ?? existing.refresh_token,
    token_type: data.token_type ?? existing.token_type ?? 'Bearer',
    scope: data.scope ?? existing.scope,
    expires_at: now + expiresInSec * 1000,
    refresh_expires_at: refreshExpiresInSec
      ? now + refreshExpiresInSec * 1000
      : existing.refresh_expires_at,
    open_id: openId,
    union_id: unionId,
    user_id: userId,
    name,
    obtained_at: new Date(now).toISOString(),
  };

  saveStoredToken(config.atMeTodo.tokenFilePath, updated);
  return updated;
}

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 跨进程文件锁（基于原子 mkdir），避免 at-me-todo 与 task-watch 并发刷新单次有效的 refresh_token。
 */
async function withTokenRefreshLock<T>(
  tokenFilePath: string,
  fn: () => Promise<T>,
  options: { timeoutMs?: number; staleMs?: number } = {},
): Promise<T> {
  const lockDir = `${tokenFilePath}.refresh.lock`;
  const timeoutMs = options.timeoutMs ?? 20_000;
  const staleMs = options.staleMs ?? 60_000;
  const deadline = Date.now() + timeoutMs;

  fs.mkdirSync(path.dirname(tokenFilePath), { recursive: true });

  let acquired = false;
  while (!acquired) {
    try {
      fs.mkdirSync(lockDir);
      acquired = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'EEXIST') {
        throw err;
      }
      // 清理意外崩溃遗留的过期锁
      try {
        const stat = fs.statSync(lockDir);
        if (Date.now() - stat.mtimeMs > staleMs) {
          fs.rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`等待 OAuth Token 刷新锁超时 (${lockDir})`);
      }
      await sleep(150);
    }
  }

  try {
    return await fn();
  } finally {
    try {
      fs.rmSync(lockDir, { recursive: true, force: true });
    } catch {
      // Best effort cleanup.
    }
  }
}

export async function ensureValidUserToken(
  config: FeishuConfig,
  options: { refreshBufferMs?: number; forceRefresh?: boolean } = {},
): Promise<StoredUserToken> {
  const tokenPath = config.atMeTodo.tokenFilePath;
  const stored = loadStoredToken(tokenPath);
  if (!stored) {
    throw new Error(
      `未找到用户授权凭证 (${tokenPath})。请先运行 "npm run atme:auth" 完成浏览器 OAuth 授权。`,
    );
  }

  const bufferMs = options.refreshBufferMs ?? 5 * 60 * 1000;
  const now = Date.now();

  if (!options.forceRefresh && stored.expires_at > now + bufferMs) {
    return stored;
  }

  return withTokenRefreshLock(tokenPath, async () => {
    // 拿到锁后重新读取，防止其它进程刚刚完成了刷新导致使用旧 refresh_token
    const latest = loadStoredToken(tokenPath);
    if (!latest) {
      throw new Error(
        `未找到用户授权凭证 (${tokenPath})。请先运行 "npm run atme:auth" 完成浏览器 OAuth 授权。`,
      );
    }
    const freshNow = Date.now();
    if (!options.forceRefresh && latest.expires_at > freshNow + bufferMs) {
      return latest;
    }
    if (options.forceRefresh && latest.access_token !== stored.access_token && latest.expires_at > freshNow + bufferMs) {
      return latest;
    }
    return refreshUserToken(config, latest);
  });
}

function tryOpenBrowser(url: string): void {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  execFile(cmd, args, (err) => {
    if (err) {
      console.error(`[at-me-oauth] 自动打开浏览器失败，请手动复制上方授权链接打开: ${err.message}`);
    }
  });
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderHtmlPage(title: string, bodyHtml: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(title)}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; max-width: 640px; margin: 48px auto; padding: 0 20px; color: #1f2329; line-height: 1.6; }
    .card { border: 1px solid #dee0e3; border-radius: 10px; padding: 24px; background: #fff; box-shadow: 0 2px 8px rgba(0,0,0,0.04); }
    code { background: #f2f3f5; padding: 2px 6px; border-radius: 4px; font-size: 0.92em; }
    .ok { color: #0b8a42; }
    .err { color: #d93025; }
  </style>
</head>
<body>
  <div class="card">
    ${bodyHtml}
  </div>
</body>
</html>`;
}

export async function runInteractiveAuth(
  config: FeishuConfig,
  options: InteractiveAuthOptions = {},
): Promise<StoredUserToken> {
  const { redirectHost, redirectPort } = config.atMeTodo;
  const redirectUri = getRedirectUri(config);
  const state = crypto.randomBytes(16).toString('hex');
  const { codeVerifier, codeChallenge } = generatePkcePair();
  const authorizeUrl = buildAuthorizeUrl(config, {
    state,
    codeChallenge,
    scope: options.scope,
    redirectUri,
  });

  const timeoutMs = options.timeoutMs ?? 5 * 60 * 1000;

  return new Promise<StoredUserToken>((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      server.close(() => fn());
    };

    const server = http.createServer(async (req, res) => {
      try {
        const reqUrl = new URL(req.url ?? '/', `http://${redirectHost}:${redirectPort}`);
        if (reqUrl.pathname !== '/callback') {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Not Found. Waiting for /callback');
          return;
        }

        const oauthError = reqUrl.searchParams.get('error');
        const oauthErrorDesc = reqUrl.searchParams.get('error_description');
        if (oauthError) {
          const msg = `飞书授权被拒绝或配置有误: error=${oauthError}${oauthErrorDesc ? ` (${oauthErrorDesc})` : ''}`;
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(
            renderHtmlPage(
              '飞书授权失败',
              `<h2 class="err">飞书授权失败</h2><p>${escapeHtml(msg)}</p><p>请检查飞书开放平台权限（并确认已发布新版本）及重定向 URL：<code>${escapeHtml(redirectUri)}</code></p>`,
            ),
          );
          finish(() => reject(new Error(msg)));
          return;
        }

        const returnedState = reqUrl.searchParams.get('state');
        if (returnedState !== state) {
          const msg = 'OAuth state 校验失败，请重新运行授权命令。';
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(renderHtmlPage('校验失败', `<h2 class="err">${escapeHtml(msg)}</h2>`));
          finish(() => reject(new Error(msg)));
          return;
        }

        const code = reqUrl.searchParams.get('code');
        if (!code) {
          const msg = '回调 URL 中缺少授权码 code。';
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(renderHtmlPage('授权失败', `<h2 class="err">${escapeHtml(msg)}</h2>`));
          finish(() => reject(new Error(msg)));
          return;
        }

        const token = await exchangeCodeForToken(config, {
          code,
          codeVerifier,
          redirectUri,
        });
        saveStoredToken(config.atMeTodo.tokenFilePath, token);

        const refreshStatus = token.refresh_token
          ? '已获取 refresh_token（支持自动续期）'
          : '未获取 refresh_token（2 小时后将过期，请检查是否开通 offline_access 权限）';

        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          renderHtmlPage(
            '飞书授权成功',
            `<h2 class="ok">飞书授权成功</h2>
            <p>用户：<strong>${escapeHtml(token.name ?? '未知')}</strong></p>
            <p>open_id：<code>${escapeHtml(token.open_id ?? '未获取到')}</code></p>
            <p>续期状态：${escapeHtml(refreshStatus)}</p>
            <p>凭证已保存到本地 <code>${escapeHtml(config.atMeTodo.tokenFilePath)}</code>，你可以关闭此页面返回终端。</p>`,
          ),
        );
        finish(() => resolve(token));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          renderHtmlPage(
            'Token 换取失败',
            `<h2 class="err">Token 换取失败</h2><p>${escapeHtml(message)}</p>`,
          ),
        );
        finish(() => reject(err instanceof Error ? err : new Error(message)));
      }
    });

    server.on('error', (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(
        new Error(
          `无法在 ${redirectHost}:${redirectPort} 启动 OAuth 本地回调服务（可修改 FEISHU_AT_ME_REDIRECT_PORT）: ${err.message}`,
        ),
      );
    });

    server.listen(redirectPort, redirectHost, () => {
      options.onAuthorizeUrl?.(authorizeUrl);
      if (options.openBrowser !== false) {
        tryOpenBrowser(authorizeUrl);
      }
      timer = setTimeout(() => {
        finish(() => reject(new Error(`等待 OAuth 回调超时（${Math.round(timeoutMs / 1000)} 秒）。请重新运行授权命令。`)));
      }, timeoutMs);
    });
  });
}
