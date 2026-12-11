type Dimensions = { ow: number; oh: number };
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

// 从图片文件中读宽高：幕布节点的图片要带原图宽高（ow / oh）才能排版。
// shortcut: 检查容器结构，不解码像素或解析 EXIF；需要完整验证或旋转尺寸时使用图片解码器。
export function imageSize(bytes: Uint8Array): { ow: number; oh: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ascii = (start: number, end: number) => String.fromCharCode(...bytes.subarray(start, end));
  let size: Dimensions | undefined;
  if (bytes.length >= 33 && PNG_SIGNATURE.every((byte, index) => byte === bytes[index])
    && view.getUint32(8) === 13 && ascii(12, 16) === "IHDR") {
    let hasData = false;
    for (let offset = 33; offset + 12 <= bytes.length;) {
      const length = view.getUint32(offset);
      const end = offset + 12 + length;
      if (end > bytes.length) break;
      const type = ascii(offset + 4, offset + 8);
      if (type === "IDAT" && length > 0) hasData = true;
      if (type === "IEND") {
        if (length === 0 && hasData) size = { ow: view.getUint32(16), oh: view.getUint32(20) };
        break;
      }
      offset = end;
    }
  } else if (bytes.length >= 13 && /^(GIF87a|GIF89a)$/.test(ascii(0, 6))) {
    if (hasGifImage(bytes, view)) size = { ow: view.getUint16(6, true), oh: view.getUint16(8, true) };
  } else if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    size = jpegSize(bytes, view);
  }
  if (size && size.ow > 0 && size.oh > 0) return size;
  throw new Error("只支持 PNG、JPEG、GIF 图片，或文件已损坏");
}

const gifPaletteLength = (flags: number) => flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0;

function hasGifImage(bytes: Uint8Array, view: DataView): boolean {
  let offset = 13 + gifPaletteLength(bytes[10]);
  let hasFrame = false;
  while (offset < bytes.length) {
    const block = bytes[offset++];
    if (block === 0x3b) return hasFrame;
    if (block === 0x2c && offset + 9 <= bytes.length) {
      if (!view.getUint16(offset + 4, true) || !view.getUint16(offset + 6, true)) return false;
      offset += 9 + gifPaletteLength(bytes[offset + 8]);
      const codeSize = bytes[offset++];
      if (!(codeSize >= 2 && codeSize <= 8) || !bytes[offset]) return false;
      hasFrame = true;
    } else if (block === 0x21) {
      offset++; // 扩展标签之后与图像数据一样使用有长度的子块。
    } else {
      return false;
    }
    while (offset < bytes.length && bytes[offset] !== 0) offset += 1 + bytes[offset];
    offset++;
  }
  return false;
}

function jpegSize(bytes: Uint8Array, view: DataView): Dimensions | undefined {
  let frame: Dimensions | undefined;
  let hasScan = false;
  for (let offset = 2; offset < bytes.length && bytes[offset] === 0xff;) {
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === 0xd9) return hasScan ? frame : undefined;
    if (marker === 0x01) continue;
    if (!marker || (marker >= 0xd0 && marker <= 0xd8) || offset + 2 > bytes.length) break;
    const length = view.getUint16(offset);
    const end = offset + length;
    if (length < 2 || end > bytes.length) break;
    // SOF 段存着高和宽，C4 / C8 / CC 是其他标记。
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (length < 11 || length !== 8 + 3 * bytes[offset + 7]) break;
      frame = { ow: view.getUint16(offset + 5), oh: view.getUint16(offset + 3) };
    }
    if (marker !== 0xda) {
      offset = end;
      continue;
    }
    if (!frame || length < 8 || length !== 6 + 2 * bytes[offset + 2]) break;
    offset = end;
    // 扫描数据中的转义字节和重启标记不结束扫描，后续有长度的段仍由外层循环读取。
    for (;;) {
      offset = bytes.indexOf(0xff, offset);
      if (offset < 0) return;
      let code = offset + 1;
      while (bytes[code] === 0xff) code++;
      const next = bytes[code];
      if (next !== 0 && next !== 0x01 && !(next >= 0xd0 && next <= 0xd7)) break;
      offset = code + 1;
    }
    if (offset === end) break;
    hasScan = true;
  }
}
