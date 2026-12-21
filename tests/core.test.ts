import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig, resolveDomainUrl } from '../src/config.js';
import { parseMessageContent, stripAtPlaceholders } from '../src/handlers/messageHandler.js';
import { EventDeduplicator, EventStore } from '../src/store.js';

test('resolveDomainUrl resolves aliases and custom urls', () => {
  assert.equal(resolveDomainUrl('feishu'), 'https://open.feishu.cn');
  assert.equal(resolveDomainUrl('lark'), 'https://open.larksuite.com');
  assert.equal(resolveDomainUrl('https://open.example.com/'), 'https://open.example.com');
});

test('loadConfig validates required credentials', () => {
  assert.throws(() => loadConfig({}, false), /FEISHU_APP_ID/);
  assert.throws(() => loadConfig({ FEISHU_APP_ID: 'cli_test' }, false), /FEISHU_APP_SECRET/);

  const cfg = loadConfig(
    {
      FEISHU_APP_ID: 'cli_test',
      FEISHU_APP_SECRET: 'secret_test',
      FEISHU_DOMAIN: 'lark',
      FEISHU_AUTO_REPLY_PING: 'true',
      FEISHU_LOG_LEVEL: 'debug',
    },
    false,
  );

  assert.equal(cfg.appId, 'cli_test');
  assert.equal(cfg.domainUrl, 'https://open.larksuite.com');
  assert.equal(cfg.autoReplyPing, true);
  assert.equal(cfg.logLevel, 'debug');
});

test('parseMessageContent extracts text, post, image and strips @ placeholders', () => {
  const textMsg = parseMessageContent('text', JSON.stringify({ text: '@_user_1 /ping ' }));
  assert.equal(textMsg.text, '@_user_1 /ping ');
  assert.equal(stripAtPlaceholders(textMsg.text), '/ping');

  const postMsg = parseMessageContent(
    'post',
    JSON.stringify({
      title: '日报',
      content: [
        [
          { tag: 'text', text: '今天完成 ' },
          { tag: 'at', user_name: '张三' },
        ],
      ],
    }),
  );
  assert.equal(postMsg.text, '日报\n今天完成 @张三');

  const imgMsg = parseMessageContent('image', JSON.stringify({ image_key: 'img_v3_123' }));
  assert.equal(imgMsg.text, '[image: img_v3_123]');

  const cardMsg = parseMessageContent(
    'interactive',
    JSON.stringify({
      title: '应用审批通过',
      elements: [
        [{ tag: 'text', text: '你的应用已发布成功' }],
        [{ tag: 'button', text: '打开应用' }],
      ],
    }),
  );
  assert.equal(cardMsg.text, '应用审批通过\n你的应用已发布成功');
});

test('EventStore persists and filters recent JSONL events', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-bridge-test-'));
  try {
    const store = new EventStore(tmpDir);
    store.append({
      receivedAt: '2026-12-18T00:00:00.000Z',
      eventType: 'im.message.receive_v1',
      chatId: 'oc_1',
      text: 'hello',
      payload: { ok: 1 },
    });
    store.append({
      receivedAt: '2026-12-18T00:00:01.000Z',
      eventType: 'im.message.reaction.created_v1',
      chatId: 'oc_2',
      payload: { ok: 2 },
    });

    assert.equal(store.readRecent({ limit: 10 }).length, 2);
    const filtered = store.readRecent({ eventType: 'im.message.receive_v1', chatId: 'oc_1' });
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].text, 'hello');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('EventDeduplicator deduplicates within TTL and allows expiry', () => {
  const dedup = new EventDeduplicator(1000, 10);
  assert.equal(dedup.isDuplicate('evt_1', 100), false);
  assert.equal(dedup.isDuplicate('evt_1', 500), true);
  assert.equal(dedup.isDuplicate('evt_1', 1200), false);
});
