import { test } from "node:test";
import assert from "node:assert/strict";
import { imageSize } from "../src/images.ts";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAIAAAA2iEnWAAAACXBIWXMAAAAAAAAAAQCEeRdzAAAAHElEQVR4nGP8z8DA+J+BhZHh/39GRhYGIMH4HwA/dwYL2sSRrgAAAABJRU5ErkJggg==",
  "base64",
);
const gif = Buffer.from("R0lGODdhAQABAIAAAAAAAAAAACH5BAkAAAAALAAAAAABAAEAAAICRAEAOw==", "base64");
const jpeg = Buffer.from(
  "/9j//gAQTGF2YzYzLjI0LjEwMAD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/"
    + "xABnAAEBAAAAAAAAAAAAAAAAAAAEBwEBAQEAAAAAAAAAAAAAAAAABgQFEAABBAICAwEAAAAAAAAAAAABAwIEBQYAERJ1tCE2EQACAwEAAgEFAQAAAAAAAAADBAIFAQYAB7V2s3QSNzX/"
    + "wAARCAADAAIDARIAAhIAAxIA/9oADAMBAAIRAxEAPwCdXWU5HV3NlAh2s5GNEmSosdILvcE0UVnpps7PLnnqxoHLiSePp0GVfp7zylh7Kmv+R9OetOj5SgurPnFDv2dTXWLpRlaWgVltUZzTguqwFcMZEnLcEAQxQzf1hHI5meJvW386436co/"
    + "jweZdZcksK5Nx2t5p5plYDDLbfM8400yco4zKdhg9XMxjFnuzKUs5TnLdlLd3fI6H/AA6v8FT7EPP/2Q==",
  "base64",
);
const corrupt = /只支持 PNG、JPEG、GIF 图片，或文件已损坏/;

test("读取完整 PNG、GIF、JPEG 的宽高，拒绝不支持的格式", () => {
  assert.deepEqual(imageSize(png), { ow: 2, oh: 3 });
  assert.deepEqual(imageSize(gif), { ow: 1, oh: 1 });
  assert.deepEqual(imageSize(jpeg), { ow: 2, oh: 3 });
  assert.throws(() => imageSize(Buffer.from("RIFF0000WEBPVP8 ")), corrupt);
});

test("拒绝具有宽高字段但缺少图片数据或结束标记的文件", () => {
  const jpegFrame = jpeg.indexOf(Buffer.from([0xff, 0xc0]));
  for (const bytes of [png.subarray(0, 33), gif.subarray(0, 13), jpeg.subarray(0, jpegFrame + 19),
    png.subarray(0, -12), gif.subarray(0, -1), jpeg.subarray(0, -2)]) {
    assert.throws(() => imageSize(bytes), corrupt, bytes.subarray(0, 8).toString("hex"));
  }
});

test("JPEG 段的数据中出现结束标记字节时，仍要求独立的结束标记", () => {
  const comment = Buffer.from([0xff, 0xfe, 0, 4, 0xff, 0xd9]);
  const throughComment = Buffer.concat([jpeg.subarray(0, -2), comment]);
  assert.throws(() => imageSize(throughComment), corrupt);
  assert.deepEqual(imageSize(Buffer.concat([throughComment, jpeg.subarray(-2)])), { ow: 2, oh: 3 });
});

test("拒绝伪造的图片签名、声明的长度超出文件及零尺寸", () => {
  const badSignature = Buffer.from(png);
  badSignature[0] = 0;
  const badChunk = Buffer.from(png);
  badChunk.writeUInt32BE(0xffffffff, 33);
  const noWidth = Buffer.from(gif);
  noWidth.writeUInt16LE(0, 6);
  const badSegment = Buffer.from(jpeg);
  badSegment.writeUInt16BE(0xffff, 4);
  for (const bytes of [badSignature, badChunk, noWidth, badSegment]) {
    assert.throws(() => imageSize(bytes), corrupt, bytes.subarray(0, 8).toString("hex"));
  }
});
