/**
 * Mach-O 动态库注入。
 *
 * 用途：给非越狱设备跑 Frida 时，必须把 Frida Gadget 作为 dylib 打进主程序，
 * 单靠重签（写 get-task-allow）是附加不上去的。做法有两步：
 *   1. dylib 放进 `Foo.app/Frameworks/`，重签时会自动被 collectSignTargets 签上；
 *   2. 在主可执行文件里加一条 `LC_LOAD_DYLIB`，让 dyld 启动时就加载它。
 *
 * 第 2 步的实现约束（实测得出，改之前务必先看）：
 *   - **绝不能移动文件里任何现有内容的偏移**。iOS 16+ 的 dyld 会生成 prebuilt
 *     ObjC 缓存，里面记着 selector 引用的 VMOffset；一旦把 load command 后面的
 *     内容整体后移，启动时 dyld 在 PrebuiltObjC::make → SelectorHashTable::get
 *     里直接 SIGSEGV（EXC_BAD_ACCESS），表现为装上后点开就闪退，且没有任何
 *     应用层崩溃栈。所以这里采用「原地追加」：新命令必须写进 load command 区
 *     之后、第一个真实 section 之前的那段空隙里；
 *   - 那段空隙不一定够用（空隙 < 新命令长度或不是全零）就直接报错，宁可失败也
 *     不能产出会闪退的包；
 *   - 因为什么都没移动，`LC_CODE_SIGNATURE` / `LC_SYMTAB` / `__LINKEDIT` 的文件
 *     偏移与大小全部保持原值，不用改；
 *   - 只改头部两个字段：`ncmds += 1`、`sizeofcmds += 新命令长度`。
 */
const fs = require('fs');

const LC_SEGMENT = 0x1;
const LC_SEGMENT_64 = 0x19;
const LC_LOAD_DYLIB = 0xc;

const MH_MAGIC = 0xfeedface;
const MH_MAGIC_64 = 0xfeedfacf;

/**
 * 判断是否为 thin Mach-O，并给出字段编码的字节序。
 * 魔数本身按文件字节序存：arm64 小端文件前 4 字节是 cf fa ed fe，
 * 所以「按 BE 读出 0xfeedfacf」代表字段按 LE 编码。
 * @returns {?{is64: boolean, littleEndian: boolean}}
 */
function detectFormat(buffer) {
  if (!buffer || buffer.length < 28) return null;
  const bigEndianMagic = buffer.readUInt32BE(0);
  if (bigEndianMagic === MH_MAGIC_64) return { is64: true, littleEndian: false };
  if (bigEndianMagic === MH_MAGIC) return { is64: false, littleEndian: false };
  if (buffer.readUInt32LE(0) === MH_MAGIC_64) return { is64: true, littleEndian: true };
  if (buffer.readUInt32LE(0) === MH_MAGIC) return { is64: false, littleEndian: true };
  return null;
}

function isThinMachO(buffer) {
  return detectFormat(buffer) !== null;
}

function readU32(buffer, offset, littleEndian) {
  return littleEndian ? buffer.readUInt32LE(offset) : buffer.readUInt32BE(offset);
}

function writeU32(buffer, offset, value, littleEndian) {
  if (littleEndian) buffer.writeUInt32LE(value, offset);
  else buffer.writeUInt32BE(value, offset);
}

function readU64(buffer, offset, littleEndian) {
  return Number(littleEndian ? buffer.readBigUInt64LE(offset) : buffer.readBigUInt64BE(offset));
}

function readHeader(buffer) {
  const format = detectFormat(buffer);
  if (!format) throw new Error('不是 thin Mach-O 文件');
  return {
    is64: format.is64,
    littleEndian: format.littleEndian,
    headerSize: format.is64 ? 32 : 28,
    ncmds: readU32(buffer, 16, format.littleEndian),
    sizeofcmds: readU32(buffer, 20, format.littleEndian)
  };
}

/**
 * 扫一遍 load command，收集段信息和「第一个真实内容」的文件偏移。
 * - segments：各段的 fileoff / filesize，用于定位 __TEXT 与 __LINKEDIT；
 * - firstContentOffset：命令区之后第一个非零字节所在的文件偏移（会扫描
 *   section 的 file offset，以及 __TEXT 段末尾）。新命令只能写在这之前。
 */
