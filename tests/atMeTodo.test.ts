import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type * as lark from '@larksuiteoapi/node-sdk';
import { loadConfig } from '../src/config.js';
import {
  buildAuthorizeUrl,
  generatePkcePair,
  loadStoredToken,
  saveStoredToken,
  type StoredUserToken,
} from '../src/atMeTodo/oauth.js';
import { SeenMessageStore } from '../src/atMeTodo/seenStore.js';
import {
  buildChatAppLink,
  buildTodoDescription,
  deriveClientToken,
  extractTodoSummary,
} from '../src/atMeTodo/summarizer.js';
import {
  formatFeishuApiError,
  parseFeishuTimestampMs,
  pollAtMeTodoOnce,
  resolveEffectiveLookbackSeconds,
} from '../src/atMeTodo/service.js';

function makeTestConfig(tmpDir: string) {
  return loadConfig(
    {
      FEISHU_APP_ID: 'cli_test_app',
      FEISHU_APP_SECRET: 'sec_test_secret',
      FEISHU_DOMAIN: 'feishu',
      FEISHU_DATA_DIR: tmpDir,
      FEISHU_AT_ME_POLL_INTERVAL_SECONDS: '30',
      FEISHU_AT_ME_LOOKBACK_SECONDS: '600',
      FEISHU_AT_ME_REDIRECT_PORT: '8848',
    },
    false,
  );
}

