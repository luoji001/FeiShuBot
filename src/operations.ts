import type * as lark from '@larksuiteoapi/node-sdk';

export type ReceiveIdType = 'open_id' | 'user_id' | 'union_id' | 'email' | 'chat_id';

export interface BotInfoResponse {
  code?: number;
  msg?: string;
  bot?: {
    activate_status?: number;
    app_name?: string;
    avatar_url?: string;
    ip_white_list?: string[];
    open_id?: string;
  };
}

export async function getBotInfo(client: lark.Client): Promise<BotInfoResponse> {
  return client.request<BotInfoResponse>({
    method: 'GET',
    url: '/open-apis/bot/v3/info',
  });
}

export async function listChats(
  client: lark.Client,
  options: { pageSize?: number; pageToken?: string } = {},
) {
  return client.im.v1.chat.list({
    params: {
      page_size: options.pageSize ?? 20,
      ...(options.pageToken ? { page_token: options.pageToken } : {}),
    },
  });
}

export async function getChat(client: lark.Client, chatId: string) {
  return client.im.v1.chat.get({
    path: { chat_id: chatId },
  });
}

export async function listMessages(
  client: lark.Client,
  options: {
    containerId: string;
    containerIdType?: 'chat' | 'thread';
    pageSize?: number;
    pageToken?: string;
    startTime?: string;
    endTime?: string;
    sortType?: 'ByCreateTimeAsc' | 'ByCreateTimeDesc';
  },
) {
  return client.im.v1.message.list({
    params: {
      container_id_type: options.containerIdType ?? 'chat',
      container_id: options.containerId,
      page_size: options.pageSize ?? 20,
      ...(options.pageToken ? { page_token: options.pageToken } : {}),
      ...(options.startTime ? { start_time: options.startTime } : {}),
      ...(options.endTime ? { end_time: options.endTime } : {}),
      ...(options.sortType ? { sort_type: options.sortType } : {}),
    },
  });
}

export async function sendTextMessage(
  client: lark.Client,
  options: {
    receiveId: string;
    receiveIdType?: ReceiveIdType;
    text: string;
  },
) {
  return client.im.v1.message.create({
    params: {
      receive_id_type: options.receiveIdType ?? 'chat_id',
    },
    data: {
      receive_id: options.receiveId,
      msg_type: 'text',
      content: JSON.stringify({ text: options.text }),
    },
  });
}

export async function sendRawMessage(
  client: lark.Client,
  options: {
    receiveId: string;
    receiveIdType?: ReceiveIdType;
    msgType: string;
    content: string;
  },
) {
  return client.im.v1.message.create({
    params: {
      receive_id_type: options.receiveIdType ?? 'chat_id',
    },
    data: {
      receive_id: options.receiveId,
      msg_type: options.msgType,
      content: options.content,
    },
  });
}

export async function replyTextMessage(
  client: lark.Client,
  options: {
    messageId: string;
    text: string;
    replyInThread?: boolean;
  },
) {
  return client.im.v1.message.reply({
    path: { message_id: options.messageId },
    data: {
      msg_type: 'text',
      content: JSON.stringify({ text: options.text }),
      ...(options.replyInThread ? { reply_in_thread: true } : {}),
    },
  });
}

export async function addReaction(
  client: lark.Client,
  options: {
    messageId: string;
    emojiType: string;
  },
) {
  return client.im.v1.messageReaction.create({
    path: { message_id: options.messageId },
    data: {
      reaction_type: {
        emoji_type: options.emojiType,
      },
    },
  });
}

export async function getDocument(client: lark.Client, documentId: string) {
  return client.docx.v1.document.get({
    path: { document_id: documentId },
  });
}

export async function readDocumentRawContent(client: lark.Client, documentId: string) {
  return client.docx.v1.document.rawContent({
    path: { document_id: documentId },
  });
}

export async function createDocument(
  client: lark.Client,
  options: { title: string; folderToken?: string },
) {
  return client.docx.v1.document.create({
    data: {
      title: options.title,
      ...(options.folderToken ? { folder_token: options.folderToken } : {}),
    },
  });
}

export async function listWikiSpaces(
  client: lark.Client,
  options: { pageSize?: number; pageToken?: string } = {},
) {
  return client.wiki.v2.space.list({
    params: {
      page_size: options.pageSize ?? 20,
      ...(options.pageToken ? { page_token: options.pageToken } : {}),
    },
  });
}

export async function listWikiNodes(
  client: lark.Client,
  options: { spaceId: string; parentNodeToken?: string; pageSize?: number; pageToken?: string },
) {
  return client.wiki.v2.spaceNode.list({
    path: { space_id: options.spaceId },
    params: {
      page_size: options.pageSize ?? 20,
      ...(options.parentNodeToken ? { parent_node_token: options.parentNodeToken } : {}),
      ...(options.pageToken ? { page_token: options.pageToken } : {}),
    },
  });
}

export async function listBitableTables(
  client: lark.Client,
  options: { appToken: string; pageSize?: number; pageToken?: string },
) {
  return client.bitable.v1.appTable.list({
    path: { app_token: options.appToken },
    params: {
      page_size: options.pageSize ?? 20,
      ...(options.pageToken ? { page_token: options.pageToken } : {}),
    },
  });
}

export async function listBitableRecords(
  client: lark.Client,
  options: { appToken: string; tableId: string; pageSize?: number; pageToken?: string },
) {
  return client.bitable.v1.appTableRecord.list({
    path: {
      app_token: options.appToken,
      table_id: options.tableId,
    },
    params: {
      page_size: options.pageSize ?? 20,
      ...(options.pageToken ? { page_token: options.pageToken } : {}),
    },
  });
}

export async function createBitableRecord(
  client: lark.Client,
  options: { appToken: string; tableId: string; fields: Record<string, any> },
) {
  return client.bitable.v1.appTableRecord.create({
    path: {
      app_token: options.appToken,
      table_id: options.tableId,
    },
    data: {
      fields: options.fields,
    },
  });
}

export async function rawRequest(
  client: lark.Client,
  options: {
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    url: string;
    params?: Record<string, unknown>;
    data?: unknown;
  },
) {
  return client.request({
    method: options.method,
    url: options.url,
    params: options.params,
    data: options.data,
  });
}
