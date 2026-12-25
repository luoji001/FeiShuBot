import path from 'node:path';
import * as lark from '@larksuiteoapi/node-sdk';

export const SUPPORTED_IMAGE_EXTENSIONS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.gif',
  '.bmp',
  '.ico',
  '.tiff',
  '.tif',
  '.heic',
]);

export const MAX_FEISHU_IM_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB

export interface TaskAttachmentItem {
  guid: string;
  fileToken?: string;
  name: string;
  size?: number;
  url: string;
  uploadedAt?: string;
  uploaderId?: string;
}

export interface UploadedTaskImage {
  attachment: TaskAttachmentItem;
  imageKey: string;
}

export interface OutboundMessagePayload {
  msgType: 'text' | 'image' | 'post';
  content: string;
  imageCount: number;
}

export type AttachmentDownloader = (url: string, accessToken: string) => Promise<Buffer>;
export type ImImageUploader = (
  client: lark.Client,
  buffer: Buffer,
  fileName?: string,
) => Promise<string>;

export function isSupportedImageFileName(fileName: string | undefined): boolean {
  if (!fileName) return false;
  const ext = path.extname(fileName.trim()).toLowerCase();
  return SUPPORTED_IMAGE_EXTENSIONS.has(ext);
}

export function isSupportedImageAttachment(item: {
  guid?: string;
  name?: string;
  size?: number;
  url?: string;
}): boolean {
  if (!item.guid || !item.url || !isSupportedImageFileName(item.name)) {
    return false;
  }
  if (item.size !== undefined) {
    const size = Number(item.size);
    if (!Number.isFinite(size) || size <= 0 || size > MAX_FEISHU_IM_IMAGE_BYTES) {
      return false;
    }
  }
  return true;
}

/**
 * 拉取指定待办上「附件」区内的支持图片列表（飞书 Task V2 仅支持 resource_type='task'）。
 */
export async function listTaskImageAttachments(
  client: lark.Client,
  accessToken: string,
  taskGuid: string,
  maxPages = 3,
): Promise<TaskAttachmentItem[]> {
  const listFn = client.task?.v2?.attachment?.list;
  if (typeof listFn !== 'function') {
    return [];
  }

  const results: TaskAttachmentItem[] = [];
  let pageToken: string | undefined;

  for (let page = 0; page < maxPages; page += 1) {
    const res = await listFn.call(
      client.task.v2.attachment,
      {
        params: {
          resource_type: 'task',
          resource_id: taskGuid,
          page_size: 50,
          user_id_type: 'open_id',
          ...(pageToken ? { page_token: pageToken } : {}),
        },
      },
      lark.withUserAccessToken(accessToken),
    );

    if (res.code !== undefined && res.code !== 0) {
      throw { code: res.code, msg: res.msg ?? 'task.v2.attachment.list failed' };
    }

    const items = res.data?.items ?? [];
    for (const item of items) {
      if (!isSupportedImageAttachment(item)) {
        continue;
      }
      results.push({
        guid: item.guid!,
        fileToken: item.file_token,
        name: item.name!,
        size: item.size,
        url: item.url!,
        uploadedAt: item.uploaded_at,
        uploaderId: item.uploader?.id,
      });
    }

    if (!res.data?.has_more || !res.data?.page_token) {
      break;
    }
    pageToken = res.data.page_token;
  }

  return results;
}

/**
 * 下载待办附件临时 URL 内容（先无鉴权请求预签名 URL，遇 401/403 自动带用户 Token 重试一次）。
 */
