// 最小 ZIP 讀寫（Sprint 11 備份打包）：只用 Node 內建 zlib，零 npm 依賴。
// 寫入：deflate 壓縮、UTF-8 檔名旗標；讀取：store/deflate，逐項驗 CRC32 與大小，
// 拒絕路徑穿越、絕對路徑、重複條目、加密與不支援的壓縮方式（還原安全邊界）。
//
// Batch2 C組 M-5/N8（串流化）：
// - writeZipFile / processZipFile 以檔案為單位逐檔串流（1 MiB 分段），
//   備份建立/驗證/還原不再把全部附件與整個 zip 載入記憶體。
// - 條目 ≤ ZIP_DEFLATE_MAX_BYTES 才整檔 deflate/inflate（同步 zlib 無增量
//   API，以此上限明示單檔記憶體邊界；附件單檔上限 10 MiB 遠低於此）；
//   更大的條目寫入端改 store＋data descriptor 串流，讀取端 store 串流，
//   僅舊版備份的大型 deflate 條目（DB > 32 MiB）退回整檔 inflate，
//   仍受 MAX_ZIP_ENTRY_BYTES 上限約束。

import { deflateRawSync, inflateRawSync } from 'node:zlib';
import {
  closeSync, fsyncSync, fstatSync, openSync, readSync, statSync, writeSync,
} from 'node:fs';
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

/** 增量 CRC32（串流逐段更新）：update(chunk) 後以 digest() 取值。 */
export function createCrc32() {
  let crc = 0xffffffff;
  return {
    update(buffer) {
      for (let i = 0; i < buffer.length; i++) {
        crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
      }
    },
    digest() { return (crc ^ 0xffffffff) >>> 0; },
  };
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

/** 單條目解壓上限（防 zip bomb；還原 DB 條目亦受此約束）。 */
export const MAX_ZIP_ENTRY_BYTES = 512 * 1024 * 1024;
/** 全部條目解壓總量上限；還原檔大小上限與此一致（見 backup.mjs）。 */
export const MAX_ZIP_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
/**
 * 整檔 deflate/inflate 的單檔上限（同步 zlib 無增量 API 的記憶體邊界）。
 * 超過者寫入改 store 串流；附件單檔上限 10 MiB，不受影響。
 */
export const ZIP_DEFLATE_MAX_BYTES = 32 * 1024 * 1024;
/** 串流分段大小。 */
export const ZIP_STREAM_CHUNK_BYTES = 1024 * 1024;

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
  maxTotalBytes = MAX_ZIP_TOTAL_BYTES,
  maxEntryBytes = MAX_ZIP_ENTRY_BYTES,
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
  // L5：EOCD 宣告須與實際中央目錄完全一致，多出的條目不可默默忽略。
  if (buffer.readUInt16LE(eocd + 8) !== count) fail('中央目錄條目數宣告不一致');
  if (buffer.readUInt16LE(eocd + 4) !== 0 || buffer.readUInt16LE(eocd + 6) !== 0) {
    fail('不支援多磁碟 ZIP');
  }
  if (count > maxEntries) fail(`條目數 ${count} 超過上限 ${maxEntries}`);
  if (centralOffset + centralSize !== eocd) fail('中央目錄範圍與宣告不一致');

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
    // L5：local header 須與 central 一致（名稱/旗標/方法；無 data
    // descriptor 時 CRC 與大小亦須一致），不一致即拒絕，不以 central 為準放行。
    const localName = buffer.toString('utf8', localOffset + 30, localOffset + 30 + localNameLen);
    if (localName !== name) fail(`條目標頭名稱與中央目錄不一致：${name}`);
    if (buffer.readUInt16LE(localOffset + 6) !== flags
      || buffer.readUInt16LE(localOffset + 8) !== method) {
      fail(`條目標頭與中央目錄不一致：${name}`);
    }
    if (!(flags & 0x0008)
      && (buffer.readUInt32LE(localOffset + 14) !== crc
        || buffer.readUInt32LE(localOffset + 18) !== compressedSize
        || buffer.readUInt32LE(localOffset + 22) !== size)) {
      fail(`條目標頭大小/CRC 與中央目錄不一致：${name}`);
    }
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
  if (pos !== centralOffset + centralSize) fail('中央目錄條目數與宣告不一致');
  return out;
}

