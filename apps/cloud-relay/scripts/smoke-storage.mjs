import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  LocalPrivateObjectStore,
  MAX_IMAGE_BYTES,
  ObjectStoreValidationError,
  createObjectStore,
  validateImage
} from "../src/storage/object-store.ts";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

async function temporaryStore(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cloud-relay-storage-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, store: new LocalPrivateObjectStore(directory) };
}

async function expectCode(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof ObjectStoreValidationError);
    assert.equal(error.code, code);
    return true;
  });
}

test("local 对象写入后可读取、权限为 0600、可幂等删除", async (t) => {
  const { directory, store } = await temporaryStore(t);
  const key = "usr_test/attachments/obj_test";
  const body = Buffer.from("private-image-bytes");

  await store.put("usr_test", key, body, "image/png");
  assert.deepEqual(await store.get(key), body);

  const fileStat = await stat(path.join(directory, ...key.split("/")));
  assert.equal(fileStat.mode & 0o777, 0o600);

  const signed = await store.signGet(key, 60);
  assert.match(signed, /^\/v1\/objects\/usr_test\/attachments\/obj_test\?expires=\d+$/);

  await store.delete(key);
  await assert.rejects(store.get(key), { code: "ENOENT" });
  await store.delete(key);
});

test("local 存储拒绝路径穿越、绝对路径、反斜杠和编码绕过", async (t) => {
  const { store } = await temporaryStore(t);
  const body = Buffer.from("attack");
  const invalidKeys = [
    "../escape.txt",
    "usr_test/../../escape.txt",
    "/tmp/escape.txt",
    "usr_test/..\\escape.txt",
    "usr_test/%2e%2e/escape.txt",
    "usr_test//escape.txt",
    "usr_test/./escape.txt",
    "usr_test/",
    "..",
    "."
  ];

  for (const key of invalidKeys) {
    await expectCode(store.put("usr_test", key, body, "text/plain"), "INVALID_OBJECT_KEY");
    await expectCode(store.get(key), "INVALID_OBJECT_KEY");
    await expectCode(store.delete(key), "INVALID_OBJECT_KEY");
    await expectCode(store.signGet(key), "INVALID_OBJECT_KEY");
  }
});

test("图片校验不信任声明 MIME，并识别四种真实文件头", () => {
  assert.throws(
    () => validateImage({ mimeType: "image/png", bytes: Buffer.from("not a png") }),
    (error) => error instanceof ObjectStoreValidationError && error.code === "INVALID_IMAGE"
  );

  const cases = [
    { bytes: PNG_SIGNATURE, mimeType: "image/png", ext: "png" },
    { bytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0]), mimeType: "image/jpeg", ext: "jpg" },
    { bytes: Buffer.from("GIF89a"), mimeType: "image/gif", ext: "gif" },
    {
      bytes: Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP")]),
      mimeType: "image/webp",
      ext: "webp"
    }
  ];

  for (const item of cases) {
    const result = validateImage({ mimeType: "application/octet-stream", bytes: item.bytes });
    assert.equal(result.mimeType, item.mimeType);
    assert.equal(result.ext, item.ext);
    assert.equal(result.extension, item.ext);
  }
});

test("图片默认硬上限为 8 MiB，超限明确拒绝", () => {
  assert.equal(MAX_IMAGE_BYTES, 8 * 1024 * 1024);

  const exactLimit = Buffer.concat([
    PNG_SIGNATURE,
    Buffer.alloc(MAX_IMAGE_BYTES - PNG_SIGNATURE.length)
  ]);
  assert.equal(validateImage({ mimeType: "image/png", bytes: exactLimit }).size, MAX_IMAGE_BYTES);

  const tooLarge = Buffer.concat([
    PNG_SIGNATURE,
    Buffer.alloc(MAX_IMAGE_BYTES - PNG_SIGNATURE.length + 1)
  ]);
  assert.throws(
    () => validateImage({ mimeType: "image/png", bytes: tooLarge }),
    (error) => error instanceof ObjectStoreValidationError && error.code === "IMAGE_TOO_LARGE"
  );

  assert.throws(
    () => validateImage({ mimeType: "image/png", bytes: PNG_SIGNATURE, maxBytes: 4 }),
    (error) => error instanceof ObjectStoreValidationError && error.code === "IMAGE_TOO_LARGE"
  );
});

test("工厂支持 local；OSS 缺配置时给出明确字段错误", async (t) => {
  const { directory } = await temporaryStore(t);
  assert.ok(createObjectStore({ driver: "local", localDir: directory }));
  assert.throws(
    () => createObjectStore({ driver: "oss", bucket: "private-bucket" }),
    /OSS 对象存储配置不完整/
  );
});
