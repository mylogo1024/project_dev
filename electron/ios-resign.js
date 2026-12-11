'use strict';

const { execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const util = require('util');

const execFilePromise = util.promisify(execFile);

const { openZip } = require('./pkginfo/zip');
const { injectDylibIntoFile } = require('./pkginfo/macho-inject');
const { GADGET_FILE_NAME, resolveGadget, writeGadgetConfig } = require('./frida-gadget');

function run(command, args, options = {}) {
  return execFilePromise(command, args, {
    timeout: options.timeout || 30000,
    maxBuffer: options.maxBuffer || 16 * 1024 * 1024,
    cwd: options.cwd,
    env: options.env || process.env
  });
}

/**
 * 解析系统自带工具的真实路径。
 *
 * 从 Finder / 桌面图标启动的 Electron 应用继承的是极窄的 PATH，`security`、
 * `codesign` 这些工具未必可见，因此先查 PATH，再回落到系统标准目录。
 * 结果会缓存，避免每次都扫盘。
 */
const SYSTEM_TOOL_CACHE = new Map();
const SYSTEM_TOOL_FALLBACK_DIRS = ['/usr/bin', '/bin', '/usr/sbin', '/sbin'];

function resolveSystemTool(name) {
  if (SYSTEM_TOOL_CACHE.has(name)) return SYSTEM_TOOL_CACHE.get(name);
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  const dirs = String(process.env.PATH || '')
    .split(path.delimiter)
    .filter(Boolean)
    .concat(SYSTEM_TOOL_FALLBACK_DIRS);

  let resolved = name;
  let found = false;
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      try {
        if (!fs.statSync(candidate).isFile()) continue;
        if (process.platform !== 'win32') fs.accessSync(candidate, fs.constants.X_OK);
        resolved = candidate;
        found = true;
        break;
      } catch (_) {
        // 继续尝试下一个候选
      }
    }
    if (found) break;
  }

  SYSTEM_TOOL_CACHE.set(name, resolved);
  return resolved;
}

function decodePlistXmlText(value) {
  return String(value)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function extractPlistXmlSlice(xml, key) {
  const keyTag = `<key>${key}</key>`;
  const idx = xml.indexOf(keyTag);
  if (idx < 0) return '';
  return xml.slice(idx + keyTag.length).trimStart();
}

function extractPlistXmlValue(xml, key) {
  const rest = extractPlistXmlSlice(xml, key);
  if (!rest) return '';
  const stringMatch = rest.match(/^<string>([\s\S]*?)<\/string>/);
  if (stringMatch) return decodePlistXmlText(stringMatch[1]);
  const arrayMatch = rest.match(/^<array>([\s\S]*?)<\/array>/);
  if (arrayMatch) {
    return [...arrayMatch[1].matchAll(/<string>([\s\S]*?)<\/string>/g)].map((item) => decodePlistXmlText(item[1]));
  }
  if (/^<true\s*\/>/.test(rest)) return true;
  if (/^<false\s*\/>/.test(rest)) return false;
  return '';
}

function extractPlistXmlDict(xml, key) {
  const rest = extractPlistXmlSlice(xml, key);
  if (!rest.startsWith('<dict>')) return '';
  let depth = 0;
  for (let index = 0; index < rest.length; index += 1) {
    if (rest.startsWith('<dict>', index)) {
      depth += 1;
      index += 5;
      continue;
    }
    if (rest.startsWith('</dict>', index)) {
      depth -= 1;
      if (depth === 0) return rest.slice(0, index + 7);
      index += 6;
    }
  }
  return '';
}

function bundleIdFromApplicationId(appId) {
  const value = String(appId || '');
  const dot = value.indexOf('.');
  return dot >= 0 ? value.slice(dot + 1) : value;
}

function profileAllowsBundle(appId, bundleId) {
  const suffix = bundleIdFromApplicationId(appId);
  if (!suffix || suffix === '*') return true;
  if (suffix.endsWith('.*')) {
    const prefix = suffix.slice(0, -2);
    return bundleId === prefix || bundleId.startsWith(`${prefix}.`);
  }
  return bundleId === suffix;
}

function parseIdentityLines(stdout) {
  return String(stdout || '').split(/\r?\n/).flatMap((line) => {
    const match = line.match(/^\s*\d+\)\s+([A-F0-9]+)\s+"(.+)"\s*$/i);
    if (!match) return [];
    return [{ hash: match[1], name: match[2], label: `${match[2]}` }];
  });
}