// ───────────────────── 串流寫入 / 讀取（M-5/N8）─────────────────────

function writeAllSync(fd, buffer) {
  let written = 0;
  while (written < buffer.length) {
    written += writeSync(fd, buffer, written, buffer.length - written);
  }
}

function readExactSync(fd, buffer, position) {
  let read = 0;
  while (read < buffer.length) {
    const n = readSync(fd, buffer, read, buffer.length - read, position + read);
    if (n === 0) break;
    read += n;
  }
  return read;
}

/**
 * 串流建立 ZIP 檔案（逐檔寫入，不把全部條目載入記憶體）。
 * entries: [{ name, data: Buffer } | { name, filePath: string }]。
 * filePath 條目 ≤ ZIP_DEFLATE_MAX_BYTES 時整檔讀入 deflate/store（有界）；
 * 更大者以 store＋data descriptor 分段串流。寫完 fsync 後才關閉，
 * 呼叫端 rename 就位即為完整檔案。回傳 { bytes, entries: [{name,size,method}] }。
 */
export function writeZipFile(filePath, entries, { now = new Date() } = {}) {
  if (entries.length > MAX_ZIP_ENTRIES) {
    throw new AppError(
      `備份包條目數 ${entries.length} 超過上限 ${MAX_ZIP_ENTRIES}，無法建立可還原的備份。`,
      'BAD_REQUEST',
    );
  }
  const { dosDate, dosTime } = dosDateTime(now);
  const centrals = [];
  const metas = [];
  const seen = new Set();
  let offset = 0;
  const fd = openSync(filePath, 'w');
  try {
    const write = (buffer) => { writeAllSync(fd, buffer); offset += buffer.length; };
    for (const entry of entries) {
      const { name } = entry;
      assertSafeZipEntryName(name);
      if (seen.has(name)) throw new AppError(`備份包條目重複：${name}`, 'BAD_REQUEST');
      seen.add(name);
      const nameBuf = Buffer.from(name, 'utf8');
      const localOffset = offset;
      if (localOffset >= 0xffffffff) throw new AppError('備份包過大（不支援 ZIP64）。', 'BAD_REQUEST');

      let size;
      let crc;
      let method;
      let compressedSize;
      let useDescriptor = false;
      const fileSize = entry.filePath ? statSync(entry.filePath).size : null;
      if (entry.filePath && fileSize > ZIP_DEFLATE_MAX_BYTES) {
        // 大檔 store 串流：local header 先寫 0＋data descriptor 旗標，
        // 逐段寫入並增量算 CRC，結尾補 descriptor；central 寫實際值。
        size = fileSize;
        if (size >= 0xffffffff) throw new AppError('單一備份檔案過大（不支援 ZIP64）。', 'BAD_REQUEST');
        method = 0;
        useDescriptor = true;
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(0x0808, 6); // UTF-8 + data descriptor
        local.writeUInt16LE(method, 8);
        local.writeUInt16LE(dosTime, 10);
        local.writeUInt16LE(dosDate, 12);
        local.writeUInt16LE(nameBuf.length, 26);
        write(local);
        write(nameBuf);
        const crcState = createCrc32();
        const src = openSync(entry.filePath, 'r');
        try {
          const chunk = Buffer.alloc(ZIP_STREAM_CHUNK_BYTES);
          let pos = 0;
          for (;;) {
            const n = readSync(src, chunk, 0, chunk.length, pos);
            if (n === 0) break;
            const part = chunk.subarray(0, n);
            crcState.update(part);
            write(part);
            pos += n;
          }
          if (pos !== size) {
            throw new AppError(`備份來源檔案「${name}」在打包中被變更（大小不一致），已中止備份。`, 'CONFLICT');
          }
        } finally { closeSync(src); }
        crc = crcState.digest();
        compressedSize = size;
        const descriptor = Buffer.alloc(16);
        descriptor.writeUInt32LE(0x08074b50, 0);
        descriptor.writeUInt32LE(crc, 4);
        descriptor.writeUInt32LE(compressedSize, 8);
        descriptor.writeUInt32LE(size, 12);
        write(descriptor);
      } else {
        let data;
        if (entry.filePath) {
          const src = openSync(entry.filePath, 'r');
          try {
            data = Buffer.alloc(fileSize);
            if (readExactSync(src, data, 0) !== fileSize) {
              throw new AppError(`備份來源檔案「${name}」在打包中被變更（大小不一致），已中止備份。`, 'CONFLICT');
            }
          } finally { closeSync(src); }
        } else if (Buffer.isBuffer(entry.data)) {
          data = entry.data;
        } else {
          throw new AppError('ZIP 條目須提供 data（Buffer）或 filePath。', 'BAD_REQUEST');
        }
        size = data.length;
        if (size >= 0xffffffff) throw new AppError('單一備份檔案過大（不支援 ZIP64）。', 'BAD_REQUEST');
        const compressed = deflateRawSync(data, { level: 6 });
        const useStore = compressed.length >= data.length;
        const payload = useStore ? data : compressed;
        method = useStore ? 0 : 8;
        crc = crc32(data);
        compressedSize = payload.length;
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(0x0800, 6);
        local.writeUInt16LE(method, 8);
        local.writeUInt16LE(dosTime, 10);
        local.writeUInt16LE(dosDate, 12);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(compressedSize, 18);
        local.writeUInt32LE(size, 22);
        local.writeUInt16LE(nameBuf.length, 26);
        write(local);
        write(nameBuf);
        write(payload);
      }

      const central = Buffer.alloc(46);
      central.writeUInt32LE(0x02014b50, 0);
      central.writeUInt16LE(20, 4);
      central.writeUInt16LE(20, 6);
      central.writeUInt16LE(useDescriptor ? 0x0808 : 0x0800, 8);
      central.writeUInt16LE(method, 10);
      central.writeUInt16LE(dosTime, 12);
      central.writeUInt16LE(dosDate, 14);
      central.writeUInt32LE(crc, 16);
      central.writeUInt32LE(compressedSize, 20);
      central.writeUInt32LE(size, 24);
      central.writeUInt16LE(nameBuf.length, 28);
      central.writeUInt32LE(0, 38);
      central.writeUInt32LE(localOffset, 42);
      centrals.push(central, nameBuf);
      metas.push({ name, size, method });
      if (offset >= 0xffffffff) throw new AppError('備份包過大（不支援 ZIP64）。', 'BAD_REQUEST');
    }
    const centralOffset = offset;
    let centralSize = 0;
    for (const part of centrals) { write(part); centralSize += part.length; }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(centralSize, 12);
    end.writeUInt32LE(centralOffset, 16);
    write(end);
    fsyncSync(fd);
    return { bytes: offset, entries: metas };
  } finally {
    closeSync(fd);
  }
}

