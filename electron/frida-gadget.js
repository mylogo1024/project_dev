'use strict';

/**
 * Frida Gadget 的获取与配置。
 *
 * 非越狱设备上跑 Frida 必须把 Gadget 注入 App：重签只写 get-task-allow 是不够的，
 * 设备根本连不上进程。这里负责三件事：
 *   1. 官方 Frida 发布包里没有 Gadget 二进制，需要按版本从 GitHub Releases 取；
 *      取回来缓存在本地，同一版本只下载一次；
 *   2. 用户也可以自己指定一份 Gadget（部分场景需要特定版本/自编译版本）；
 *   3. 生成 `FridaGadget.config`，决定 Gadget 在 App 启动时加载哪个脚本。
 */
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const util = require('util');
const zlib = require('zlib');

const execFilePromise = util.promisify(execFile);

const GADGET_DIR = path.join(os.homedir(), '.app-toolkit', 'frida-gadget');
const GADGET_FILE_NAME = 'FridaGadget.dylib';
const CONFIG_FILE_NAME = 'FridaGadget.config';

function defaultGadgetDir() {
  return GADGET_DIR;
}

/** 本机 frida 的版本；拿不到就返回空串，由调用方要求用户手动指定 Gadget。 */
async function detectFridaVersion() {
  for (const command of ['frida', 'frida-ps']) {
    try {
      const { stdout } = await execFilePromise(command, ['--version'], { timeout: 8000 });
      const version = String(stdout || '').trim().split(/\s+/).pop();
      if (/^\d+\.\d+\.\d+/.test(version)) return version;
    } catch (_) {
      // 换下一个命令探测
    }
  }
  return '';
}

function gadgetReleaseUrl(version) {
  // 官方发布包里 ios 的 Gadget 只有 universal（arm64 + arm64e）一种可用格式
  return `https://github.com/frida/frida/releases/download/${version}/frida-gadget-${version}-ios-universal.dylib.gz`;
}

function isMachOMagic(buffer) {
  if (!buffer || buffer.length < 4) return false;
  const magic = buffer.readUInt32BE(0);
  // thin Mach-O（大小端两种）与 FAT
  return [0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xbebafeca].includes(magic);
}

/**
 * 校验一个文件确实是 Mach-O dylib。
 * 用户手动指定路径时尤其需要，否则会把一个普通文件塞进包里，
 * 到设备上才表现为「App 启动即闪退」，排查成本极高。
 */
function assertGadgetFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) throw new Error(`Frida Gadget 文件不存在：${filePath}`);
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) throw new Error(`Frida Gadget 路径不是文件：${filePath}`);
  const head = Buffer.alloc(4);
  const fd = fs.openSync(filePath, 'r');
  try {
    fs.readSync(fd, head, 0, 4, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (!isMachOMagic(head)) throw new Error(`不是有效的 Mach-O 动态库：${filePath}`);
}

async function downloadFile(url, destPath, onProgress) {
  const response = await fetch(url, { redirect: 'follow' });
  if (!response.ok) {
    throw new Error(`下载 Frida Gadget 失败（HTTP ${response.status}）：${url}`);
  }
  const total = Number(response.headers.get('content-length') || 0);
  const chunks = [];
  let received = 0;
  for await (const chunk of response.body) {
    chunks.push(chunk);
    received += chunk.length;
    if (onProgress) onProgress(total ? Math.round((received / total) * 100) : 0);
  }
  const gzipped = Buffer.concat(chunks);
  if (!gzipped.length) throw new Error('下载到的 Frida Gadget 为空文件');
  // 发布包里给的是 .gz，解压后才是 dylib
  const dylib = zlib.gunzipSync(gzipped);
  assertGadgetFilePayload(dylib);
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  // 先写临时文件再改名，避免中断后留下半个文件被当成有效缓存
  const tempPath = `${destPath}.${process.pid}.tmp`;
  fs.writeFileSync(tempPath, dylib);
  fs.renameSync(tempPath, destPath);
}

function assertGadgetFilePayload(buffer) {
  if (!isMachOMagic(buffer)) throw new Error('下载到的 Frida Gadget 不是 Mach-O 动态库');
}

/**
 * 取到一份可用的 Gadget，返回本地 dylib 路径。
 *
 * @param {object} options
 * @param {string} [options.gadgetPath] 用户手动指定的 Gadget，给了就直接用（校验后）
 * @param {string} [options.version] 指定版本，缺省用本机 frida 版本
 * @param {(percent:number)=>void} [options.onProgress] 下载进度
 * @returns {Promise<{path:string, version:string, source:'custom'|'cache'|'download'}>}
 */
async function resolveGadget(options = {}) {
  const customPath = String(options.gadgetPath || '').trim();
  if (customPath) {
    assertGadgetFile(customPath);
    return { path: customPath, version: '', source: 'custom' };
  }

  const version = String(options.version || '').trim() || (await detectFridaVersion());
  if (!version) {
    throw new Error('未检测到本机 frida 版本，请先安装 frida（pip install frida）或手动指定 Frida Gadget 文件');
  }

  const cached = path.join(GADGET_DIR, version, GADGET_FILE_NAME);
  if (fs.existsSync(cached)) {
    try {
      assertGadgetFile(cached);
      return { path: cached, version, source: 'cache' };
    } catch (_) {
      // 缓存损坏，重新下载
      try { fs.unlinkSync(cached); } catch (_) { /* 删不掉就后面覆盖 */ }
    }
  }

  await downloadFile(gadgetReleaseUrl(version), cached, options.onProgress);
  return { path: cached, version, source: 'download' };
}

/**
 * 生成 Gadget 配置。
 *
 * 用 `script` 模式：App 启动时 Gadget 自己把脚本读进来执行，不需要在电脑上
 * 再跑 `frida -U -f`。如果用户没给脚本，就退化成 `listen` 模式（等电脑连上来
 * 再下发脚本），这一点要在使用说明里讲清楚。
 *
 * @param {object} options
 * @param {string} [options.scriptPath] 本机脚本路径；给了会复制进 bundles/
 * @param {string} [options.scriptSource] 直接给脚本内容（UI 里写的那种）
 * @param {string} options.bundleDir Gadget 与脚本落地的目录（`Foo.app/Frameworks`）
 * @param {string} options.configPath 配置写出位置
 * @returns {{interaction:string, scriptName:string}}
 */
function writeGadgetConfig(options) {
  const bundleDir = options.bundleDir;
  let scriptName = '';
  let scriptSource = String(options.scriptSource || '');
  const scriptPath = String(options.scriptPath || '').trim();
  if (scriptPath) {
    if (!fs.existsSync(scriptPath)) throw new Error(`调试脚本不存在：${scriptPath}`);
    scriptSource = fs.readFileSync(scriptPath, 'utf8');
    scriptName = 'bundle.js';
  }
  if (scriptSource.trim() && !scriptName) scriptName = 'bundle.js';

  if (scriptName) {
    // 保活尾段：调试期间设备不锁屏、App 不被系统挂起，循环保活脚本也会被持续刷新。
    const KEEP_ALIVE = [
      "'use strict';",
      '// 自动保活（工具内置，勿删）：',
      '//   1) 屏幕常亮 —— 锁屏会让 App 进入 suspended，Frida 脚本随之中止；',
      '//   2) 音频会话 —— 切「播放」类别，系统把它当作在放音频，后台不被挂起；',
      '//   3) 后台断言 —— 申请一段后台执行时间，避免切后台那一刻被立即挂起。',
      'var _kb = { audio: null, timer: null, begun: false };',
      'function _kbTick() {',
      '  // Frida 17 起 ObjC 桥不再内置；code_signing=required 模式下也拿不到 ObjC。',
      '  // 没有 ObjC 时保活无从谈起，直接跳过，避免每 2s 抛一次异常。',
      '  if (typeof ObjC === "undefined" || !ObjC.available) return;',
      '  try {',
      '    var UIApplication = ObjC.classes.UIApplication;',
      '    var app = UIApplication.sharedApplication();',
      '    if (!app) return;',
      '    if (!app.isIdleTimerDisabled()) app.setIdleTimerDisabled_(true);',
      '    var AVAudioSession = ObjC.classes.AVAudioSession;',
      '    if (AVAudioSession && !_kb.audio) {',
      '      var session = AVAudioSession.sharedInstance();',
      '      // AVAudioSessionCategoryPlayback = 0',
      '      session.setCategory_error_(0, NULL);',
      '      session.setActive_error_(1, NULL);',
      '      _kb.audio = session;',
      '      send("[keep-alive] audio session playback active");',
      '    }',
      '    if (!_kb.begun) {',
      '      // beginBackgroundTaskWithExpirationHandler',
      '      var block = new ObjC.Block({ retType: "void", argTypes: [], implementation: function () {} });',
      '      var ident = app.beginBackgroundTaskWithExpirationHandler_(block);',
      '      if (ident && ident.toInt32() !== 0) {',
      '        _kb.begun = true;',
      '        send("[keep-alive] background task " + ident.toInt32());',
      '      }',
      '    }',
      '  } catch (e) { /* App 还没起来，等下一轮 */ }',
      '}',
      '_kb.timer = setInterval(_kbTick, 2000);',
      '_kbTick();',
      ''
    ].join('\n');
    scriptSource = `${KEEP_ALIVE}\n${scriptSource}`;
  } else {
    // 没有用户脚本时也生成一份内置保活脚本，仍走 script 模式
    scriptName = 'bundle.js';
    scriptSource = [
      "'use strict';",
      '// 内置脚本：屏幕常亮 + 音频会话保活，避免 App 被挂起后 Frida 会话中断',
      'setInterval(function () {',
      '  try {',
      '    var app = ObjC.classes.UIApplication.sharedApplication();',
      '    if (app && !app.isIdleTimerDisabled()) app.setIdleTimerDisabled_(true);',
      '    var AVAudioSession = ObjC.classes.AVAudioSession;',
      '    if (AVAudioSession) {',
      '      var session = AVAudioSession.sharedInstance();',
      '      session.setCategory_error_(0, NULL);',
      '      session.setActive_error_(1, NULL);',
      '    }',
      '  } catch (e) { /* App 还没起来 */ }',
      '}, 2000);',
      ''
    ].join('\n');
  }

  // iOS 26+ 起 Apple 强制校验运行期生成的可执行页。非越狱设备上没有任何东西
  // 能替 Gadget 把新页「盖章」，Gadget 在 gum_init 里第一次申请可执行页时会抛
  // brk #1337，没人接就 SIGTRAP 闪退（frida/frida#3765、#3770、#3799）。
  //
  // code_signing 有两个取值（见 frida 官方 gadget 文档）：
  //   - 'required'：Gadget 不再申请可执行新页，因此不挂调试器也能启动，
  //     但官方明确指出此时 **Interceptor API 完全不可用**，语言桥（ObjC）也拿不到。
  //   - 'optional'（默认）：Interceptor/ObjC 正常，但在 iOS 26+ 非越狱设备上
  //     首次申请可执行页会 SIGTRAP 崩溃——除非 **在 Gadget 加载前已挂上调试器**。
  // 调试器（lldb attach）会给进程打上 CS_DEBUGGED，这一状态粘性，之后可脱离调试器。
  // 因此当调用方声明「将用调试器启动」时，应传 'optional'，否则只能退化成 required。
  const codeSigning = options.codeSigning === 'optional' ? 'optional' : 'required';
  const config = { code_signing: codeSigning };
  if (scriptName) {
    const bundleScripts = path.join(bundleDir, 'bundles');
    fs.mkdirSync(bundleScripts, { recursive: true });
    fs.writeFileSync(path.join(bundleScripts, scriptName), scriptSource);
    // on_load 必须是 resume：默认值 wait 会让 Gadget 在 dyld 初始化阶段阻塞整个
    // 进程等电脑上的调试器接管，非越狱设备上没人接管就被系统收掉，
    // 表现为启动十几秒后无日志、无崩溃报告地退出（exit code 0）。
    config.interaction = {
      type: 'script',
      path: `bundles/${scriptName}`,
      on_change: 'reload',
      on_load: 'resume'
    };
  } else {
    // 没有脚本就监听 27042，等 `frida -U -n <进程名> -l xxx.js` 连上来下发
    config.interaction = {
      type: 'listen',
      address: '127.0.0.1',
      port: 27042,
      on_port_conflict: 'fail',
      on_load: 'resume'
    };
  }
  fs.writeFileSync(options.configPath, `${JSON.stringify(config, null, 2)}\n`);
  return { interaction: config.interaction.type, scriptName };
}

module.exports = {
  GADGET_FILE_NAME,
  CONFIG_FILE_NAME,
  defaultGadgetDir,
  detectFridaVersion,
  resolveGadget,
  writeGadgetConfig
};