function scanLoadCommands(buffer) {
  const header = readHeader(buffer);
  const le = header.littleEndian;
  const segments = [];

  let cursor = header.headerSize;
  const sectionOffsets = [];
  for (let index = 0; index < header.ncmds; index += 1) {
    if (cursor + 8 > buffer.length) throw new Error('Mach-O 头部被截断');
    const cmd = readU32(buffer, cursor, le);
    const cmdsize = readU32(buffer, cursor + 4, le);
    if (cmdsize < 8 || cursor + cmdsize > buffer.length) throw new Error('Mach-O load command 损坏');

    if (cmd === LC_SEGMENT_64 || cmd === LC_SEGMENT) {
      const seg64 = cmd === LC_SEGMENT_64;
      const name = buffer.toString('utf8', cursor + 8, cursor + 24).replace(/\0.*$/, '');
      const nsects = readU32(buffer, cursor + (seg64 ? 64 : 48), le);
      const filesize = seg64 ? readU64(buffer, cursor + 48, le) : readU32(buffer, cursor + 36, le);
      segments.push({
        name,
        fileoff: seg64 ? readU64(buffer, cursor + 40, le) : readU32(buffer, cursor + 32, le),
        filesize
      });

      // 64 位 section：sectname[16] segname[16] addr(+32) size(+40) offset(+48)
      // 32 位：addr(+32) size(+36) offset(+40)
      const sectionStart = cursor + (seg64 ? 72 : 56);
      const sectionSize = seg64 ? 80 : 68;
      for (let s = 0; s < nsects; s += 1) {
        const base = sectionStart + s * sectionSize;
        if (base + sectionSize > cursor + cmdsize) break;
        const type = readU32(buffer, base + (seg64 ? 64 : 56), le) & 0xff;
        const sectionByteSize = seg64 ? readU64(buffer, base + 40, le) : readU32(buffer, base + 36, le);
        // S_ZEROFILL(1) / S_GB_ZEROFILL(12) / S_THREAD_LOCAL_ZEROFILL(18) 不占文件字节
        if (type === 1 || type === 12 || type === 18) continue;
        if (sectionByteSize === 0) continue;
        const offset = seg64 ? readU32(buffer, base + 48, le) : readU32(buffer, base + 40, le);
        if (offset > 0) sectionOffsets.push(offset);
      }
    }

    cursor += cmdsize;
  }

  const text = segments.find((segment) => segment.name === '__TEXT');
  // 候选：所有 section 的文件起点，以及 __TEXT 段末尾（命令区一定在 __TEXT 里）
  let firstContentOffset = text ? text.fileoff + text.filesize : buffer.length;
  for (const offset of sectionOffsets) {
    if (offset < firstContentOffset) firstContentOffset = offset;
  }
  // 再兜底：从命令区末尾开始找第一个非零字节，防止漏掉的 section
  let firstNonZero = cursor;
  while (firstNonZero < firstContentOffset && buffer[firstNonZero] === 0) firstNonZero += 1;
  if (firstNonZero < firstContentOffset) firstContentOffset = firstNonZero;

  return { header, segments, cursor, firstContentOffset };
}

/** 拼一条 LC_LOAD_DYLIB（按 8 字节对齐补零）。 */
function buildLoadDylibCommand(dylibPath, littleEndian) {
  const nameBytes = Buffer.from(`${dylibPath}\0`, 'utf8');
  const cmdsize = Math.ceil((24 + nameBytes.length) / 8) * 8;
  const command = Buffer.alloc(cmdsize);
  writeU32(command, 0, LC_LOAD_DYLIB, littleEndian);
  writeU32(command, 4, cmdsize, littleEndian);
  writeU32(command, 8, 24, littleEndian); // name 相对本命令的偏移
  writeU32(command, 12, 2, littleEndian); // timestamp，与系统 clang 产物一致
  writeU32(command, 16, 0x10000, littleEndian); // current version 1.0.0
  writeU32(command, 20, 0x10000, littleEndian); // compatibility version 1.0.0
  nameBytes.copy(command, 24);
  return command;
}