export async function downloadAttachmentBuffer(
  url: string,
  accessToken: string,
  maxBytes = MAX_FEISHU_IM_IMAGE_BYTES,
  timeoutMs = 30_000,
): Promise<Buffer> {
  const fetchOnce = async (withAuth: boolean): Promise<Response> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, {
        method: 'GET',
        headers: withAuth ? { Authorization: `Bearer ${accessToken}` } : undefined,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  };

  let res = await fetchOnce(false);
  if (res.status === 401 || res.status === 403) {
    res = await fetchOnce(true);
  }
  if (!res.ok) {
    throw new Error(`下载待办图片附件失败: HTTP ${res.status} ${res.statusText}`);
  }

  const contentLengthHeader = res.headers.get('content-length');
  if (contentLengthHeader) {
    const declaredSize = Number(contentLengthHeader);
    if (Number.isFinite(declaredSize) && declaredSize > maxBytes) {
      throw new Error(`待办图片附件超过大小限制 (${declaredSize} > ${maxBytes} bytes)`);
    }
  }

  const arrayBuffer = await res.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);
  if (buffer.length === 0) {
    throw new Error('待办图片附件为空文件 (0 bytes)');
  }
  if (buffer.length > maxBytes) {
    throw new Error(`待办图片附件超过大小限制 (${buffer.length} > ${maxBytes} bytes)`);
  }
  return buffer;
}

/**
 * 将图片 Buffer 以机器人身份上传至飞书 IM，返回可用于发送消息的 image_key。
 */
export async function uploadImageToFeishuIm(
  client: lark.Client,
  buffer: Buffer,
): Promise<string> {
  const createFn = client.im?.v1?.image?.create;
  if (typeof createFn !== 'function') {
    throw new Error('当前飞书 SDK 客户端不支持 im.v1.image.create');
  }

  const res = (await createFn.call(client.im.v1.image, {
    data: {
      image_type: 'message',
      image: buffer,
    },
  })) as
    | {
        image_key?: string;
        code?: number;
        msg?: string;
        data?: { image_key?: string };
      }
    | null;

  if (res && res.code !== undefined && res.code !== 0) {
    throw { code: res.code, msg: res.msg ?? 'im.v1.image.create failed' };
  }

  const imageKey = res?.image_key ?? res?.data?.image_key;
  if (!imageKey) {
    throw new Error('im.v1.image.create 未返回 image_key');
  }
  return imageKey;
}

export async function uploadTaskImagesForReply(params: {
  client: lark.Client;
  accessToken: string;
  attachments: TaskAttachmentItem[];
  downloadAttachment?: AttachmentDownloader;
  uploadImage?: ImImageUploader;
}): Promise<UploadedTaskImage[]> {
  const downloader = params.downloadAttachment ?? downloadAttachmentBuffer;
  const uploader = params.uploadImage ?? uploadImageToFeishuIm;
  const uploaded: UploadedTaskImage[] = [];

  for (const attachment of params.attachments) {
    const buffer = await downloader(attachment.url, params.accessToken);
    const imageKey = await uploader(params.client, buffer, attachment.name);
    uploaded.push({ attachment, imageKey });
  }
  return uploaded;
}

/**
 * 根据文字与已上传的 image_key 列表构造飞书 IM 消息载荷：
 * - 无图：纯文本 text
 * - 纯单图无文字：image 消息
 * - 图文混排或多图：post 富文本消息
 */
export function buildOutboundMessagePayload(
  text: string,
  imageKeys: string[],
): OutboundMessagePayload {
  const trimmedText = text.trim();

  if (imageKeys.length === 0) {
    return {
      msgType: 'text',
      content: JSON.stringify({ text: trimmedText }),
      imageCount: 0,
    };
  }

  if (imageKeys.length === 1 && !trimmedText) {
    return {
      msgType: 'image',
      content: JSON.stringify({ image_key: imageKeys[0] }),
      imageCount: 1,
    };
  }

  const paragraphs: Array<
    Array<{ tag: 'text'; text: string } | { tag: 'img'; image_key: string }>
  > = [];

  if (trimmedText) {
    for (const line of trimmedText.split(/\r?\n/)) {
      paragraphs.push([{ tag: 'text', text: line }]);
    }
  }
  for (const imageKey of imageKeys) {
    paragraphs.push([{ tag: 'img', image_key: imageKey }]);
  }

  return {
    msgType: 'post',
    content: JSON.stringify({
      zh_cn: {
        content: paragraphs,
      },
    }),
    imageCount: imageKeys.length,
  };
}
