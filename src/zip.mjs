// 最小 ZIP 讀寫（Sprint 11 備份打包）：只用 Node 內建 zlib，零 npm 依賴。
// 寫入：deflate 壓縮、UTF-8 檔名旗標；讀取：store/deflate，逐項驗 CRC32 與大小，
// 拒絕路徑穿越、絕對路徑、重複條目、加密與不支援的壓縮方式（還原安全邊界）。

import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { AppError } from './errors.mjs';

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

export function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date) {
  const year = Math.min(2107, Math.max(1980, date.getFullYear()));
  const dosDate = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5)
    | Math.floor(date.getSeconds() / 2);
  return { dosDate, dosTime };
}

/** 條目名稱安全檢查：相對路徑、無穿越、無反斜線/磁碟代號/空段。 */
export function assertSafeZipEntryName(name) {
  if (typeof name !== 'string' || !name || name.length > 512
    || name.startsWith('/') || name.includes('\\') || name.includes('\0')
    || /^[a-zA-Z]:/.test(name)
    || name.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')) {
    throw new AppError(`備份包內含不安全的檔案路徑：${name}`, 'BAD_REQUEST');
  }
  return name;
}

/**
 * 條目數上限：寫入端與讀取端（還原）必須一致，否則會產生「備份成功、
 * 還原才發現不可用」的檔案（part3 M1）。備份包條目 = 附件數 + 2
 * （manifest + DB），故附件上限為 MAX_ZIP_ENTRIES - 2。
 */
export const MAX_ZIP_ENTRIES = 10000;

/**
 * 建立 ZIP Buffer。entries: [{ name, data: Buffer }]。
 * 單檔與總量須小於 4 GiB（不支援 ZIP64；本系統備份規模遠低於此）。
 * 條目數超過 MAX_ZIP_ENTRIES 直接丟錯（與 readZip 還原上限對齊）。
 */