async function listCodeSignIdentities(keychain) {
  const args = ['find-identity', '-v', '-p', 'codesigning'];
  if (keychain) args.push(keychain);
  try {
    const { stdout } = await run(resolveSystemTool('security'), args, { timeout: 15000 });
    return parseIdentityLines(stdout);
  } catch (_) {
    return [];
  }
}

async function decodeProvisionFile(provisionPath) {
  const { stdout } = await run(resolveSystemTool('security'), ['cms', '-D', '-i', provisionPath], {
    timeout: 20000
  });
  const xml = String(stdout || '');
  const entitlements = extractPlistXmlDict(xml, 'Entitlements');
  const appId = extractPlistXmlValue(entitlements, 'application-identifier');
  return {
    xml,
    entitlementsXml: entitlements,
    name: extractPlistXmlValue(xml, 'Name') || '',
    teamName: extractPlistXmlValue(xml, 'TeamName') || '',
    teamId: [].concat(extractPlistXmlValue(xml, 'TeamIdentifier') || []).filter(Boolean)[0] || '',
    uuid: extractPlistXmlValue(xml, 'UUID') || '',
    expiration: extractPlistXmlValue(xml, 'ExpirationDate') || '',
    applicationId: appId || '',
    bundleId: bundleIdFromApplicationId(appId),
    // 设备列表：企业/App Store 描述文件没有这个键，此时装到哪台都行
    provisionedDevices: [].concat(extractPlistXmlValue(xml, 'ProvisionedDevices') || []).filter(Boolean)
  };
}

