// 从图片文件头读宽高：幕布节点的图片要带原图宽高（ow / oh）才能排版
// shortcut: 只认 PNG、JPEG、GIF，不处理 JPEG 的 EXIF 旋转；需要 WebP 等格式时再加
export function imageSize(bytes: Uint8Array): { ow: number; oh: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ascii = (start: number, end: number) => String.fromCharCode(...bytes.subarray(start, end));
  if (bytes.length >= 24 && ascii(1, 4) === "PNG") {
    return { ow: view.getUint32(16), oh: view.getUint32(20) };
  }
  if (bytes.length >= 10 && ascii(0, 4) === "GIF8") {
    return { ow: view.getUint16(6, true), oh: view.getUint16(8, true) };
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    // 逐段跳过 JPEG 标记，SOF 段里存着高和宽（C4 / C8 / CC 不是 SOF）
    for (let offset = 2; offset + 9 <= bytes.length && bytes[offset] === 0xff;) {
      const marker = bytes[offset + 1];
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { ow: view.getUint16(offset + 7), oh: view.getUint16(offset + 5) };
      }
      offset += 2 + view.getUint16(offset + 2);
    }
  }
  throw new Error("只支持 PNG、JPEG、GIF 图片，或文件已损坏");
}