/** 是否為 ZIP 檔（只讀檔頭 4 bytes，不全量載入）。 */
export function isZipFile(filePath) {
  let fd;
  try {
    fd = openSync(filePath, 'r');
    const head = Buffer.alloc(4);
    if (readExactSync(fd, head, 0) < 4) return false;
    return head[0] === 0x50 && head[1] === 0x4b
      && ((head[2] === 0x03 && head[3] === 0x04) || (head[2] === 0x05 && head[3] === 0x06));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * 串流讀取 ZIP 檔案：逐條目呼叫 handler(meta, readChunks)。
 * meta = { name, size, compressedSize, method }；readChunks(sink) 分段
 * （≤1 MiB）把解壓內容餵給 sink(chunk)，並逐段驗 CRC32 與宣告大小；
 * handler 未呼叫 readChunks 時自動排空並驗證。任一驗證失敗丟 BAD_REQUEST。
 * store 條目真串流；deflate 條目整檔 inflate（同步 zlib 邊界，
 * 見 ZIP_DEFLATE_MAX_BYTES；舊版大 DB 條目仍受 maxEntryBytes 約束）。
 * 回傳 Map<name, handler 回傳值>。
 */
export function processZipFile(filePath, handler, {
  maxEntries = MAX_ZIP_ENTRIES,
  maxTotalBytes = MAX_ZIP_TOTAL_BYTES,
  maxEntryBytes = MAX_ZIP_ENTRY_BYTES,
} = {}) {
  const fail = (msg) => { throw new AppError(`備份包格式錯誤：${msg}`, 'BAD_REQUEST'); };
  const fileSize = statSync(filePath).size;
  const fd = openSync(filePath, 'r');
  try {
    // 找 End of Central Directory（只讀尾端，comment 最長 65535）。
    const tailLen = Math.min(fileSize, 22 + 65535);
    if (tailLen < 22) fail('不是 ZIP 檔案');
    const tail = Buffer.alloc(tailLen);
    readExactSync(fd, tail, fileSize - tailLen);
    let eocd = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50
        && i + 22 + tail.readUInt16LE(i + 20) === tailLen) { eocd = i; break; }
    }
    if (eocd < 0) fail('找不到中央目錄');
    const eocdAbs = fileSize - tailLen + eocd;
    const count = tail.readUInt16LE(eocd + 10);
    const centralSize = tail.readUInt32LE(eocd + 12);
    const centralOffset = tail.readUInt32LE(eocd + 16);
    if (tail.readUInt16LE(eocd + 8) !== count) fail('中央目錄條目數宣告不一致');
    if (tail.readUInt16LE(eocd + 4) !== 0 || tail.readUInt16LE(eocd + 6) !== 0) {
      fail('不支援多磁碟 ZIP');
    }
    if (count > maxEntries) fail(`條目數 ${count} 超過上限 ${maxEntries}`);
    if (centralOffset + centralSize !== eocdAbs) fail('中央目錄範圍與宣告不一致');

    // 中央目錄整段讀入（條目數有上限，≤10000 條約 1 MiB 有界）。
    const central = Buffer.alloc(centralSize);
    if (readExactSync(fd, central, centralOffset) !== centralSize) fail('中央目錄損壞');
    const metas = [];
    const seen = new Set();
    let total = 0;
    let pos = 0;
    for (let i = 0; i < count; i++) {
      if (pos + 46 > centralSize || central.readUInt32LE(pos) !== 0x02014b50) {
        fail('中央目錄損壞');
      }
      const flags = central.readUInt16LE(pos + 8);
      const method = central.readUInt16LE(pos + 10);
      const crc = central.readUInt32LE(pos + 16);
      const compressedSize = central.readUInt32LE(pos + 20);
      const size = central.readUInt32LE(pos + 24);
      const nameLen = central.readUInt16LE(pos + 28);
      const extraLen = central.readUInt16LE(pos + 30);
      const commentLen = central.readUInt16LE(pos + 32);
      const localOffset = central.readUInt32LE(pos + 42);
      if (pos + 46 + nameLen + extraLen + commentLen > centralSize) fail('中央目錄損壞');
      const name = central.toString('utf8', pos + 46, pos + 46 + nameLen);
      pos += 46 + nameLen + extraLen + commentLen;

      assertSafeZipEntryName(name);
      if (seen.has(name)) fail(`條目重複：${name}`);
      seen.add(name);
      if (flags & 0x0001) fail(`條目已加密：${name}`);
      if (method !== 0 && method !== 8) fail(`條目壓縮方式不支援：${name}`);
      if (size > maxEntryBytes) fail(`條目過大：${name}（${size} bytes，上限 ${maxEntryBytes} bytes）`);
      total += size;
      if (total > maxTotalBytes) fail(`解壓總量超過上限 ${maxTotalBytes} bytes`);

      // local header 核對（名稱須與 central 一致，L5）。
      const localHead = Buffer.alloc(30);
      if (localOffset + 30 > fileSize
        || readExactSync(fd, localHead, localOffset) !== 30
        || localHead.readUInt32LE(0) !== 0x04034b50) fail(`條目標頭損壞：${name}`);
      const localNameLen = localHead.readUInt16LE(26);
      const localExtraLen = localHead.readUInt16LE(28);
      const localName = Buffer.alloc(localNameLen);
      readExactSync(fd, localName, localOffset + 30);
      if (localName.toString('utf8') !== name) fail(`條目標頭名稱與中央目錄不一致：${name}`);
      if (localHead.readUInt16LE(6) !== flags || localHead.readUInt16LE(8) !== method) {
        fail(`條目標頭與中央目錄不一致：${name}`);
      }
      if (!(flags & 0x0008)
        && (localHead.readUInt32LE(14) !== crc
          || localHead.readUInt32LE(18) !== compressedSize
          || localHead.readUInt32LE(22) !== size)) {
        fail(`條目標頭大小/CRC 與中央目錄不一致：${name}`);
      }
      const dataStart = localOffset + 30 + localNameLen + localExtraLen;
      const dataEnd = dataStart + compressedSize;
      if (dataEnd > fileSize) fail(`條目內容超出檔案範圍：${name}`);
      metas.push({ name, size, compressedSize, method, crc, dataStart });
    }
    if (pos !== centralSize) fail('中央目錄條目數與宣告不一致');

    const results = new Map();
    for (const meta of metas) {
      let consumed = false;
      const readChunks = (sink) => {
        if (consumed) fail(`條目重複讀取：${meta.name}`);
        consumed = true;
        const crcState = createCrc32();
        let produced = 0;
        const emit = (chunk) => {
          crcState.update(chunk);
          produced += chunk.length;
          if (produced > meta.size) fail(`條目大小不一致：${meta.name}`);
          sink(chunk);
        };
        if (meta.method === 0) {
          const chunk = Buffer.alloc(ZIP_STREAM_CHUNK_BYTES);
          let p = meta.dataStart;
          const endPos = meta.dataStart + meta.compressedSize;
          while (p < endPos) {
            const n = readSync(fd, chunk, 0, Math.min(chunk.length, endPos - p), p);
            if (n === 0) fail(`條目內容超出檔案範圍：${meta.name}`);
            emit(chunk.subarray(0, n));
            p += n;
          }
        } else {
          // deflate：壓縮量不應遠大於解壓量（防以小條目宣告塞入巨量壓縮資料）。
          if (meta.compressedSize > meta.size + 1024 * 1024) {
            fail(`條目壓縮大小異常：${meta.name}`);
          }
          const payload = Buffer.alloc(meta.compressedSize);
          if (readExactSync(fd, payload, meta.dataStart) !== meta.compressedSize) {
            fail(`條目內容超出檔案範圍：${meta.name}`);
          }
          let data;
          try {
            data = inflateRawSync(payload, { maxOutputLength: meta.size + 1 });
          } catch {
            fail(`條目解壓失敗：${meta.name}`);
          }
          for (let p = 0; p < data.length; p += ZIP_STREAM_CHUNK_BYTES) {
            emit(data.subarray(p, Math.min(data.length, p + ZIP_STREAM_CHUNK_BYTES)));
          }
        }
        if (produced !== meta.size) fail(`條目大小不一致：${meta.name}`);
        if (crcState.digest() !== meta.crc) fail(`條目 CRC 檢核失敗：${meta.name}`);
      };
      const result = handler(
        { name: meta.name, size: meta.size, compressedSize: meta.compressedSize, method: meta.method },
        readChunks,
      );
      if (!consumed) readChunks(() => {});
      results.set(meta.name, result);
    }
    return results;
  } finally {
    closeSync(fd);
  }
}