function writeEntitlementsPlist(entitlementsDictXml, destPath) {
  if (!entitlementsDictXml) throw new Error('描述文件中没有 Entitlements');
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
${entitlementsDictXml}
</plist>
`;
  fs.writeFileSync(destPath, body);
}

async function setPlistString(plistPath, key, value) {
  if (!value) return;
  try {
    await run(resolveSystemTool('plutil'), ['-replace', key, '-string', value, plistPath]);
  } catch (_) {
    await run(resolveSystemTool('plutil'), ['-insert', key, '-string', value, plistPath]);
  }
}

async function readPlistString(plistPath, key) {
  try {
    const { stdout } = await run(resolveSystemTool('plutil'), ['-extract', key, 'raw', '-o', '-', plistPath]);
    return String(stdout || '').trim();
  } catch (_) {
    return '';
  }
}

/** 写入布尔键；先用 -replace，键不存在时回落到 -insert。 */
async function setPlistBool(plistPath, key, value) {
  const flag = value ? 'YES' : 'NO';
  try {
    await run(resolveSystemTool('plutil'), ['-replace', key, '-bool', flag, plistPath]);
  } catch (_) {
    await run(resolveSystemTool('plutil'), ['-insert', key, '-bool', flag, plistPath]);
  }
}

function collectSignTargets(appPath) {
  const targets = [];
  const visit = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        const isBundle = /\.(framework|appex|app|xctest)$/i.test(entry.name);
        visit(full);
        if (isBundle) targets.push(full);
      } else if (/\.dylib$/i.test(entry.name)) {
        targets.push(full);
      }
    }
  };
  visit(appPath);
  targets.push(appPath);
  return [...new Set(targets)];
}

async function rewriteNestedBundleIds(appPath, oldId, newId) {
  if (!oldId || !newId || oldId === newId) return;
  const visit = async (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (!entry.isDirectory()) continue;
      if (/\.(appex|app)$/i.test(entry.name)) {
        const info = path.join(full, 'Info.plist');
        if (fs.existsSync(info)) {
          const current = await readPlistString(info, 'CFBundleIdentifier');
          if (current === oldId || current.startsWith(`${oldId}.`)) {
            await setPlistString(info, 'CFBundleIdentifier', newId + current.slice(oldId.length));
          }
        }
      }
      await visit(full);
    }
  };
  await visit(appPath);
}

async function withOptionalP12(p12Path, p12Password, fn) {
  if (!p12Path) return fn({ keychain: null, identities: await listCodeSignIdentities() });

  const keychain = path.join(os.tmpdir(), `ios-resign-${crypto.randomBytes(6).toString('hex')}.keychain-db`);
  const pass = crypto.randomBytes(16).toString('hex');
  await run(resolveSystemTool('security'), ['create-keychain', '-p', pass, keychain]);
  try {
    await run(resolveSystemTool('security'), ['set-keychain-settings', '-lut', '7200', keychain]);
    await run(resolveSystemTool('security'), ['unlock-keychain', '-p', pass, keychain]);
    await run(resolveSystemTool('security'), [
      'import', p12Path, '-k', keychain, '-P', String(p12Password || ''),
      '-A', '-T', resolveSystemTool('codesign'), '-T', resolveSystemTool('security')
    ], { timeout: 30000 });
    try {
      await run(resolveSystemTool('security'), [
        'set-key-partition-list', '-S', 'apple-tool:,apple:,codesign:', '-s', '-k', pass, keychain
      ]);
    } catch (_) { /* 设置 key 分区失败不致命，紧接着会校验身份列表 */ }
    const identities = await listCodeSignIdentities(keychain);
    if (!identities.length) throw new Error('p12 证书中没有可用的代码签名身份');
    return fn({ keychain, identities });
  } finally {
    try { await run(resolveSystemTool('security'), ['delete-keychain', keychain]); } catch (_) { /* 临时钥匙串删不掉不影响重签名结果 */ }
    try { fs.unlinkSync(keychain); } catch (_) { /* 同上，临时文件清理失败不影响结果 */ }
  }
}

function findAppBundle(workDir) {
  const payload = path.join(workDir, 'Payload');
  if (!fs.existsSync(payload)) throw new Error('IPA 中没有 Payload 目录');
  const apps = fs.readdirSync(payload).filter((name) => name.endsWith('.app'));
  if (!apps.length) throw new Error('IPA 中没有 .app 包');
  return path.join(payload, apps[0]);
}

async function inspectProvision(provisionPath) {
  if (!provisionPath || !fs.existsSync(provisionPath)) throw new Error('请选择配置文件（.mobileprovision）');
  const info = await decodeProvisionFile(provisionPath);
  return {
    name: info.name,
    teamName: info.teamName,
    teamId: info.teamId,
    uuid: info.uuid,
    expiration: info.expiration,
    applicationId: info.applicationId,
    bundleId: info.bundleId.includes('*') ? '' : info.bundleId
  };
}

/**
 * 从 IPA 里读出「签名相关的事实」—— **不解压整包**，只读两个小文件。
 *
 * 用途：安装失败时给出**具体**原因，而不是笼统的「签名校验未通过」。
 * 实测最常见的一种是**装错包了**：原包用的描述文件里没有这台设备，
 * 而重签名产物用的是自己的描述文件（含这台设备）。两者文件名只差一个 `-resigned`，
 * 极易选错，报错却完全看不出是这个原因。
 *
 * @param {string} deviceId 目标设备 UDID；给了才能判断「描述文件含不含这台设备」
 */
async function inspectIpaSignature(ipaPath, deviceId = '') {
  if (!fs.existsSync(ipaPath)) throw new Error('IPA 文件不存在');
  const archive = openZip(ipaPath);
  let tempProfile = null;
  try {
    const provEntry = archive.match(/^Payload\/[^/]+\.app\/embedded\.mobileprovision$/)[0];
    if (!provEntry) {
      return { available: false, reason: '这个包里没有 embedded.mobileprovision，说明它没有被签名过' };
    }

    // 描述文件是 CMS 包裹的二进制，必须落盘再交给 security cms 解
    tempProfile = path.join(os.tmpdir(), `ipa-prov-${crypto.randomBytes(6).toString('hex')}.mobileprovision`);
    fs.writeFileSync(tempProfile, archive.readEntryRaw(provEntry));
    const provision = await decodeProvisionFile(tempProfile);

    const infoEntry = archive.match(/^Payload\/[^/]+\.app\/Info\.plist$/)[0];
    let appBundleId = '';
    if (infoEntry) {
      const tempInfo = path.join(os.tmpdir(), `ipa-info-${crypto.randomBytes(6).toString('hex')}.plist`);
      try {
        fs.writeFileSync(tempInfo, archive.readEntryRaw(infoEntry));
        appBundleId = await readPlistString(tempInfo, 'CFBundleIdentifier');
      } finally {
        try { fs.unlinkSync(tempInfo); } catch (_) { /* 临时文件删不掉不影响结论 */ }
      }
    }

    const devices = provision.provisionedDevices;
    const hasDeviceList = devices.length > 0;
    const deviceIncluded = hasDeviceList && deviceId ? devices.includes(deviceId) : null;
    const bundleIdMatches = appBundleId && provision.bundleId
      ? profileAllowsBundle(provision.applicationId, appBundleId)
      : null;

    return {
      available: true,
      appBundleId,
      profileName: provision.name,
      teamId: provision.teamId,
      applicationId: provision.applicationId,
      expiration: provision.expiration,
      deviceCount: devices.length,
      hasDeviceList,
      deviceIncluded,
      bundleIdMatches
    };
  } finally {
    archive.close();
    if (tempProfile) {
      try { fs.unlinkSync(tempProfile); } catch (_) { /* 同上 */ }
    }
  }
}

/**
 * 把 `inspectIpaSignature` 的结果说成人话 —— 安装失败时最需要这一句。
 * @returns {string} 空串表示「没查出确切原因」，调用方保留原有文案
 */
function describeIpaSignature(signature) {
  if (!signature || !signature.available) return '';
  const lines = [];

  if (signature.deviceIncluded === false) {
    lines.push(`这个包的描述文件（${signature.profileName}）授权了 ${signature.deviceCount} 台设备，`
      + '但**不含这台设备**。装重签名后的产物，不要装原包。');
  }
  if (signature.bundleIdMatches === false) {
    lines.push(`包内 Bundle ID（${signature.appBundleId}）与描述文件允许的 `
      + `${signature.applicationId} 不匹配。`);
  }
  if (signature.deviceIncluded === true && signature.bundleIdMatches !== false) {
    lines.push('描述文件含这台设备、包名也匹配 —— 签名本身没问题，'
      + '请检查设备是否已开启「开发者模式」，以及是否已在设备上信任该开发者证书。');
  }
  return lines.join(' ');
}

/**
 * 已知的反调试 SDK 检测函数补丁点。
 *
 * `ChuangYueHWSDK` 里的 `CHWCheckerUtil` 会在启动时遍历已加载镜像，只要 image 名或
 * `LC_LOAD_DYLIB` 里出现 `frida` / `gadget` 就判为被调试环境，随后 App 在大约
 * 10~15 秒内自行退出。改名无法绕过（黑名单同时匹配两个子串，且路径写在主二进制
 * 的 load command 里），所以只能在 DEBUG 注入时把这几处检测改成 `return 0`。
 *
 * 偏移是 aarch64 函数入口，补丁内容为 `mov w0,#0; ret`。
 */
const ANTI_DEBUG_PATCHES = [
  {
    // Frameworks/ChuangYueHWSDK.framework/ChuangYueHWSDK（1.1.10 / build 120）
    file: 'Frameworks/ChuangYueHWSDK.framework/ChuangYueHWSDK',
    offsets: {
      // offset: [函数名, 原始入口前 4 字节（用于版本校验，不匹配就跳过）]
      0x19aa4: ['isJailbroken', 'f44fbea9'],
      0x19bc8: ['detectFridaOrHook', 'f44fbea9'],
      0x19c00: ['checkFridaStrings', 'ff8301d1'],
      0x19cfc: ['checkDirectoryAccessLowLevel', 'fd7bbfa9'],
      0x19d60: ['checkSuspiciousModulesDirect', 'ffc306d1'],
      0x1a064: ['checkLoadCommandsForSuspiciousModules:suspiciousModules:', 'ff0305d1'],
      // SDK 用 CryptoKit 对磁盘上的自身做 SHA256，再与 LC_CODE_SIGNATURE 记录的哈希比对。
      // 重签必然改写代码签名块，命中后会在初始化阶段静默杀掉进程，所以必须一起 patch。
      0x1a130: ['checkCodeSignatureIntegrity', '00e4004f'],
      0x1a2a0: ['checkJailbreakFilesLowLevel', 'fc6fbba9'],
      0x1a560: ['checkFunctionPointerIntegrity', 'f44fbea9'],
      0x1a600: ['checkEnvironmentVariablesDirect', 'ffc306d1'],
      0x1aa7c: ['checkSymbolicLinks', 'ff8307d1'],
      // checkForkCapability 末尾有 bl _exit（SDK 内唯一直接退出路径），一并 patch 入口。
      0x1ac14: ['checkForkCapability', 'f44fbea9'],
      0x1ac60: ['checkPrivatePathWritePermission', 'ff0301d1'],
      // 每 1s 轮询 cydia:// sileo:// zbra:// canOpenURL 的那个检测。
      0x1ae54: ['checkJailbreakAppLaunch', 'ff4305d1'],
      // 【真凶】-[CHWLoginManage chwExit] 的动画 completion block（0x14104）里
      // 直接 `mov w0,#0; bl _exit`。触发时机：设备激活上报回调完成后由 SDK 主动
      // 调用（正常发行版也会走，但正版包环境通过不会触发）。把 bl _exit(0x14108)
      // 处 4 字节改成 ret，让这个「退出动画播完自动杀进程」的逻辑变成空操作。
      0x14104: ['chwExitBlock._exit_call', '00008052']
    },
    // 检测函数 patch 成 return 0 后 App 仍会退出，说明还有未覆盖的扫描路径。
    // 反查发现特征字符串是一张「黑名单字面量」表（"frida" 与 "gadget" 和 jailbreak
    // 路径同表）。无论哪个函数拿这些字面量去扫已加载镜像或内存，只要把字面量本身
    // 改掉就全都匹配不到，比逐个 patch 函数彻底。长度保持不变，避免影响表内偏移。
    strings: [
      [0x10528ee, 'frida', 'frixa'],
      [0x10528f4, 'gadget', 'gadxet']
    ]
  },
  {
    // Frameworks/ChuangYueKrRhSDK.framework/ChuangYueKrRhSDK（1.1.10 / build 120）
    // 混淆过的 RH SDK：0xc1234 处 `mov w16,#1; svc #0x80`（syscall 1 = sys_exit）
    // 后跟 sp/x29/x30 清零 ret —— 不走任何 libc，ExitMonitor 钩不到。
    // 把 svc 那条改成 ret，让这段退出序列变成空操作。
    file: 'Frameworks/ChuangYueKrRhSDK.framework/ChuangYueKrRhSDK',
    offsets: {
      0xc1234: ['rhSDK.svc_exit', '011000d4']
    }
  }
];

const PATCH_MOV_W0_0 = Buffer.from([0x00, 0x00, 0x80, 0x52]);
const PATCH_RET = Buffer.from([0xc0, 0x03, 0x5f, 0xd6]);

/**
 * DEBUG 注入前先把二进制里的反调试检测函数改成 `return 0`。
 * 只对已知特征命中的 SDK 生效，找不到就静默跳过（普通包不受影响）。
 * 必须在 `collectSignTargets` 签名之前执行，否则签名会失效。
 *
 * @returns {string[]} 实际打上补丁的函数名，供日志与结果展示
 */
function neutralizeAntiDebugChecks(appPath) {
  const patched = [];
  for (const entry of ANTI_DEBUG_PATCHES) {
    const filePath = path.join(appPath, entry.file);
    if (!fs.existsSync(filePath)) continue;
    const data = fs.readFileSync(filePath);
    const touched = [];
    for (const [rawOffset, [name, expectedHex]] of Object.entries(entry.offsets)) {
      const offset = Number(rawOffset);
      // 入口字节必须与已知版本一致，否则说明 SDK 换了版本，跳过避免写坏
      if (data.subarray(offset, offset + 4).toString('hex') !== expectedHex) continue;
      PATCH_MOV_W0_0.copy(data, offset);
      PATCH_RET.copy(data, offset + 4);
      touched.push(name);
    }
    if (touched.length) {
      fs.writeFileSync(filePath, data);
      patched.push(...touched.map((name) => `${path.basename(entry.file)}:${name}`));
    }
    // 改写特征字符串字面量（如 frida/gadget 黑名单），只做同长度替换
    let stringTouched = false;
    for (const [rawOffset, from, to] of entry.strings || []) {
      const offset = Number(rawOffset);
      if (data.subarray(offset, offset + from.length).toString('latin1') !== from) continue;
      Buffer.from(to, 'latin1').copy(data, offset);
      patched.push(`${path.basename(entry.file)}:string(${from}->${to})`);
      stringTouched = true;
    }
    if (stringTouched) fs.writeFileSync(filePath, data);
  }
  return patched;
}

/**
 * 把 Frida Gadget 打进主包：复制 dylib + 配置到 Frameworks/，再给主可执行文件
 * 追加一条 LC_LOAD_DYLIB。
 *
 * 只写 get-task-allow 只能让调试器附加带调试权限的包，非越狱设备上想用 Frida
 * 还得有 Gadget 在进程里；Gadget 放在 Frameworks/ 下由 App 自己加载，
 * 签名由后面的 collectSignTargets 统一完成（它会把 *.dylib 一起签上）。
 *
 * @returns {Promise<{injected:boolean, version:string, interaction:string, scriptName:string}>}
 */
async function injectFridaGadget(appPath, payload, report) {
  report(41, '注入 Frida Gadget', '正在准备 Gadget 二进制');
  const gadget = await resolveGadget({
    gadgetPath: payload.gadgetPath,
    onProgress: (percent) => {
      report(41, '注入 Frida Gadget', `正在下载 Gadget ${percent}%`);
    }
  });

  const frameworksDir = path.join(appPath, 'Frameworks');
  fs.mkdirSync(frameworksDir, { recursive: true });
  // 允许自定义 Gadget 落盘文件名。部分 App 会按模块名扫描 Frida 特征，
  // 换成不起眼的名字可绕过这类检测。Gadget 依据自身文件名反推配置名
  // （Foo.dylib -> Foo.config），所以配置名要跟着一起变。
  const gadgetFileName = String(payload.gadgetFileName || GADGET_FILE_NAME).trim() || GADGET_FILE_NAME;
  const configFileName = `${gadgetFileName.replace(/\.dylib$/i, '')}.config`;
  const gadgetDest = path.join(frameworksDir, gadgetFileName);
  fs.copyFileSync(gadget.path, gadgetDest);
  fs.chmodSync(gadgetDest, 0o755);

  // Gadget 找配置的方式是从自身完整路径反推：把末尾的 `/Frameworks/<name>.dylib`
  // 去掉，再拼上同名 `.config`。所以 dylib 在 `Frameworks/` 里时，配置必须落在
  // App 根目录（和主可执行文件同级），放错位置 Gadget 会用默认配置（JIT 路径），
  // 在 iOS 26+ 上直接 flashback。
  const { interaction, scriptName } = writeGadgetConfig({
    scriptPath: payload.debugScriptPath,
    scriptSource: payload.debugScriptSource,
    bundleDir: frameworksDir,
    configPath: path.join(appPath, configFileName),
    // 声明「将通过调试器启动」时用 optional 模式，让 Interceptor/ObjC 可用；
    // 否则退化成 required（启动不崩但 hook 不了）。forceCodeSigning 可强制覆盖。
    codeSigning: payload.forceCodeSigning
      || (payload.attachDebugger ? 'optional' : 'required')
  });

  const executableName = await readPlistString(path.join(appPath, 'Info.plist'), 'CFBundleExecutable');
  if (!executableName) throw new Error('包内未读到 CFBundleExecutable，无法注入 Frida Gadget');
  const executablePath = path.join(appPath, executableName);
  if (!fs.existsSync(executablePath)) throw new Error(`主可执行文件不存在：${executableName}`);

  report(41, '注入 Frida Gadget', '正在写入 LC_LOAD_DYLIB');
  const injected = injectDylibIntoFile(executablePath, `@executable_path/Frameworks/${gadgetFileName}`);
  return { injected, version: gadget.version, interaction, scriptName };
}

async function resignIpa(payload = {}) {
  if (process.platform !== 'darwin') throw new Error('iOS 重签名仅支持在 macOS 上进行');
  const ipaPath = String(payload.ipaPath || '').trim();
  const provisionPath = String(payload.provisionPath || '').trim();
  const identity = String(payload.identity || '').trim();
  const p12Path = String(payload.p12Path || '').trim();
  const p12Password = String(payload.p12Password || '');
  const bundleId = String(payload.bundleId || '').trim();
  const appName = String(payload.appName || '').trim();
  // 可选：DEBUG 模式。开启后给主包写入 get-task-allow，允许调试器附加。
  const debug = payload.debug === true;
  // 进度上报。重签名要解压几百 MB、再签上百个目标、最后重新打包，
  // 不给进度的话界面会长时间毫无反应，用户以为卡死了。
  const onProgress = typeof payload.onProgress === 'function' ? payload.onProgress : () => {};
  const report = (percent, stage, detail) => {
    try {
      onProgress({ percent: Math.max(0, Math.min(100, Math.round(percent))), stage, detail });
    } catch (_) {
      // 进度回调出错不能影响签名本身
    }
  };
  if (!ipaPath || !ipaPath.toLowerCase().endsWith('.ipa')) throw new Error('请选择 IPA 文件');
  if (!fs.existsSync(ipaPath)) throw new Error('IPA 文件不存在');
  if (!provisionPath) throw new Error('请选择配置文件');
  if (!fs.existsSync(provisionPath)) throw new Error('配置文件不存在');
  // 包名是**可选**的：留空就沿用包内原有的 CFBundleIdentifier，
  // 只在它确实与描述文件不匹配时，才退回描述文件允许的 ID。
  // APP 名称同理，留空就沿用包内已有的名称。
  if (!identity && !p12Path) throw new Error('请选择证书或导入 p12');

  const provision = await decodeProvisionFile(provisionPath);

  report(1, '准备重签名');
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ios-resign-'));
  const outputPath = ipaPath.replace(/\.ipa$/i, '-resigned.ipa');
  try {
    // 纯 JS 解压，避免依赖 unzip（同时保证可执行位被正确还原）
    report(3, '解压 IPA 包体');
    const sourceArchive = openZip(ipaPath);
    try {
      sourceArchive.extractTo(workDir, {
        filter: (entry) => entry.name === 'Payload/' || entry.name.startsWith('Payload/'),
        onProgress: (info) => {
          // 解压占整条流程的前 35%
          report(3 + (Number(info?.percent) || 0) * 0.32, '解压 IPA 包体',
            info?.name ? String(info.name).replace(/^Payload\//, '') : '');
        }
      });
    } finally {
      sourceArchive.close();
    }
    const appPath = findAppBundle(workDir);
    const infoPlist = path.join(appPath, 'Info.plist');
    if (!fs.existsSync(infoPlist)) throw new Error('未找到 Info.plist');

    report(38, '写入描述文件与包名');
    const oldBundleId = await readPlistString(infoPlist, 'CFBundleIdentifier');
    // 包名留空 → 沿用原包名；用户手填则按手填的改
    const resolvedBundleId = bundleId || oldBundleId;
    if (!resolvedBundleId) throw new Error('包内未读出包名（CFBundleIdentifier），请手动填写');
    if (!profileAllowsBundle(provision.applicationId, resolvedBundleId)) {
      throw new Error(`包名 ${resolvedBundleId} 与配置文件允许的 ID（${provision.bundleId || provision.applicationId}）不匹配`);
    }
    fs.copyFileSync(provisionPath, path.join(appPath, 'embedded.mobileprovision'));
    await setPlistString(infoPlist, 'CFBundleIdentifier', resolvedBundleId);
    // 名称留空时 setPlistString 会直接返回，包内原有名称保持不变
    await setPlistString(infoPlist, 'CFBundleDisplayName', appName);
    await setPlistString(infoPlist, 'CFBundleName', appName);
    await rewriteNestedBundleIds(appPath, oldBundleId, resolvedBundleId);
    // 没填名称时，把包内真实的名字读出来回传 —— 界面要能告诉用户「沿用了哪个名字」
    const resolvedAppName = appName
      || (await readPlistString(infoPlist, 'CFBundleDisplayName'))
      || (await readPlistString(infoPlist, 'CFBundleName'))
      || '';

    const entitlementsPath = path.join(workDir, 'entitlements.plist');
    writeEntitlementsPlist(provision.entitlementsXml, entitlementsPath);
    // 通配符描述文件允许覆盖安装，但升级时的 entitlement 必须与设备上旧包
    // 的完整 application-identifier 一致，不能只签成 TEAM_ID.*。
    if (provision.teamId) {
      await setPlistString(entitlementsPath, 'application-identifier',
        `${provision.teamId}.${resolvedBundleId}`);
    }
    // 可选：DEBUG 模式。勾选时给签名用的 entitlements 写入 get-task-allow，
    // 允许调试器附加；同时把 Frida Gadget 注入主包，非越狱设备才能跑 Frida。
    // 未勾选则完全沿用描述文件自带的权限，行为与之前一致。
    let gadget = { injected: false, version: '', interaction: '', scriptName: '' };
    let antiDebugPatched = [];
    if (debug) {
      report(40, '写入描述文件与包名', '已开启 DEBUG 模式（get-task-allow）');
      await setPlistBool(entitlementsPath, 'get-task-allow', true);
      // debugGadget === false：只写 get-task-allow，用于「调试器附加 + 电脑端 Frida」
      // 路线（iOS 26+ 上 Gadget 自身在 dyld 初始化即退出，见 frida#3770）。
      if (payload.debugGadget !== false) {
        antiDebugPatched = neutralizeAntiDebugChecks(appPath);
        gadget = await injectFridaGadget(appPath, payload, report);
        report(41, '注入 Frida Gadget',
          gadget.version ? `已注入 Frida Gadget ${gadget.version}（${gadget.interaction}）` : '已注入 Frida Gadget');
      }
    }

    return await withOptionalP12(p12Path || '', p12Password, async ({ keychain, identities }) => {
      const selected = identities.find((item) => item.hash === identity || item.name === identity) || identities[0];
      if (!selected) throw new Error('未找到可用的签名证书');
      const signIdentity = selected.hash;
      const targets = collectSignTargets(appPath);
      report(42, '开始签名', `共 ${targets.length} 个目标`);

      let done = 0;
      for (const target of targets) {
        const args = ['--force', '--sign', signIdentity, '--timestamp=none'];
        if (keychain) args.push('--keychain', keychain);
        if (target === appPath || /\.appex$/i.test(target)) {
          args.push('--entitlements', entitlementsPath);
        }
        const derArgs = [...args, '--generate-entitlement-der', target];
        try {
          await run(resolveSystemTool('codesign'), derArgs, { timeout: 120000 });
        } catch (_) {
          await run(resolveSystemTool('codesign'), [...args, target], { timeout: 120000 });
        }
        done += 1;
        // 签名占 42% ~ 88%
        report(42 + (done / targets.length) * 46, '正在签名',
          `${done}/${targets.length} · ${path.basename(target)}`);
      }

      report(89, '重新打包 IPA');
      if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath);
      const zipEntries = ['Payload'];
      for (const extra of ['SwiftSupport', 'WatchKitSupport2', 'Symbols']) {
        if (fs.existsSync(path.join(workDir, extra))) zipEntries.push(extra);
      }
      await run(resolveSystemTool('zip'), ['-qry', outputPath, ...zipEntries], {
        cwd: workDir,
        timeout: 180000
      });
      report(100, '重签名完成');
      return {
        success: true,
        message: `重签名成功，输出文件: ${outputPath}`,
        outputPath,
        identity: selected.name,
        bundleId: resolvedBundleId,
        bundleIdReused: resolvedBundleId === oldBundleId,
        appName: resolvedAppName,
        appNameReused: !appName,
        debug,
        gadgetInjected: gadget.injected,
        gadgetVersion: gadget.version,
        gadgetInteraction: gadget.interaction,
        gadgetScriptName: gadget.scriptName,
        antiDebugPatched
      };
    });
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (_) { /* 临时工作目录清理失败不影响重签名结果 */ }
  }
}

module.exports = {
  listCodeSignIdentities,
  inspectProvision,
  inspectIpaSignature,
  describeIpaSignature,
  resignIpa
};
