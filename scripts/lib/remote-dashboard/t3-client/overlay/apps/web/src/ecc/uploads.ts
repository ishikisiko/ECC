import * as Effect from "effect/Effect";

const limit = 5 * 1024 * 1024;
const ttl = 10 * 60_000;
const pathPrefix = "/api/attachments/upload/";
const identifier = /^[\w-]{1,140}$/;
const reserved = new Map<string, { name: string; mimeType: string; sizeBytes: number; expiresAt: number }>();
const urls = new Map<string, string>();

function cacheKey(id: string) {
  if (!identifier.test(id)) throw new Error("附件编号无效。");
  return location.origin + pathPrefix + id;
}

function draftCache() {
  return caches.open("ecc-draft-attachments-v1");
}

async function read(id: string) {
  const cache = await draftCache();
  const key = cacheKey(id);
  const result = await cache.match(key);
  if (!result) return undefined;
  if (Number(result.headers.get("x-ecc-expires")) < Date.now()) {
    await cache.delete(key);
    return undefined;
  }
  return result;
}

async function save(id: string, file: Blob, name: string, mimeType: string) {
  if (file.size > limit) throw new Error("单个附件最多 5 MiB。");
  const cache = await draftCache();
  for (const key of await cache.keys()) {
    const stored = await cache.match(key);
    if (stored && Number(stored.headers.get("x-ecc-expires")) < Date.now()) await cache.delete(key);
  }
  if ((await cache.keys()).length >= 64 && !await cache.match(cacheKey(id))) throw new Error("草稿附件过多，请移除不用的附件。");
  await cache.put(cacheKey(id), new Response(file, {
    headers: { "content-type": mimeType, "x-ecc-filename": encodeURIComponent(name), "x-ecc-expires": String(Date.now() + ttl) },
  }));
}

function base64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

export async function eccUploadBytes(input: { url: string; file: File; mimeType: string; signal: AbortSignal; onProgress?: (progress: number) => void }) {
  const url = new URL(input.url);
  if (url.origin !== location.origin || !url.pathname.startsWith(pathPrefix)) throw new Error("附件地址无效。");
  const id = url.pathname.slice(pathPrefix.length);
  const slot = reserved.get(id);
  if (!slot || slot.expiresAt < Date.now() || slot.sizeBytes !== input.file.size || slot.mimeType !== input.mimeType) throw new Error("附件已过期，请重新添加。");
  input.signal.throwIfAborted();
  await save(id, input.file, slot.name, slot.mimeType);
  reserved.delete(id);
  input.signal.throwIfAborted();
  input.onProgress?.(1);
}

export const preparedAttachments = {
  async lookup(id: string) {
    const item = await read(id);
    if (!item) return undefined;
    return { name: decodeURIComponent(item.headers.get("x-ecc-filename") || "附件"), mime: item.headers.get("content-type") || "application/octet-stream", data: await base64(await item.blob()) };
  },
  reserve(input: { name: string; mimeType: string; sizeBytes: number }) {
    if (input.sizeBytes <= 0 || input.sizeBytes > limit) return Effect.fail(new Error("单个附件最多 5 MiB。"));
    for (const [id, slot] of reserved) if (slot.expiresAt < Date.now()) reserved.delete(id);
    const attachmentId = crypto.randomUUID();
    const expiresAt = Date.now() + ttl;
    reserved.set(attachmentId, { ...input, expiresAt });
    return Effect.succeed({ attachmentId, relativeUrl: pathPrefix + attachmentId, expiresAt });
  },
  persist(input: { attachments: ReadonlyArray<{ id?: string; name: string; mimeType: string; sizeBytes: number; type: string; dataUrl: string }> }) {
    return Effect.tryPromise({ try: async () => ({ attachments: await Promise.all(input.attachments.map(async ({ dataUrl, ...attachment }) => {
      if (attachment.sizeBytes > limit || !/^data:image\/[\w.+-]+;base64,/i.test(dataUrl)) throw new Error("图片附件格式无效或超过 5 MiB。");
      const id = attachment.id ?? crypto.randomUUID();
      await save(id, await (await fetch(dataUrl)).blob(), attachment.name, attachment.mimeType);
      return { ...attachment, id };
    })) }), catch: error => error });
  },
  remove(input: { attachmentId: string }) {
    return Effect.tryPromise({ try: async () => {
      const id = input.attachmentId;
      reserved.delete(id);
      const url = urls.get(id);
      if (url) URL.revokeObjectURL(url);
      urls.delete(id);
      await (await draftCache()).delete(cacheKey(id));
    }, catch: error => error });
  },
  assetUrl(input: { resource: { _tag: string; attachmentId?: string } }) {
    return Effect.tryPromise({ try: async () => {
      const id = input.resource.attachmentId;
      if (input.resource._tag !== "attachment" || !id || !identifier.test(id)) throw new Error("ECC 无法打开该资源。");
      const prepared = await read(id);
      if (prepared) {
        const current = urls.get(id) ?? URL.createObjectURL(await prepared.blob());
        urls.set(id, current);
        return { relativeUrl: current, expiresAt: Date.now() + ttl };
      }
      const relativeUrl = "/api/remote/attachment/" + encodeURIComponent(id);
      return { relativeUrl, expiresAt: Date.now() + ttl };
    }, catch: error => error });
  },
};