/**
 * 给 thin Mach-O 注入一条 LC_LOAD_DYLIB。
 * @param {Buffer} buffer 原始可执行文件
 * @param {string} dylibPath 写进命令里的加载路径，如 `@executable_path/Frameworks/FridaGadget.dylib`
 * @returns {Buffer} 注入后的文件内容
 */
function injectLoadDylib(buffer, dylibPath) {
  if (!isThinMachO(buffer)) {
    const isFat = buffer && buffer.length >= 8
      && [0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca].includes(buffer.readUInt32BE(0));
    // FAT 包里各 slice 的偏移彼此依赖，改一个 slice 会让整张表错位，
    // 这里明确拒绝而不是产出装不上设备的包
    throw new Error(isFat
      ? '该可执行文件是多架构（FAT）格式，暂不支持注入'
      : '不认识的可执行文件格式，无法注入');
  }

  const { header, segments, cursor: commandsEnd, firstContentOffset } = scanLoadCommands(buffer);
  const le = header.littleEndian;
  const command = buildLoadDylibCommand(dylibPath, le);

  if (!segments.some((segment) => segment.name === '__LINKEDIT')) {
    throw new Error('Mach-O 中缺少 __LINKEDIT 段');
  }

  // 命令区末尾到第一个真实内容之间必须是可用的全零空隙，新命令原地写在这里。
  // 不能移动任何现有字节：dyld 的 prebuilt ObjC 缓存依赖原始文件偏移，
  // 后移会在启动时崩溃（详见文件头注释）。
  const gap = firstContentOffset - commandsEnd;
  if (gap < command.length) {
    throw new Error(`load command 区剩余空隙不足（需要 ${command.length} 字节，实际 ${gap} 字节），无法安全注入`);
  }
  for (let i = commandsEnd; i < commandsEnd + command.length; i += 1) {
    if (buffer[i] !== 0) {
      throw new Error('load command 之后不是空闲区，无法安全注入');
    }
  }

  // 只原地写入命令 + 改头部的 ncmds / sizeofcmds，文件长度和其它字段一律不动
  const output = Buffer.from(buffer);
  command.copy(output, commandsEnd);
  writeU32(output, 16, header.ncmds + 1, le);
  writeU32(output, 20, header.sizeofcmds + command.length, le);

  return output;
}

/** 读出可执行文件里当前链接的 dylib，用于判断是否已经注入过。 */
function listLinkedDylibs(buffer) {
  if (!isThinMachO(buffer)) return [];
  const header = readHeader(buffer);
  const le = header.littleEndian;
  const names = [];
  let cursor = header.headerSize;
  for (let index = 0; index < header.ncmds; index += 1) {
    const cmd = readU32(buffer, cursor, le);
    const cmdsize = readU32(buffer, cursor + 4, le);
    if (cmdsize < 8) break;
    if (cmd === LC_LOAD_DYLIB) {
      const nameOffset = readU32(buffer, cursor + 8, le);
      const start = cursor + nameOffset;
      const end = buffer.indexOf(0, start);
      names.push(buffer.toString('utf8', start, end < 0 ? cursor + cmdsize : end));
    }
    cursor += cmdsize;
  }
  return names;
}

/**
 * 就地把 dylib 注入可执行文件。
 * @returns {boolean} true 表示写入了；false 表示已经注入过，跳过
 */
function injectDylibIntoFile(executablePath, dylibPath) {
  const original = fs.readFileSync(executablePath);
  if (listLinkedDylibs(original).includes(dylibPath)) return false;

  const injected = injectLoadDylib(original, dylibPath);
  const stat = fs.statSync(executablePath);
  fs.writeFileSync(executablePath, injected);
  // writeFileSync 会保留原有权限位，这里再显式保证一次可执行位
  fs.chmodSync(executablePath, stat.mode | 0o111);
  return true;
}

module.exports = {
  injectLoadDylib,
  injectDylibIntoFile,
  listLinkedDylibs,
  isThinMachO
};