test('deriveClientToken generates deterministic 36-char UUID per message_id', () => {
  const t1 = deriveClientToken('om_abc123');
  const t2 = deriveClientToken('om_abc123');
  const t3 = deriveClientToken('om_xyz999');

  assert.equal(t1, t2);
  assert.notEqual(t1, t3);
  assert.match(t1, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('extractTodoSummary applies action extraction and fallback rules', () => {
  // 提炼不出的短消息 / 客套话 -> 发送人：前 20 字
  assert.equal(extractTodoSummary('张三', '1'), '张三：1');
  assert.equal(extractTodoSummary('张三', '好的'), '张三：好的');
  assert.equal(extractTodoSummary('李四', '多谢！'), '李四：多谢！');
  assert.equal(extractTodoSummary('王五', '👍'), '王五：👍');
  assert.equal(extractTodoSummary('赵六', '[image: img_v3_001]'), '赵六：[image: img_v3_001]');

  // 能提炼事项的消息 -> 一句话概括（剥离 @_user_1 与寒暄）
  assert.equal(
    extractTodoSummary('张三', '@_user_1 你好，麻烦今天下午 3 点前帮忙确认一下发票接口文档。谢谢！'),
    '麻烦今天下午 3 点前帮忙确认一下发票接口文档',
  );

  // 去掉 @本人 名字前缀
  assert.equal(
    extractTodoSummary('王五', '@梁鹏展 请帮我审批一下预发环境发布单', { myName: '梁鹏展' }),
    '请帮我审批一下预发环境发布单',
  );
});

test('buildTodoDescription includes required metadata and enforces length cap', () => {
  const link = buildChatAppLink('https://applink.feishu.cn', 'oc_123');
  assert.equal(link, 'https://applink.feishu.cn/client/chat/open?openChatId=oc_123');

  const desc = buildTodoDescription({
    messageId: 'om_msg_01',
    source: 'at_me',
    senderName: '张三',
    senderId: 'ou_sender_1',
    chatId: 'oc_123',
    chatName: '产品研发群',
    createTimeMs: 1766050000000,
    rawText: '请今天下班前同步一下压测结论',
    chatLink: link,
  });

  assert.match(desc, /群聊 @我/);
  assert.match(desc, /产品研发群 \(oc_123\)/);
  assert.match(desc, /张三 \(ou_sender_1\)/);
  assert.match(desc, /message_id：om_msg_01/);
  assert.match(desc, /会话链接：https:\/\/applink\.feishu\.cn\/client\/chat\/open\?openChatId=oc_123/);
  assert.match(desc, /请今天下班前同步一下压测结论/);

  const hugeDesc = buildTodoDescription({
    messageId: 'om_huge',
    source: 'p2p',
    senderName: '李四',
    rawText: '测'.repeat(5000),
  });
  assert.ok(Array.from(hugeDesc).length <= 3000);
});

test('SeenMessageStore persists deduplication across SQLite reopens', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-atme-sqlite-'));
  const dbPath = path.join(tmpDir, 'seen.db');
  try {
    const store1 = new SeenMessageStore(dbPath);
    assert.equal(store1.has('om_1'), false);
    store1.markSeen({
      messageId: 'om_1',
      source: 'at_me',
      chatId: 'oc_1',
      senderId: 'ou_a',
      taskGuid: 'task_guid_1',
      summary: '核对账单',
    });
    assert.equal(store1.has('om_1'), true);
    assert.equal(store1.count(), 1);
    store1.close();

    const store2 = new SeenMessageStore(dbPath);
    assert.equal(store2.has('om_1'), true);
    const rec = store2.get('om_1');
    assert.equal(rec?.taskGuid, 'task_guid_1');
    assert.equal(store2.listRecent(5).length, 1);
    store2.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('OAuth helpers build PKCE authorize URL and store token with 0600 permissions', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-atme-oauth-'));
  try {
    const cfg = makeTestConfig(tmpDir);
    const pkce = generatePkcePair();
    assert.ok(pkce.codeVerifier.length >= 43);
    assert.ok(pkce.codeChallenge.length >= 43);

    const url = new URL(
      buildAuthorizeUrl(cfg, {
        state: 'state_123',
        codeChallenge: pkce.codeChallenge,
      }),
    );
    assert.equal(url.origin, 'https://accounts.feishu.cn');
    assert.equal(url.pathname, '/open-apis/authen/v1/authorize');
    assert.equal(url.searchParams.get('client_id'), 'cli_test_app');
    assert.equal(url.searchParams.get('redirect_uri'), 'http://127.0.0.1:8848/callback');
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.match(url.searchParams.get('scope') ?? '', /offline_access/);

    const token: StoredUserToken = {
      access_token: 'u-access-token',
      refresh_token: 'u-refresh-token',
      token_type: 'Bearer',
      scope: 'offline_access im:message:readonly task:task:write',
      expires_at: Date.now() + 3600_000,
      open_id: 'ou_me_123',
      name: '梁鹏展',
      obtained_at: new Date().toISOString(),
    };
    saveStoredToken(cfg.atMeTodo.tokenFilePath, token);
    const stat = fs.statSync(cfg.atMeTodo.tokenFilePath);
    assert.equal(stat.mode & 0o777, 0o600);

    const loaded = loadStoredToken(cfg.atMeTodo.tokenFilePath);
    assert.equal(loaded?.open_id, 'ou_me_123');
    assert.equal(loaded?.refresh_token, 'u-refresh-token');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('parseFeishuTimestampMs and formatFeishuApiError handle edge cases', () => {
  assert.equal(parseFeishuTimestampMs('1766050000'), 1766050000000);
  assert.equal(parseFeishuTimestampMs('1766050000123'), 1766050000123);
  assert.equal(parseFeishuTimestampMs(undefined), undefined);

  assert.equal(
    formatFeishuApiError({ response: { status: 403, data: { code: 99991672, msg: 'no permission' } } }),
    'code=99991672 http=403 no permission',
  );
});

test('pollAtMeTodoOnce supports dry-run, live task creation, dedup, self/bot filter, and im_v1 fallback', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-atme-poll-'));
  try {
    const cfg = makeTestConfig(tmpDir);
    const nowMs = 1766050000_000;
    const myOpenId = 'ou_me';

    const fakeToken: StoredUserToken = {
      access_token: 'u-valid-token',
      refresh_token: 'u-refresh',
      token_type: 'Bearer',
      expires_at: nowMs + 3600_000,
      open_id: myOpenId,
      name: '梁鹏展',
      obtained_at: new Date(nowMs).toISOString(),
    };

    const createdPayloads: unknown[] = [];

    const mockClient = {
      request: async () => ({
        code: 0,
        data: {
          items: [
            { chat_id: 'oc_group_1', name: '核心研发群', chat_mode: 'group' },
            { chat_id: 'oc_p2p_1', name: '李总', chat_mode: 'p2p' },
            { chat_id: 'oc_bot_1', name: '开发者小助手', chat_mode: 'p2p' },
          ],
        },
      }),
      im: {
        v1: {
          message: {
            list: async (payload: { params: { container_id: string } }) => {
              const cid = payload.params.container_id;
              if (cid === 'oc_group_1') {
                return {
                  code: 0,
                  data: {
                    items: [
                      {
                        message_id: 'om_at_1',
                        msg_type: 'text',
                        create_time: String(nowMs - 30_000),
                        sender: { id: 'ou_colleague', sender_type: 'user' },
                        body: { content: JSON.stringify({ text: '@_user_1 请帮忙排查一下今天生产日志报错' }) },
                        mentions: [{ key: '@_user_1', id: myOpenId, name: '梁鹏展' }],
                      },
                      {
                        // 群里普通消息未 @ 我，应被过滤
                        message_id: 'om_other_group',
                        msg_type: 'text',
                        create_time: String(nowMs - 25_000),
                        sender: { id: 'ou_colleague', sender_type: 'user' },
                        body: { content: JSON.stringify({ text: '大家下午好' }) },
                      },
                      {
                        // 自己发的消息，应被过滤
                        message_id: 'om_self_1',
                        msg_type: 'text',
                        create_time: String(nowMs - 20_000),
                        sender: { id: myOpenId, sender_type: 'user' },
                        body: { content: JSON.stringify({ text: '我自己发的消息' }) },
                        mentions: [{ key: '@_user_1', id: myOpenId, name: '梁鹏展' }],
                      },
                    ],
                  },
                };
              }
              if (cid === 'oc_p2p_1') {
                return {
                  code: 0,
                  data: {
                    items: [
                      {
                        message_id: 'om_p2p_1',
                        msg_type: 'text',
                        create_time: String(nowMs - 10_000),
                        sender: { id: 'ou_boss', sender_type: 'user' },
                        body: { content: JSON.stringify({ text: '好的' }) },
                      },
                    ],
                  },
                };
              }
              return {
                code: 0,
                data: {
                  items: [
                    {
                      message_id: 'om_bot_1',
                      msg_type: 'interactive',
                      create_time: String(nowMs - 5_000),
                      sender: { id: 'cli_bot', sender_type: 'app' },
                      body: { content: JSON.stringify({ title: '系统通知', elements: [] }) },
                    },
                  ],
                },
              };
            },
            search: async (payload: { data?: { filter?: { is_at_me?: boolean; chat_type?: string } } }) => {
              if (payload.data?.filter?.is_at_me) {
                return {
                  code: 0,
                  data: {
                    has_more: false,
                    items: [
                      {
                        id: 'om_at_1',
                        meta_data: {
                          message_id: 'om_at_1',
                          chat_id: 'oc_group_1',
                          from_id: 'ou_colleague',
                          create_time: String(Math.floor((nowMs - 30_000) / 1000)),
                        },
                      },
                    ],
                  },
                };
              }
              return { code: 0, data: { has_more: false, items: [] } };
            },
            get: async (payload: { path: { message_id: string } }) => {
              const id = payload.path.message_id;
              if (id === 'om_at_1') {
                return {
                  code: 0,
                  data: {
                    items: [
                      {
                        message_id: 'om_at_1',
                        chat_id: 'oc_group_1',
                        msg_type: 'text',
                        create_time: String(nowMs - 30_000),
                        sender: { id: 'ou_colleague', sender_type: 'user', sender_name: '张三' },
                        body: { content: JSON.stringify({ text: '@_user_1 请帮忙排查一下今天生产日志报错' }) },
                        mentions: [{ key: '@_user_1', id: myOpenId, name: '梁鹏展' }],
                      },
                    ],
                  },
                };
              }
              if (id === 'om_p2p_1') {
                return {
                  code: 0,
                  data: {
                    items: [
                      {
                        message_id: 'om_p2p_1',
                        chat_id: 'oc_p2p_1',
                        msg_type: 'text',
                        create_time: String(nowMs - 10_000),
                        sender: { id: 'ou_boss', sender_type: 'user', sender_name: '李总' },
                        body: { content: JSON.stringify({ text: '好的' }) },
                      },
                    ],
                  },
                };
              }
              if (id === 'om_bot_1') {
                return {
                  code: 0,
                  data: {
                    items: [
                      {
                        message_id: 'om_bot_1',
                        chat_id: 'oc_bot_1',
                        msg_type: 'interactive',
                        create_time: String(nowMs - 5_000),
                        sender: { id: 'cli_bot', sender_type: 'app', sender_name: '开发者小助手' },
                        body: { content: JSON.stringify({ title: '系统通知', elements: [] }) },
                      },
                    ],
                  },
                };
              }
              return {
                code: 0,
                data: {
                  items: [
                    {
                      message_id: id,
                      chat_id: 'oc_group_1',
                      msg_type: 'text',
                      create_time: String(nowMs - 20_000),
                      sender: { id: myOpenId, sender_type: 'user', sender_name: '梁鹏展' },
                      body: { content: JSON.stringify({ text: '我自己发的消息' }) },
                    },
                  ],
                },
              };
            },
          },
          chat: {
            get: async () => ({ code: 0, data: { name: '核心研发群' } }),
          },
        },
      },
      search: {
        v2: {
          message: {
            create: async (payload: { data: { at_chatter_ids?: string[]; chat_type?: string } }) => {
              if (payload.data.at_chatter_ids) {
                return { code: 0, data: { items: ['om_at_1', 'om_self_1'], has_more: false } };
              }
              return { code: 0, data: { items: ['om_p2p_1', 'om_bot_1'], has_more: false } };
            },
          },
        },
      },
      task: {
        v2: {
          task: {
            create: async (payload: { data: { summary: string; members?: unknown[]; client_token?: string } }) => {
              createdPayloads.push(payload);
              return {
                code: 0,
                data: {
                  task: {
                    guid: `guid_${createdPayloads.length}`,
                    summary: payload.data.summary,
                  },
                },
              };
            },
          },
        },
      },
    } as unknown as lark.Client;

    const logs: string[] = [];
    // 1. dry-run 不创建待办、不写入 seen.db，优先走 chat_scan 并过滤非 @我 / 自己 / 机器人通知
    const dryRes = await pollAtMeTodoOnce(cfg, {
      dryRun: true,
      nowMs,
      client: mockClient,
      token: fakeToken,
      logger: (l) => logs.push(l),
    });
    assert.equal(dryRes.searchBackendUsed, 'chat_scan');
    assert.equal(dryRes.matchedCount, 2);
    assert.equal(dryRes.createdCount, 0);
    assert.equal(createdPayloads.length, 0);
    assert.equal(dryRes.candidates[0].summary, '请帮忙排查一下今天生产日志报错');
    assert.equal(dryRes.candidates[1].summary, '李总：好的');

    // 2. 正式执行 -> 建 2 条待办，且只指派给自己
    const liveRes = await pollAtMeTodoOnce(cfg, {
      dryRun: false,
      nowMs,
      client: mockClient,
      token: fakeToken,
      logger: (l) => logs.push(l),
    });
    assert.equal(liveRes.createdCount, 2);
    assert.equal(liveRes.failedCount, 0);
    assert.equal(createdPayloads.length, 2);
    const firstPayload = createdPayloads[0] as {
      data: { members: Array<{ id: string; role: string }>; client_token: string };
    };
    assert.deepEqual(firstPayload.data.members, [{ id: myOpenId, type: 'user', role: 'assignee' }]);
    assert.equal(firstPayload.data.client_token, deriveClientToken('om_at_1'));

    // 3. 再次执行 -> seen.db 去重，跳过 2 条，新建 0 条
    const secondRes = await pollAtMeTodoOnce(cfg, {
      dryRun: false,
      nowMs,
      client: mockClient,
      token: fakeToken,
      logger: (l) => logs.push(l),
    });
    assert.equal(secondRes.skippedSeenCount, 2);
    assert.equal(secondRes.createdCount, 0);
    assert.equal(createdPayloads.length, 2);

    // 4. auto 模式下当 chat_scan 失败时回退 search_v2，search_v2 也失败时再回退 im_v1
    const fallbackV2Client = {
      ...mockClient,
      request: async () => {
        throw { response: { status: 403, data: { code: 99991672, msg: 'no im:chat:read' } } };
      },
    } as unknown as lark.Client;

    const fbV2Res = await pollAtMeTodoOnce(cfg, {
      dryRun: true,
      nowMs,
      client: fallbackV2Client,
      token: fakeToken,
      logger: (l) => logs.push(l),
    });
    assert.equal(fbV2Res.searchBackendUsed, 'search_v2');
    assert.equal(fbV2Res.matchedCount, 2);
    assert.equal(fbV2Res.skippedSeenCount, 2);

    const fallbackImClient = {
      ...fallbackV2Client,
      search: {
        v2: {
          message: {
            create: async () => {
              throw { response: { status: 403, data: { code: 99991672, msg: 'no search_v2 perm' } } };
            },
          },
        },
      },
    } as unknown as lark.Client;

    const fbImRes = await pollAtMeTodoOnce(cfg, {
      dryRun: true,
      nowMs,
      client: fallbackImClient,
      token: fakeToken,
      logger: (l) => logs.push(l),
    });
    assert.equal(fbImRes.searchBackendUsed, 'im_v1');
    assert.equal(fbImRes.matchedCount, 1);
    assert.equal(fbImRes.skippedSeenCount, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolveEffectiveLookbackSeconds dynamically expands after sleep and caps at maxCatchup', () => {
  const now = 1797840000_000;
  // 正常 5s 轮询 -> 保持 600s
  const normal = resolveEffectiveLookbackSeconds({
    baseLookbackSeconds: 600,
    maxCatchupSeconds: 86400,
    lastSuccessPollMs: now - 5_000,
    nowMs: now,
  });
  assert.equal(normal.effectiveLookbackSeconds, 600);
  assert.equal(normal.isCatchup, false);

  // Mac 休眠 2 小时 (7200s) -> 自动扩窗到 7320s
  const slept = resolveEffectiveLookbackSeconds({
    baseLookbackSeconds: 600,
    maxCatchupSeconds: 86400,
    lastSuccessPollMs: now - 7200_000,
    nowMs: now,
  });
  assert.equal(slept.effectiveLookbackSeconds, 7320);
  assert.equal(slept.isCatchup, true);

  // 停机 3 天 -> 封顶 86400s
  const longOutage = resolveEffectiveLookbackSeconds({
    baseLookbackSeconds: 600,
    maxCatchupSeconds: 86400,
    lastSuccessPollMs: now - 3 * 86400_000,
    nowMs: now,
  });
  assert.equal(longOutage.effectiveLookbackSeconds, 86400);
  assert.equal(longOutage.isCatchup, true);

  // 手动指定 --lookback -> 优先按手动值
  const explicit = resolveEffectiveLookbackSeconds({
    explicitLookbackSeconds: 1800,
    baseLookbackSeconds: 600,
    maxCatchupSeconds: 86400,
    lastSuccessPollMs: now - 7200_000,
    nowMs: now,
  });
  assert.equal(explicit.effectiveLookbackSeconds, 1800);
});

test('chat_scan catches @me replies inside old threads and expands lookback after sleep', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-atme-thread-'));
  try {
    const cfg = makeTestConfig(tmpDir);
    const myOpenId = 'ou_me';
    const t1 = 1797840000_000;
    const t2 = t1 + 3600_000; // 模拟 Mac 休眠 1 小时

    const fakeToken: StoredUserToken = {
      access_token: 'u-valid',
      refresh_token: 'u-refresh',
      token_type: 'Bearer',
      expires_at: t2 + 3600_000,
      open_id: myOpenId,
      name: '梁鹏展',
      obtained_at: new Date(t1).toISOString(),
    };

    const threadCallParams: Array<Record<string, unknown>> = [];
    const createdTitles: string[] = [];
    let hasSleepReply = false;

    const mockClient = {
      request: async () => ({
        code: 0,
        data: {
          items: [{ chat_id: 'oc_topic_group', name: '神兽问题跟踪', chat_mode: 'group' }],
        },
      }),
      im: {
        v1: {
          message: {
            list: async (payload: { params: Record<string, unknown> }) => {
              const p = payload.params;
              if (p.container_id_type === 'chat') {
                // 带 start_time 时，老话题根消息不在当前窗口；无 start_time 时可发现老话题 thread_id
                if (p.start_time) {
                  return { code: 0, data: { items: [], has_more: false } };
                }
                return {
                  code: 0,
                  data: {
                    items: [
                      {
                        message_id: 'om_thread_root_yesterday',
                        thread_id: 'omt_old_thread_1',
                        msg_type: 'text',
                        create_time: String(t1 - 86400_000),
                      },
                    ],
                    has_more: false,
                  },
                };
              }
              if (p.container_id_type === 'thread') {
                threadCallParams.push(p);
                // 确认 thread 请求绝不传 start_time / end_time
                assert.equal(p.start_time, undefined);
                assert.equal(p.end_time, undefined);
                return {
                  code: 0,
                  data: {
                    items: hasSleepReply
                      ? [
                          {
                            message_id: 'om_thread_reply_new',
                            chat_id: 'oc_topic_group',
                            thread_id: 'omt_old_thread_1',
                            msg_type: 'text',
                            create_time: String(t2 - 1800_000), // 休眠期间 30 分钟前发出的楼中楼 @我
                            sender: { id: 'ou_colleague', sender_type: 'user' },
                            body: { content: JSON.stringify({ text: '@_user_1 楼中楼请帮忙看下线上超时' }) },
                            mentions: [{ key: '@_user_1', id: myOpenId, name: '梁鹏展' }],
                          },
                        ]
                      : [],
                    has_more: false,
                  },
                };
              }
              return { code: 0, data: { items: [], has_more: false } };
            },
            get: async (payload: { path: { message_id: string } }) => ({
              code: 0,
              data: {
                items: [
                  {
                    message_id: payload.path.message_id,
                    chat_id: 'oc_topic_group',
                    msg_type: 'text',
                    create_time: String(t2 - 1800_000),
                    sender: { id: 'ou_colleague', sender_type: 'user', sender_name: '吴海宏' },
                    body: { content: JSON.stringify({ text: '@_user_1 楼中楼请帮忙看下线上超时' }) },
                    mentions: [{ key: '@_user_1', id: myOpenId, name: '梁鹏展' }],
                  },
                ],
              },
            }),
          },
          chat: { get: async () => ({ code: 0, data: { name: '神兽问题跟踪' } }) },
        },
      },
      task: {
        v2: {
          task: {
            create: async (payload: { data: { summary: string } }) => {
              createdTitles.push(payload.data.summary);
              return { code: 0, data: { task: { guid: 'guid_thread_1', summary: payload.data.summary } } };
            },
          },
        },
      },
    } as unknown as lark.Client;

    // 1. t1 时刻正常扫描写入 lastSuccessPollMs 水位
    const r1 = await pollAtMeTodoOnce(cfg, {
      dryRun: false,
      nowMs: t1,
      client: mockClient,
      token: fakeToken,
      logger: () => {},
    });
    assert.equal(r1.effectiveLookbackSeconds, 600);
    assert.equal(r1.createdCount, 0);

    // 2. 模拟 Mac 休眠 1 小时期间收到楼中楼 @我，并在 t2 醒来 -> 自动扩大回溯到 3720s 并捕获
    hasSleepReply = true;
    const r2 = await pollAtMeTodoOnce(cfg, {
      dryRun: false,
      nowMs: t2,
      client: mockClient,
      token: fakeToken,
      logger: () => {},
    });
    assert.equal(r2.effectiveLookbackSeconds, 3720);
    assert.equal(r2.threadsScanned, 1);
    assert.equal(r2.createdCount, 1);
    assert.equal(createdTitles[0], '楼中楼请帮忙看下线上超时');
    assert.ok(threadCallParams.length >= 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
