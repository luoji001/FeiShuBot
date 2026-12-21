import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type * as lark from '@larksuiteoapi/node-sdk';
import { loadConfig } from '../src/config.js';
import type { StoredUserToken } from '../src/atMeTodo/oauth.js';
import { parseCommentCommand, parseTaskOrigin } from '../src/taskWatch/parser.js';
import { TaskWatchStore } from '../src/taskWatch/store.js';
import { BotChatMembershipCache, pollTaskWatchOnce } from '../src/taskWatch/service.js';

function makeTestConfig(tmpDir: string, extra: Record<string, string> = {}) {
  return loadConfig(
    {
      FEISHU_APP_ID: 'cli_test_app',
      FEISHU_APP_SECRET: 'sec_test_secret',
      FEISHU_DOMAIN: 'feishu',
      FEISHU_DATA_DIR: tmpDir,
      FEISHU_TASK_WATCH_POLL_INTERVAL_SECONDS: '5',
      FEISHU_TASK_WATCH_AUTO_ACK: 'true',
      FEISHU_TASK_WATCH_ACK_TEMPLATE: '已收到，已加入待办跟进',
      FEISHU_TASK_WATCH_DONE_TEMPLATE: '该事项已处理完成，请查收',
      FEISHU_TASK_WATCH_FEEDBACK_COMMENT: 'true',
      ...extra,
    },
    false,
  );
}

test('parseTaskOrigin parses group metadata and excludes p2p tasks', () => {
  const groupDesc = [
    '来源：群聊 @我 · 神兽AIW-Solo (oc_group_1)',
    '发送人：张三 (ou_sender_1)',
    '时间：2026/12/21 15:10:56 (北京时间)',
    'message_id：om_msg_100',
    '会话链接：https://applink.feishu.cn/client/chat/open?openChatId=oc_group_1',
    '',
    '原文：',
    '@梁鹏展 帮忙看一下日志',
  ].join('\n');

  const parsedGroup = parseTaskOrigin(groupDesc);
  assert.equal(parsedGroup.isGroup, true);
  assert.equal(parsedGroup.chatId, 'oc_group_1');
  assert.equal(parsedGroup.chatName, '神兽AIW-Solo');
  assert.equal(parsedGroup.messageId, 'om_msg_100');
  assert.equal(parsedGroup.senderName, '张三');
  assert.equal(parsedGroup.senderId, 'ou_sender_1');

  const p2pDesc = [
    '来源：私聊消息 · oc_p2p_1',
    '发送人：李四 (ou_sender_2)',
    'message_id：om_msg_200',
  ].join('\n');
  const parsedP2p = parseTaskOrigin(p2pDesc);
  assert.equal(parsedP2p.isGroup, false);

  assert.equal(parseTaskOrigin('普通手动待办，无消息来源').isGroup, false);
});

test('parseCommentCommand supports /reply, /done, /ack and ignores normal or feedback comments', () => {
  const templates = {
    ackTemplate: '已收到，已加入待办',
    doneTemplate: '已完成，请查收',
  };

  assert.deepEqual(parseCommentCommand('/reply 明天上午同步进度', templates), {
    action: 'reply',
    rawCommand: '/reply',
    text: '明天上午同步进度',
  });
  assert.deepEqual(parseCommentCommand('/回复 已经修好了', templates), {
    action: 'reply',
    rawCommand: '/回复',
    text: '已经修好了',
  });
  assert.deepEqual(parseCommentCommand('/done', templates), {
    action: 'done',
    rawCommand: '/done',
    text: '已完成，请查收',
  });
  assert.deepEqual(parseCommentCommand('/reply', templates), {
    action: 'done',
    rawCommand: '/reply',
    text: '已完成，请查收',
  });
  assert.deepEqual(parseCommentCommand('/ack', templates), {
    action: 'ack',
    rawCommand: '/ack',
    text: '已收到，已加入待办',
  });

  assert.equal(parseCommentCommand('普通备注信息', templates), null);
  assert.equal(parseCommentCommand('✅ 机器人已引用回复原群「神兽AIW-Solo」：已完成', templates), null);
  assert.equal(parseCommentCommand('⚠️ 无法回复原群：机器人不在群里', templates), null);
});