export function createZip(entries, { now = new Date() } = {}) {
  if (entries.length > MAX_ZIP_ENTRIES) {
    throw new AppError(
      `備份包條目數 ${entries.length} 超過上限 ${MAX_ZIP_ENTRIES}，無法建立可還原的備份。`,
      'BAD_REQUEST',
    );
  }
  const { dosDate, dosTime } = dosDateTime(now);
  const locals = [];
  const centrals = [];
  let offset = 0;
  const seen = new Set();
  for (const { name, data } of entries) {
    assertSafeZipEntryName(name);
    if (seen.has(name)) throw new AppError(`備份包條目重複：${name}`, 'BAD_REQUEST');
    seen.add(name);
    if (!Buffer.isBuffer(data)) throw new AppError('ZIP 條目內容須為 Buffer。', 'BAD_REQUEST');
    if (data.length >= 0xffffffff) throw new AppError('單一備份檔案過大（不支援 ZIP64）。', 'BAD_REQUEST');
    const nameBuf = Buffer.from(name, 'utf8');
    const compressed = deflateRawSync(data, { level: 6 });
    // 壓縮後反而變大（已壓縮的 JPG/PDF）時改用 store，省 CPU 與體積。
    const useStore = compressed.length >= data.length;
    const payload = useStore ? data : compressed;
    const method = useStore ? 0 : 8;
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    // extra/comment/disk/internal attrs 皆 0（offset 30..41）
    central.writeUInt32LE(0, 38); // external attrs
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + payload.length;
    if (offset >= 0xffffffff) throw new AppError('備份包過大（不支援 ZIP64）。', 'BAD_REQUEST');
  }
  const centralSize = centrals.reduce((sum, b) => sum + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

/** 是否為 ZIP 檔（PK\x03\x04 本地標頭；空 zip 為 PK\x05\x06）。 */
export function isZipBuffer(buffer) {
  return Buffer.isBuffer(buffer) && buffer.length >= 4
    && buffer[0] === 0x50 && buffer[1] === 0x4b
    && ((buffer[2] === 0x03 && buffer[3] === 0x04)
      || (buffer[2] === 0x05 && buffer[3] === 0x06));
}

/**
 * 讀取 ZIP，回傳 Map<name, Buffer>。逐項驗證：條目數/總解壓量上限（防 zip bomb）、
 * 路徑安全、無重複、方法僅 store/deflate、未加密、CRC32 與宣告大小一致。
 */
export function readZip(buffer, {
  maxEntries = MAX_ZIP_ENTRIES,
  maxTotalBytes = 2 * 1024 * 1024 * 1024,
  maxEntryBytes = 512 * 1024 * 1024,
} = {}) {
  const fail = (msg) => { throw new AppError(`備份包格式錯誤：${msg}`, 'BAD_REQUEST'); };
  if (!isZipBuffer(buffer)) fail('不是 ZIP 檔案');
  // 找 End of Central Directory（自尾端往前掃，comment 最長 65535）。
  let eocd = -1;
  const scanFrom = Math.max(0, buffer.length - 22 - 65535);
  for (let i = buffer.length - 22; i >= scanFrom; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50
      && i + 22 + buffer.readUInt16LE(i + 20) === buffer.length) { eocd = i; break; }
  }
  if (eocd < 0) fail('找不到中央目錄');
  const count = buffer.readUInt16LE(eocd + 10);
  const centralSize = buffer.readUInt32LE(eocd + 12);
  const centralOffset = buffer.readUInt32LE(eocd + 16);
  if (count > maxEntries) fail(`條目數 ${count} 超過上限 ${maxEntries}`);
  if (centralOffset + centralSize > eocd) fail('中央目錄超出檔案範圍');

  const out = new Map();
  let total = 0;
  let pos = centralOffset;
  for (let i = 0; i < count; i++) {
    if (pos + 46 > buffer.length || buffer.readUInt32LE(pos) !== 0x02014b50) {
      fail('中央目錄損壞');
    }
    const flags = buffer.readUInt16LE(pos + 8);
    const method = buffer.readUInt16LE(pos + 10);
    const crc = buffer.readUInt32LE(pos + 16);
    const compressedSize = buffer.readUInt32LE(pos + 20);
    const size = buffer.readUInt32LE(pos + 24);
    const nameLen = buffer.readUInt16LE(pos + 28);
    const extraLen = buffer.readUInt16LE(pos + 30);
    const commentLen = buffer.readUInt16LE(pos + 32);
    const localOffset = buffer.readUInt32LE(pos + 42);
    const name = buffer.toString('utf8', pos + 46, pos + 46 + nameLen);
    pos += 46 + nameLen + extraLen + commentLen;

    assertSafeZipEntryName(name);
    if (out.has(name)) fail(`條目重複：${name}`);
    if (flags & 0x0001) fail(`條目已加密：${name}`);
    if (method !== 0 && method !== 8) fail(`條目壓縮方式不支援：${name}`);
    if (size > maxEntryBytes) fail(`條目過大：${name}`);
    total += size;
    if (total > maxTotalBytes) fail('解壓總量超過上限');

    if (localOffset + 30 > buffer.length
      || buffer.readUInt32LE(localOffset) !== 0x04034b50) fail(`條目標頭損壞：${name}`);
    const localNameLen = buffer.readUInt16LE(localOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buffer.length) fail(`條目內容超出檔案範圍：${name}`);
    const payload = buffer.subarray(dataStart, dataEnd);
    let data;
    try {
      data = method === 0 ? Buffer.from(payload)
        : inflateRawSync(payload, { maxOutputLength: size + 1 });
    } catch {
      fail(`條目解壓失敗：${name}`);
    }
    if (data.length !== size) fail(`條目大小不一致：${name}`);
    if (crc32(data) !== crc) fail(`條目 CRC 檢核失敗：${name}`);
    out.set(name, data);
  }
  return out;
}
