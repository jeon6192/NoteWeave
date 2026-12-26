// 명시 MD paste/Reader가 공유하는 작은 정적 PNG 어댑터야. 파일·clipboard·네트워크·이미지 decoder I/O가 없어.
export const MAX_CLIPBOARD_PNG_BYTES = 256 * 1024;
const MAX_DIMENSION = 4096;
const MAX_PIXELS = 4 * 1024 * 1024;
const MAX_CHUNKS = 1024;
const PREFIX = 'data:image/png;base64,';
const MAX_BASE64_CHARS = Math.ceil(MAX_CLIPBOARD_PNG_BYTES / 3) * 4;
const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10] as const;
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let value = i;
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  CRC_TABLE[i] = value >>> 0;
}
const fail = (reason: string): never => { throw new Error(`PNG 붙여넣기 미지원: ${reason}`); };
function crc32(bytes: Uint8Array, from: number, to: number): number {
  let crc = 0xffffffff;
  for (let i = from; i < to; i++) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ bytes[i]) & 255];
  return (crc ^ 0xffffffff) >>> 0;
}
function validatePng(bytes: Uint8Array): { width: number; height: number } {
  if (bytes.length > MAX_CLIPBOARD_PNG_BYTES) fail('원시 PNG는 256KiB 이하여야 해요.');
  if (bytes.length < 57 || SIGNATURE.some((b, i) => bytes[i] !== b)) fail('실제 PNG signature/최소 길이가 맞지 않아요.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8, chunks = 0, width = 0, height = 0, depth = 0, color = -1;
  let paletteEntries = 0, transparency = false, idat = false, idatBytes = 0, ended = false;
  let zlibFirst = -1, zlibSecond = -1;
  const metadata = new Set<string>();
  while (offset < bytes.length) {
    if (++chunks > MAX_CHUNKS) fail('chunk는 최대 1024개예요.');
    if (bytes.length - offset < 12) fail('chunk 길이/CRC가 잘렸어요.');
    const length = view.getUint32(offset);
    if (length > bytes.length - offset - 12) fail('chunk 길이가 실제 PNG 범위를 넘어요.');
    const start = offset + 8, end = start + length;
    let type = '';
    for (let i = offset + 4; i < offset + 8; i++) {
      const code = bytes[i];
      if (!((code >= 65 && code <= 90) || (code >= 97 && code <= 122))) fail('chunk 이름은 ASCII 영문이어야 해요.');
      type += String.fromCharCode(code);
    }
    if (bytes[offset + 6] < 65 || bytes[offset + 6] > 90) fail('chunk 이름 reserved bit가 잘못됐어요.');
    if (view.getUint32(end) !== crc32(bytes, offset + 4, end)) fail(`chunk ${type} CRC가 맞지 않아요.`);
    if (chunks === 1 && type !== 'IHDR') fail('IHDR가 첫 chunk여야 해요.');
    switch (type) {
      case 'IHDR': {
        if (chunks !== 1 || length !== 13) fail('IHDR는 처음에 한 번, 13bytes여야 해요.');
        width = view.getUint32(start); height = view.getUint32(start + 4);
        if (width < 1 || height < 1 || width > MAX_DIMENSION || height > MAX_DIMENSION || width * height > MAX_PIXELS) fail('크기는 양축 1–4096, 총 4Mi pixels 이하여야 해요.');
        depth = bytes[start + 8]; color = bytes[start + 9];
        const depths: Readonly<Record<number, readonly number[]>> = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
        if (!depths[color]?.includes(depth)) fail('IHDR 색형식/색심도가 잘못됐어요.');
        if (bytes[start + 10] !== 0 || bytes[start + 11] !== 0 || bytes[start + 12] > 1) fail('IHDR 압축/필터/인터레이스 방식이 잘못됐어요.');
        break;
      }
      case 'sRGB': case 'gAMA': case 'cHRM': case 'pHYs': {
        if (metadata.has(type) || idat || (type !== 'pHYs' && paletteEntries > 0)) fail(`chunk ${type} 개수/PLTE·IDAT 전 순서가 잘못됐어요.`);
        if (type === 'sRGB' && (length !== 1 || bytes[start] > 3)) fail('sRGB는 intent0–3의 1byte여야 해요.');
        if (type === 'gAMA' && (length !== 4 || view.getUint32(start) === 0)) fail('gAMA는 0이 아닌 4bytes여야 해요.');
        if (type === 'cHRM' && length !== 32) fail('cHRM은 32bytes여야 해요.');
        if (type === 'pHYs' && (length !== 9 || bytes[start + 8] > 1)) fail('pHYs는 unit0/1의 9bytes여야 해요.');
        metadata.add(type);
        break;
      }
      case 'PLTE':
        if (paletteEntries || idat || transparency || color === 0 || color === 4 || length < 3 || length > 768 || length % 3 !== 0) fail('PLTE 개수/순서/길이/색형식이 잘못됐어요.');
        paletteEntries = length / 3;
        if (color === 3 && paletteEntries > 2 ** depth) fail('PLTE가 indexed 색심도 한도를 넘어요.');
        break;
      case 'tRNS': {
        if (transparency || idat || color === 4 || color === 6) fail('tRNS 개수/순서/색형식이 잘못됐어요.');
        const max = 2 ** depth - 1;
        if (color === 3) {
          if (!paletteEntries || length < 1 || length > paletteEntries) fail('indexed tRNS는 PLTE 뒤에 해당 길이로 있어야 해요.');
        } else if (color === 0) {
          if (length !== 2 || view.getUint16(start) > max) fail('greyscale tRNS 값/길이가 잘못됐어요.');
        } else if (color === 2) {
          if (length !== 6 || [0, 2, 4].some(i => view.getUint16(start + i) > max)) fail('RGB tRNS 값/길이가 잘못됐어요.');
        } else fail('이 tRNS 색형식은 미지원이에요.');
        transparency = true;
        break;
      }
      case 'IDAT':
        if (color === 3 && !paletteEntries) fail('indexed PNG는 IDAT 전에 PLTE가 필요해요.');
        idat = true; idatBytes += length;
        // 0byte/1byte IDAT도 허용하되 논리 zlib header는 이어서 확인해. 압축 해제는 하지 않아.
        for (let i = start; i < end && zlibSecond < 0; i++) {
          if (zlibFirst < 0) zlibFirst = bytes[i]; else zlibSecond = bytes[i];
        }
        break;
      case 'IEND':
        if (length !== 0 || !idat || idatBytes < 8 || end + 4 !== bytes.length) fail('IEND 길이/마지막 위치 또는 IDAT가 잘못됐어요.');
        if ((zlibFirst & 15) !== 8 || (zlibFirst >>> 4) > 7 || (zlibSecond & 32) !== 0 || ((zlibFirst << 8) | zlibSecond) % 31 !== 0) fail('IDAT zlib header가 잘못됐어요.');
        ended = true;
        break;
      case 'acTL': case 'fcTL': case 'fdAT':
        fail(`APNG 애니메이션(${type})은 미지원이에요.`);
      default:
        // metadata를 제거하거나 재인코딩하지 않아. 허용하지 않은 chunk가 있으면 전체 입력을 거부해.
        fail(`chunk ${type} metadata/확장은 미지원이에요. 허용 범위는 IHDR/PLTE/tRNS/IDAT/IEND와 sRGB/gAMA/cHRM/pHYs예요.`);
    }
    offset = end + 4;
  }
  if (!ended) fail('마지막 IEND가 없어요.');
  return { width, height };
}
function encodeBase64(bytes: Uint8Array): string {
  // 거대한 인수 spread/바이트 문자열을 만들지 않고 작은 ASCII 블록만 문자열로 바꿔.
  const encoded = new Uint8Array(Math.ceil(bytes.length / 3) * 4);
  let output = 0;
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i], b = bytes[i + 1] ?? 0, c = bytes[i + 2] ?? 0;
    encoded[output++] = ALPHABET.charCodeAt(a >>> 2);
    encoded[output++] = ALPHABET.charCodeAt(((a & 3) << 4) | (b >>> 4));
    encoded[output++] = i + 1 < bytes.length ? ALPHABET.charCodeAt(((b & 15) << 2) | (c >>> 6)) : 61;
    encoded[output++] = i + 2 < bytes.length ? ALPHABET.charCodeAt(c & 63) : 61;
  }
  const parts: string[] = [];
  for (let i = 0; i < encoded.length; i += 8192) parts.push(String.fromCharCode(...encoded.subarray(i, i + 8192)));
  return parts.join('');
}
export function encodeClipboardPng(bytes: Uint8Array): { markdown: string; dataUri: string; width: number; height: number } {
  if (!(bytes instanceof Uint8Array)) fail('Uint8Array PNG bytes가 필요해요.');
  // File.size 사전 검사는 명시 paste handler가 담당해. 여기서는 실제 읽은 크기를 다시 검사해.
  if (bytes.byteLength > MAX_CLIPBOARD_PNG_BYTES) fail('원시 PNG는 256KiB 이하여야 해요.');
  const snapshot = new Uint8Array(bytes);
  const { width, height } = validatePng(snapshot);
  const dataUri = PREFIX + encodeBase64(snapshot);
  return { markdown: `![붙여넣은 이미지](${dataUri})`, dataUri, width, height };
}
function digit(code: number): number {
  if (code >= 65 && code <= 90) return code - 65;
  if (code >= 97 && code <= 122) return code - 97 + 26;
  if (code >= 48 && code <= 57) return code - 48 + 52;
  return code === 43 ? 62 : code === 47 ? 63 : -1;
}
export function safeReaderPngDataUri(value: string): boolean {
  // 길이 검사 전에 trim/split/slice/atob/정규식으로 큰 본문을 복제하거나 순회하지 않아.
  if (typeof value !== 'string' || value.length > PREFIX.length + MAX_BASE64_CHARS || !value.startsWith(PREFIX)) return false;
  const chars = value.length - PREFIX.length;
  if (!chars || chars % 4) return false;
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  const size = chars / 4 * 3 - padding;
  if (size < 57 || size > MAX_CLIPBOARD_PNG_BYTES) return false;
  const bytes = new Uint8Array(size);
  let output = 0;
  for (let i = PREFIX.length; i < value.length; i += 4) {
    const a = digit(value.charCodeAt(i)), b = digit(value.charCodeAt(i + 1));
    if (a < 0 || b < 0) return false;
    bytes[output++] = (a << 2) | (b >>> 4);
    const cCode = value.charCodeAt(i + 2), dCode = value.charCodeAt(i + 3), last = i + 4 === value.length;
    if (cCode === 61) {
      if (!last || dCode !== 61 || (b & 15) !== 0) return false;
      continue;
    }
    const c = digit(cCode);
    if (c < 0) return false;
    bytes[output++] = ((b & 15) << 4) | (c >>> 2);
    if (dCode === 61) {
      if (!last || (c & 3) !== 0) return false;
      continue;
    }
    const d = digit(dCode);
    if (d < 0) return false;
    bytes[output++] = ((c & 3) << 6) | d;
  }
  if (output !== size) return false;
  try { validatePng(bytes); return true; } catch { return false; }
}