test('TaskWatchStore persists baseline, watched tasks, and processed comments', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-tw-store-'));
  const dbPath = path.join(tmpDir, 'task-watch.db');
  try {
    const s1 = new TaskWatchStore(dbPath);
    assert.equal(s1.getBaselineTimeMs(), null);
    s1.setBaselineTimeMs(1797837000000);
    s1.upsertTask({
      taskGuid: 'guid_1',
      chatId: 'oc_1',
      chatName: '测试群',
      messageId: 'om_1',
      summary: '排查问题',
      taskCreatedAtMs: 1797837005000,
      ackStatus: 'sent',
      ackReplyMessageId: 'om_reply_1',
    });
    s1.markCommentProcessed({
      commentId: 'cmt_1',
      taskGuid: 'guid_1',
      command: '/done',
      status: 'sent',
      replyMessageId: 'om_reply_2',
      replyText: '已完成',
    });
    s1.close();

    const s2 = new TaskWatchStore(dbPath);
    assert.equal(s2.getBaselineTimeMs(), 1797837000000);
    assert.equal(s2.getTask('guid_1')?.ackStatus, 'sent');
    assert.equal(s2.hasProcessedComment('cmt_1'), true);
    assert.deepEqual(s2.getStats(), {
      watchedTasks: 1,
      processedComments: 1,
      sentReplies: 2,
    });
    s2.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('pollTaskWatchOnce seeds baseline safely, auto-acks new bot-joined group tasks, and executes owner comment commands', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-tw-poll-'));
  try {
    const cfg = makeTestConfig(tmpDir);
    const myOpenId = 'ou_me';
    const t0 = 1797837000_000;

    const fakeToken: StoredUserToken = {
      access_token: 'u-valid',
      refresh_token: 'u-refresh',
      token_type: 'Bearer',
      expires_at: t0 + 3600_000,
      open_id: myOpenId,
      name: '梁鹏展',
      obtained_at: new Date(t0).toISOString(),
    };

    const botReplies: Array<{ messageId: string; text: string }> = [];
    const taskFeedbackComments: Array<{ taskGuid: string; content: string }> = [];

    let currentTasks = [
      {
        guid: 'task_old',
        summary: '旧待办',
        created_at: String(t0 - 60_000),
        updated_at: String(t0 - 60_000),
        description: '来源：群聊 @我 · 神兽AIW-Solo (oc_bot_in)\nmessage_id：om_old',
      },
    ];
    let commentsByTask: Record<string, Array<{ id: string; content: string; creator: { id: string } }>> = {
      task_old: [{ id: 'cmt_old', content: '/done', creator: { id: myOpenId } }],
    };

    const mockClient = {
      im: {
        v1: {
          chat: {
            list: async () => ({
              code: 0,
              data: {
                has_more: false,
                items: [{ chat_id: 'oc_bot_in', name: '神兽AIW-Solo' }],
              },
            }),
          },
          message: {
            reply: async (payload: { path: { message_id: string }; data: { content: string } }) => {
              const parsed = JSON.parse(payload.data.content) as { text: string };
              botReplies.push({ messageId: payload.path.message_id, text: parsed.text });
              return { code: 0, data: { message_id: `om_bot_reply_${botReplies.length}` } };
            },
          },
        },
      },
      task: {
        v2: {
          task: {
            list: async () => ({ code: 0, data: { has_more: false, items: currentTasks } }),
          },
          comment: {
            list: async (payload: { params: { resource_id: string } }) => ({
              code: 0,
              data: {
                has_more: false,
                items: commentsByTask[payload.params.resource_id] ?? [],
              },
            }),
            create: async (payload: { data: { resource_id: string; content: string } }) => {
              taskFeedbackComments.push({
                taskGuid: payload.data.resource_id,
                content: payload.data.content,
              });
              return { code: 0, data: { comment: { id: `cmt_fb_${taskFeedbackComments.length}` } } };
            },
          },
        },
      },
    } as unknown as lark.Client;

    const logs: string[] = [];
    const cache = new BotChatMembershipCache();

    // 1. 首次运行建立基线：不回复历史待办，也不执行历史 /done 评论
    const r1 = await pollTaskWatchOnce(cfg, {
      dryRun: false,
      nowMs: t0,
      client: mockClient,
      token: fakeToken,
      botChatCache: cache,
      logger: (l) => logs.push(l),
    });
    assert.equal(r1.baselineInitialized, true);
    assert.equal(r1.autoAckSentCount, 0);
    assert.equal(botReplies.length, 0);

    // 2. 新增 2 条群聊待办：一条在机器人所在群，一条在机器人不在的群
    currentTasks = [
      ...currentTasks,
      {
        guid: 'task_new_in',
        summary: '检查线上日志',
        created_at: String(t0 + 5_000),
        updated_at: String(t0 + 5_000),
        description: '来源：群聊 @我 · 神兽AIW-Solo (oc_bot_in)\nmessage_id：om_new_in',
      },
      {
        guid: 'task_new_out',
        summary: '其他群消息',
        created_at: String(t0 + 6_000),
        updated_at: String(t0 + 6_000),
        description: '来源：群聊 @我 · 神兽部署 (oc_bot_out)\nmessage_id：om_new_out',
      },
    ];

    const r2 = await pollTaskWatchOnce(cfg, {
      dryRun: false,
      nowMs: t0 + 10_000,
      client: mockClient,
      token: fakeToken,
      botChatCache: cache,
      logger: (l) => logs.push(l),
    });
    assert.equal(r2.autoAckSentCount, 1);
    assert.equal(botReplies.length, 1);
    assert.deepEqual(botReplies[0], {
      messageId: 'om_new_in',
      text: '已收到，已加入待办跟进',
    });

    // 3. 在待办评论区发出指令：
    //    - 非本人发 /reply -> 忽略
    //    - 本人发 /done -> 机器人引用回复固定完成模板 + 待办回写确认评论
    //    - 本人在机器人不在的群待办发 /reply -> 跳过群回复 + 待办写提醒评论
    commentsByTask = {
      ...commentsByTask,
      task_new_in: [
        { id: 'cmt_other', content: '/reply 恶意指令', creator: { id: 'ou_someone_else' } },
        { id: 'cmt_done', content: '/done', creator: { id: myOpenId } },
        { id: 'cmt_custom', content: '/reply 已排查完，端口恢复正常', creator: { id: myOpenId } },
      ],
      task_new_out: [
        { id: 'cmt_out_reply', content: '/reply 测试跨群', creator: { id: myOpenId } },
      ],
    };

    const r3 = await pollTaskWatchOnce(cfg, {
      dryRun: false,
      nowMs: t0 + 15_000,
      client: mockClient,
      token: fakeToken,
      botChatCache: cache,
      logger: (l) => logs.push(l),
    });
    assert.equal(r3.commentRepliesSentCount, 2);
    assert.equal(botReplies.length, 3);
    assert.deepEqual(botReplies[1], {
      messageId: 'om_new_in',
      text: '该事项已处理完成，请查收',
    });
    assert.deepEqual(botReplies[2], {
      messageId: 'om_new_in',
      text: '已排查完，端口恢复正常',
    });
    assert.equal(taskFeedbackComments.length, 3);
    const outFeedback = taskFeedbackComments.find((c) => c.taskGuid === 'task_new_out');
    assert.ok(outFeedback);
    assert.match(outFeedback.content, /无法回复原群/);

    // 4. 再跑一轮 -> 所有回执和评论均已去重，不再发任何消息
    const r4 = await pollTaskWatchOnce(cfg, {
      dryRun: false,
      nowMs: t0 + 20_000,
      client: mockClient,
      token: fakeToken,
      botChatCache: cache,
      logger: (l) => logs.push(l),
    });
    assert.equal(r4.autoAckSentCount, 0);
    assert.equal(r4.commentRepliesSentCount, 0);
    assert.equal(botReplies.length, 3);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
