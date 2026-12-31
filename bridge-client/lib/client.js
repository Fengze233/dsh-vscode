// bridge-client/lib/client.js — DSH 页面内桥接 bundle（浏览器端，工厂注册）
// 重要说明：本文件是"模板"，工厂体内的核心逻辑占位标记会在构建时（scripts/build.mjs）
// 被 core.js 的纯逻辑内容替换，输出到 out/bridge-client/lib/client.js。
// 这样做的原因：DSH 的 client bundle 通过普通 <script> 加载，工厂的 require 只解析
// 包名 / 平台种子词，不支持相对路径 require('./core.js')；ESM import 在普通 script 中
// 同样不可用。因此把 core.js 内联进工厂，保证"生产运行的逻辑 = 单测验证的逻辑"同一份源码。
// 分工：core.js 保持纯函数、无 DOM、无 window 引用；本文件只做 DOM 事件绑定与 postMessage。
// 额外职责（Task 复制修复 v0.2.4）：VS Code 在 macOS 上会吞掉嵌套 iframe 里的
// Cmd+C / Cmd+V / Cmd+A 等标准快捷键与右键菜单（microsoft/vscode#129178 / #180234），
// 因此握手成功后由本文件捕获 keydown，用 document.execCommand
// 模拟标准编辑命令（复制/粘贴/剪切/全选/撤销/重做），失败时经剪贴板桥接兜底；
// contextmenu 在冒泡阶段为 DSH 未处理的右键操作提供编辑菜单。
window.__ModuleLoader__.load({
  // id 必须等于 package.json 的 name（节点侧以此作为图条目 id 与 URL 路径）
  id: "dsh-vscode-bridge",
  // factory 体在 materialize 阶段执行（shell 启动时为每个插件行触发）
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    /*__CORE_INLINE__*/
    // —— 验证标记：证明本 bundle 已在页面内 materialize 并执行（供 Task 0/9 回归用） ——
    window.__dshVscodeBridgeReady = true;
    console.log("[dsh-vscode-bridge] client.js executed");
    // —— 握手状态 ——
    let bridgeToken = ""; // 父页面下发的握手 token；未握手前为空，不激活任何拦截
    // 桥接包版本（与插件版本统一，随包发布；安装器按「版本不一致或 client.js 内容不一致」强制重装）
    const BRIDGE_VERSION = "0.5.5";
    let generation = "";
    let exactOpen = false;
    let openSequence = 0;
    const pendingOpens = new Map();

    function finishOpen(id, error) {
      if (!pendingOpens.has(id)) return;
      clearTimeout(pendingOpens.get(id));
      pendingOpens.delete(id);
      if (error) console.warn("[dsh-vscode-bridge] openFile", id, error);
    }

    function resetOpener() {
      exactOpen = false;
      for (const id of pendingOpens.keys()) finishOpen(id, "桥接已关闭");
    }

    const handledEvents = new WeakSet();
    function trustedActivation(event) {
      if (!(event instanceof Event) || event.isTrusted !== true || handledEvents.has(event)) return false;
      // 仅检查 instanceof 会放过只有 Event 原型、没有原生事件状态的对象。
      try { Event.prototype.composedPath.call(event); } catch { return false; }
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !event.target?.closest) return false;
      if ([event.target, event.currentTarget].some(el => el?.closest?.('[aria-haspopup]'))) return false;
      if (event.type === "click") return event.button === 0;
      return event.type === "keydown" && !event.repeat && !event.isComposing
        && (event.key === "Enter" || event.key === " ")
        && !!event.target.closest('button:not(:disabled), a[href], [role="button"], [role="link"], [tabindex]');
    }

    function provideOpener(ctx) {
      let active = true;
      const dispose = ctx.reflect.provide("dshLocalFileOpenerV1", {
        version: 1,
        tryOpen(input, event) {
          if (!active || !exactOpen || !bridgeToken || parent === window || parent.closed) return false;
          if (!trustedActivation(event)) return false;
          if (!validLocalRequest(input)) return false;
          const { path, kind, sessionId, line, endLine, column } = input;
          let cwd = input.cwd;
          if (cwd === undefined && !/^(?:\/|[a-z]:[\\/])/i.test(path)) {
            try {
              const targetSession = sessionId ?? resolveCurrentSessionId(ctx, lastSeenSessionId);
              cwd = resolveSessionCwd(ctx, targetSession);
              if (targetSession && !cwd) return false;
            } catch { return false; }
          }
          const request = { path, kind, sessionId, cwd, line, endLine, column };
          if (!validLocalRequest(request)) return false;
          const requestId = "open-" + (++openSequence);
          pendingOpens.set(requestId, setTimeout(() => finishOpen(requestId, "等待宿主回执超时"), 10000));
          try {
            parent.postMessage({ kind: "openFile", version: 2, generation, requestId, request }, "*");
          } catch (err) {
            finishOpen(requestId, err);
            return false;
          }
          handledEvents.add(event);
          // Enter 和空格默认还会触发一次 click。只有确认接管后才取消默认动作。
          if (event.type === "keydown") event.preventDefault();
          return true;
        },
      });
      return () => {
        active = false;
        return dispose();
      };
    }

    // —— 剪贴板写桥接：VS Code webview 对跨源 iframe 的 navigator.clipboard.writeText 有权限拦截 ——
    // 背景：即使 iframe 声明 allow="clipboard-write"，VS Code（Electron）仍会拒绝写入
    // （microsoft/vscode#182642），DSH 的 execCommand('copy') 回退在内嵌场景也不可靠。
    // 因此握手成功后接管 writeText：文本经父页面转发给扩展宿主，由 vscode.env.clipboard 写系统剪贴板。
    let copyRequestSeq = 0;
    const copyPending = new Map();

    function copyViaBridge(text) {
      return new Promise((resolve, reject) => {
        const requestId = "copy-" + (++copyRequestSeq) + "-" + Date.now();
        const timer = setTimeout(() => {
          copyPending.delete(requestId);
          reject(new Error("dsh-vscode-bridge copyText timeout"));
        }, 5000);
        copyPending.set(requestId, {
          resolve: (ok) => {
            clearTimeout(timer);
            if (ok) resolve(); else reject(new Error("dsh-vscode-bridge copyText failed"));
          },
        });
        parent.postMessage(buildCopyTextMessage(text, requestId), "*");
      });
    }

    const cleanups = new Set();
    function listen(target, type, handler, capture = false) {
      target.addEventListener(type, handler, capture);
      const remove = () => {
        target.removeEventListener(type, handler, capture);
        cleanups.delete(remove);
      };
      cleanups.add(remove);
      return remove;
    }

    function installClipboardBridge() {
      const clipboard = navigator.clipboard;
      if (!clipboard || typeof clipboard.writeText !== "function") return;
      const originalWriteText = clipboard.writeText;
      const descriptor = Object.getOwnPropertyDescriptor(clipboard, "writeText");
      const bridgedWriteText = function (text) {
        // 未握手（普通浏览器 / 桥接禁用）走原生 API；已握手走扩展宿主，绕开 VS Code 权限拦截。
        if (bridgeToken === "") return originalWriteText.call(clipboard, text);
        return copyViaBridge(String(text));
      };
      // 先 defineProperty（可覆盖 configurable 的实例自有属性），失败再退化为直接赋值。
      try {
        Object.defineProperty(clipboard, "writeText", { configurable: true, writable: true, value: bridgedWriteText });
      } catch {
        try {
          clipboard.writeText = bridgedWriteText;
        } catch {
          // 剪贴板对象完全不可改写时放弃接管：DSH 仍会走原生 API 与其 execCommand 回退。
        }
      }
      cleanups.add(() => {
        if (clipboard.writeText !== bridgedWriteText) return;
        if (descriptor) Object.defineProperty(clipboard, "writeText", descriptor);
        else delete clipboard.writeText;
      });
    }

    // —— 剪贴板读桥接：供 Cmd+V 粘贴兜底 ——
    // VS Code 对 iframe 内的 execCommand('paste') 不一定放行，因此扩展宿主直接读系统剪贴板
    // （vscode.env.clipboard.readText 无 webview 权限限制），把文本回传后插入焦点可编辑元素。
    let readRequestSeq = 0;
    const readPending = new Map();

    function readViaBridge() {
      return new Promise((resolve, reject) => {
        const requestId = "read-" + (++readRequestSeq) + "-" + Date.now();
        const timer = setTimeout(() => {
          readPending.delete(requestId);
          reject(new Error("dsh-vscode-bridge readText timeout"));
        }, 5000);
        readPending.set(requestId, {
          resolve: (ok, text) => {
            clearTimeout(timer);
            if (ok) resolve(text); else reject(new Error("dsh-vscode-bridge readText failed"));
          },
        });
        parent.postMessage(buildReadTextMessage(requestId), "*");
      });
    }

    // —— 标准编辑命令仿真（修复 VS Code 吞掉 iframe 内 Cmd+C/V/A/X/Z 的问题） ——
    // 原理：VS Code 只在顶层 webview 转发快捷键（setIgnoreMenuShortcuts + 命令回投），
    // 嵌套 iframe 收不到命令；但 iframe 内的 keydown 事件仍可达，于是这里捕获按键后
    // 自行调用 document.execCommand 模拟（Flutter DevTools 已在同类场景验证有效），
    // 失败时再用剪贴板桥接兜底，保证复制/粘贴在 macOS 上可用。

    // 读取当前选区文本（复制/剪切及右键菜单可用性判断用）。
    // 注意：Chromium 中 textarea/input 聚焦时的选区不体现在 window.getSelection()，
    // 因此除文档选区外，还要读聚焦可编辑元素内的选区，避免复制兜底/菜单置灰失效。
    function readSelectionText() {
      let text = "";
      try {
        const sel = window.getSelection();
        text = sel && sel.rangeCount ? sel.toString() : "";
      } catch {
        text = "";
      }
      if (text) return text;
      // 文档选区为空：尝试从聚焦的 textarea/input 读其内部选区
      try {
        const el = focusedEditable();
        if (el && typeof el.value === "string" && typeof el.selectionStart === "number") {
          text = el.value.slice(el.selectionStart, el.selectionEnd);
        }
      } catch {
        text = "";
      }
      return text;
    }

    // 执行页面级编辑命令；成功返回 true，失败（不支持/被拒）返回 false
    function tryExecCommand(cmd) {
      try {
        return document.execCommand(cmd);
      } catch {
        return false;
      }
    }

    // 当前焦点是否在可编辑元素（textarea / 可输入 input / contenteditable）
    function focusedEditable() {
      const el = document.activeElement;
      return isEditableElement(el) ? el : null;
    }

    // 用原生 setter 写入可编辑元素的值并触发 input 事件（兼容 React 受控组件，
    // 直接赋值 el.value 不会让 React onChange 感知状态变化）
    function writeEditableValue(el, value) {
      const proto =
        el.tagName === "TEXTAREA"
          ? HTMLTextAreaElement.prototype
          : el.tagName === "INPUT"
            ? HTMLInputElement.prototype
            : null;
      const setter = proto && Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) {
        setter.call(el, value);
      } else {
        el.value = value;
      }
      // 通知 React/原生监听器：input 事件会携带新值触发 onChange
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }

    // 把文本插入焦点可编辑元素（粘贴/剪切的兜底写入路径）
    function insertTextIntoFocused(el, text) {
      // contenteditable 用 execCommand 插入，自动处理光标/撤销栈
      if (isEditableElement(el) && el.isContentEditable) {
        try {
          document.execCommand("insertText", false, text);
          return true;
        } catch {
          return false;
        }
      }
      // textarea / input：手动替换选区并触发 input 事件
      try {
        const next = computeInsertedValue(el.value, el.selectionStart, el.selectionEnd, text);
        writeEditableValue(el, next);
        const pos = (el.selectionStart ?? 0) + text.length;
        try {
          el.setSelectionRange(pos, pos);
        } catch {
          // 非文本型元素可能不支持 setSelectionRange，忽略
        }
        return true;
      } catch {
        return false;
      }
    }

    // —— 下行：把已格式化的 @ 引用插入 DSH 输入框（资源管理器右键「添加到 DSH 对话」） ——
    // 引用文本由扩展侧按 DSH 的 @ 语法生成（文件夹带尾斜杠、含空白用成对引号）：
    // 这里只做写入，不再拼 '@' 前缀，避免两处各拼一半导致语法漂移。
    // 为什么从后往前找可编辑元素：DSH 的 composer 固定在页面底部，历史消息里可能还有别的
    // contenteditable；找不到时返回 false（由扩展提示用户），绝不静默失败。
    function insertMentions(mentions) {
      const editables = Array.from(document.querySelectorAll('textarea, [contenteditable="true"]'))
        .filter((el) => isEditableElement(el) && el.isConnected && el.getBoundingClientRect().height > 0);
      const el = editables[editables.length - 1];
      if (el === undefined) return false;
      try {
        el.focus();
      } catch {
        return false;
      }
      if (el.isContentEditable) {
        // 光标移到内容末尾：避免插进句中，或覆盖用户已选中的文本
        const range = document.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
        const sel = window.getSelection();
        if (sel !== null) {
          sel.removeAllRanges();
          sel.addRange(range);
        }
      }
      const text = mentions.join(' ') + ' ';
      return insertTextIntoFocused(el, text);
    }

    // —— 撤销/重做（Cmd/Ctrl+Z、Cmd+Shift+Z / Ctrl+Y） ——
    // 背景：VS Code 会吞掉 iframe 内快捷键（本桥接在 keydown 捕获阶段接管）；
    // 且 DSH 输入框为 React 受控组件，其「原生撤销栈」通常为空，document.execCommand('undo')
    // 会返回 false 且无效果（issue #6：macOS 无法 Cmd+Z 撤销）。因此握手后为每个可编辑元素
    // 维护手动撤销/重做栈：原生 execCommand 生效时优先用原生，失败时用手动栈兜底。
    const inputHistory = new Map(); // el -> { undo: string[], redo: string[], last: string, lastTs: number }
    const UNDO_GROUP_MS = 400; // 连续输入归组窗口：窗口内的输入合并为一条撤销记录
    const UNDO_MAX = 100; // 每元素撤销栈上限（防无限增长）
    let programmaticWrite = false; // 我们自己的 writeEditableValue 期间抑制输入历史跟踪

    // 跟踪可编辑元素的输入：beforeinput 在改动前触发，可拿到「改动前值」压入撤销栈
    function bindUndoTracking() {
      listen(document, "beforeinput", (e) => {
        if (bridgeToken === "" || programmaticWrite) return;
        const el = e.target;
        if (!isEditableElement(el) || typeof el.value !== "string") return;
        const now = Date.now();
        const rec = inputHistory.get(el);
        if (!rec) {
          // 首次输入：把「改动前值」（含空串）作为第一条撤销记录，保证能一步退回输入前
          inputHistory.set(el, { undo: [el.value], redo: [], last: el.value, lastTs: now });
          return;
        }
        if (now - rec.lastTs > UNDO_GROUP_MS) {
          rec.undo.push(rec.last);
          if (rec.undo.length > UNDO_MAX) rec.undo.shift();
          rec.redo.length = 0; // 新输入使重做历史失效
        }
        rec.lastTs = now;
      }, true);
      listen(document, "input", (e) => {
        if (bridgeToken === "" || programmaticWrite) return;
        const el = e.target;
        if (!isEditableElement(el) || typeof el.value !== "string") return;
        const rec = inputHistory.get(el);
        if (rec) rec.last = el.value;
        else inputHistory.set(el, { undo: [el.value], redo: [], last: el.value, lastTs: Date.now() });
      }, true);
    }

    // 清理已脱离文档的元素历史（防 Map 无限增长）
    function pruneInputHistory() {
      for (const [el] of inputHistory) {
        if (el.isConnected === false) inputHistory.delete(el);
      }
    }

    // 手动撤销：弹出撤销栈恢复值（原生 execCommand 失败时的兜底）
    function manualUndo() {
      const el = focusedEditable();
      if (!el || typeof el.value !== "string") return false;
      const rec = inputHistory.get(el);
      if (!rec || rec.undo.length === 0) return false;
      const prev = rec.undo.pop();
      rec.redo.push(el.value);
      programmaticWrite = true;
      try {
        writeEditableValue(el, prev);
      } finally {
        programmaticWrite = false;
      }
      rec.last = prev;
      pruneInputHistory();
      return true;
    }

    // 手动重做（Cmd+Shift+Z / Ctrl+Y 兜底）
    function manualRedo() {
      const el = focusedEditable();
      if (!el || typeof el.value !== "string") return false;
      const rec = inputHistory.get(el);
      if (!rec || rec.redo.length === 0) return false;
      const next = rec.redo.pop();
      rec.undo.push(el.value);
      programmaticWrite = true;
      try {
        writeEditableValue(el, next);
      } finally {
        programmaticWrite = false;
      }
      rec.last = next;
      pruneInputHistory();
      return true;
    }

    // 执行一条被仿真的编辑命令（异步，粘贴/复制兜底需要桥接往返）
    async function handleEditCommand(cmd) {
      switch (cmd) {
        case "copy": {
          // 优先 execCommand（立即且不移动选区）；失败则把选区文本经桥接写入系统剪贴板
          if (tryExecCommand("copy")) return;
          const text = readSelectionText();
          if (!text) return;
          try {
            await copyViaBridge(text);
          } catch {
            // 写剪贴板失败：静默放弃（与没有选区时按 Cmd+C 行为一致）
          }
          break;
        }
        case "cut": {
          if (tryExecCommand("cut")) return;
          const el = focusedEditable();
          if (!el) return;
          const text = readSelectionText();
          // 剪贴板内容取 textarea 选区（readSelectionText 的 window.getSelection 在
          // 输入框内可能读不到），因此优先直接从元素选区读值
          const elText =
            typeof el.value === "string" && typeof el.selectionStart === "number"
              ? el.value.slice(el.selectionStart, el.selectionEnd)
              : text;
          if (!elText) return;
          try {
            await copyViaBridge(elText);
          } catch {
            return;
          }
          // 删除选区并同步 React 状态
          insertTextIntoFocused(el, "");
          break;
        }
        case "paste": {
          // 优先 execCommand('paste')：成功后浏览器会自行派发 paste 事件，
          // DSH 的输入控件（含富文本/代码编辑器）能按原生逻辑处理
          if (tryExecCommand("paste")) return;
          // 兜底：经桥接读取系统剪贴板，手动写入焦点可编辑元素
          const el = focusedEditable();
          if (!el) return;
          let text = null;
          try {
            text = await readViaBridge();
          } catch {
            return;
          }
          if (typeof text !== "string" || text === "") return;
          insertTextIntoFocused(el, text);
          break;
        }
        case "selectAll":
          tryExecCommand("selectAll");
          break;
        case "undo":
          // 优先原生撤销（内容最完整）；React 受控输入框原生撤销栈为空时用手动栈兜底
          if (!tryExecCommand("undo")) manualUndo();
          break;
        case "redo":
          if (!tryExecCommand("redo")) manualRedo();
          break;
      }
    }

    // —— 自定义右键菜单（VS Code 不向 iframe 上层弹原生菜单，此处自绘） ——
    // 菜单样式采用中性深色（带阴影与圆角），在浅/深色主题下都清晰可辨。
    const MENU_CSS =
      "#dsh-bridge-menu{position:fixed;z-index:2147483647;min-width:160px;margin:0;padding:4px;" +
      "background:#2d2d30;color:#cccccc;border:1px solid #454545;border-radius:6px;" +
      "box-shadow:0 4px 16px rgba(0,0,0,.35);font:13px -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;" +
      "user-select:none;display:none;}" +
      "#dsh-bridge-menu button{display:block;width:100%;text-align:left;padding:5px 10px;" +
      "background:transparent;border:none;color:inherit;font:inherit;border-radius:4px;cursor:pointer;}" +
      "#dsh-bridge-menu button:hover:not(:disabled){background:#094771;color:#fff;}" +
      "#dsh-bridge-menu button:disabled{opacity:.38;cursor:default;}" +
      "#dsh-bridge-menu .dsh-bridge-sep{height:1px;background:#454545;margin:4px 8px;}" +
      "#dsh-bridge-menu .dsh-bridge-ok{color:#89d185;}" +
      "#dsh-bridge-menu button:focus{outline:none;}";
    let menuEl = null;
    let menuCopyBtn = null;
    let menuPasteBtn = null;
    let menuCutBtn = null;
    let menuUndoBtn = null;
    let menuRedoBtn = null;

    // 按当前焦点/选区状态刷新菜单项的可用性
    function updateMenuEnabled() {
      const editable = focusedEditable();
      const hasSelection = readSelectionText() !== "";
      menuCopyBtn.disabled = !hasSelection;
      menuCutBtn.disabled = !(editable && hasSelection);
      menuPasteBtn.disabled = !editable;
      menuUndoBtn.disabled = !editable;
      menuRedoBtn.disabled = !editable;
    }

    // 菜单项点击统一入口：隐藏菜单后执行对应编辑命令
    function menuAction(cmd) {
      hideMenu();
      void handleEditCommand(cmd);
    }

    // 懒创建菜单 DOM（首次右键时注入样式与按钮）
    function ensureMenu() {
      if (menuEl) return menuEl;
      const style = document.createElement("style");
      style.textContent = MENU_CSS;
      document.head.append(style);
      cleanups.add(() => {
        style.remove();
        menuEl?.remove();
        menuEl = menuCopyBtn = menuPasteBtn = menuCutBtn = menuUndoBtn = menuRedoBtn = null;
      });
      menuEl = document.createElement("div");
      menuEl.id = "dsh-bridge-menu";
      menuEl.setAttribute("role", "menu");
      const mkBtn = (label, cmd) => {
        const b = document.createElement("button");
        b.textContent = label;
        b.setAttribute("role", "menuitem");
        listen(b, "click", () => menuAction(cmd));
        return b;
      };
      const sep = () => {
        const s = document.createElement("div");
        s.className = "dsh-bridge-sep";
        return s;
      };
      // 复制/粘贴/剪切/全选 + 撤销/重做（按浏览器语言自动切换中/英文）
      const isZh = typeof navigator !== "undefined" && typeof navigator.language === "string" && navigator.language.toLowerCase().startsWith("zh");
      menuCopyBtn = mkBtn(isZh ? "复制" : "Copy", "copy");
      menuPasteBtn = mkBtn(isZh ? "粘贴" : "Paste", "paste");
      menuCutBtn = mkBtn(isZh ? "剪切" : "Cut", "cut");
      const menuSelectAllBtn = mkBtn(isZh ? "全选" : "Select All", "selectAll");
      menuUndoBtn = mkBtn(isZh ? "撤销" : "Undo", "undo");
      menuRedoBtn = mkBtn(isZh ? "重做" : "Redo", "redo");
      menuEl.append(menuCopyBtn, menuPasteBtn, menuCutBtn, menuSelectAllBtn, sep(), menuUndoBtn, menuRedoBtn);
      document.body.append(menuEl);
      // 菜单自身点击不冒泡到"关闭菜单"的全局监听
      listen(menuEl, "pointerdown", (e) => e.stopPropagation());
      return menuEl;
    }

    // 在指定视口坐标显示菜单（自动翻转避免溢出窗口）
    function showMenuAt(x, y) {
      const menu = ensureMenu();
      updateMenuEnabled();
      menu.style.display = "block";
      const rect = menu.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      let left = x;
      let top = y;
      if (left + rect.width > vw - 4) left = Math.max(4, vw - rect.width - 4);
      if (top + rect.height > vh - 4) top = Math.max(4, top - rect.height - 8);
      menu.style.left = left + "px";
      menu.style.top = top + "px";
    }

    // 隐藏自定义右键菜单
    function hideMenu() {
      if (menuEl) menuEl.style.display = "none";
    }

    // 把「在 VS Code 里打开文件」转发给扩展宿主：带上会话 cwd，
    // 相对路径才能按会话目录解析（issue #32）；取不到时退回工作区根兜底。
    // 取 cwd 只为「相对路径按会话目录解析」：DSH 页面结构变化时不能让整个点击变哑，
    // 因此取值包一层 try/catch，失败就按旧行为（不带 cwd）转发。
    function postPathMessage(filePath, build, sessionId) {
      let sessionCwd;
      let cwdMiss;
      // 优先用点击位置所在会话（ConversationContent 的 data-conversation-session，或调用方传入）；
      // 其次才从 DSH 的当前选中会话取；lastSeenSessionId 只由 prompt / summary 更新，切历史会话时可能为空/旧会话。
      const activeSessionId = typeof sessionId === "string" && sessionId !== ""
        ? sessionId
        : resolveCurrentSessionId(dshCtx, lastSeenSessionId);
      try {
        sessionCwd = resolveSessionCwd(dshCtx, activeSessionId);
        // 取不到时记录「卡在哪一步」：扩展侧的提示会把它一并显示出来，
        // 用户无需开 DevTools 就能反馈（no-ctx = cordis 未注入上下文）。
        if (sessionCwd === undefined) cwdMiss = cwdMissReason(dshCtx, activeSessionId);
      } catch (err) {
        cwdMiss = 'resolver-threw';
        console.log("[dsh-vscode-bridge] resolveSessionCwd failed; open without cwd", err);
      }
      if (sessionCwd === undefined) {
        console.log("[dsh-vscode-bridge] openFile without session cwd:", cwdMiss);
      }
      const message = build(filePath, sessionCwd, cwdMiss);
      if (generation) message.generation = generation;
      parent.postMessage(message, "*");
    }

    function postOpenFile(filePath, sessionId) {
      postPathMessage(filePath, buildOpenFileMessage, sessionId);
    }

    function postOpenDiff(filePath, sessionId) {
      postPathMessage(filePath, buildOpenDiffMessage, sessionId);
    }

    /** 带上 DSH 的 turn 快照比较（{before, after, hunks, coarse}）与轮次坐标一起转发 */
    function postOpenDiffWith(filePath, diff, snapshot, sessionId) {
      postPathMessage(filePath, (path, cwd, missReason) => buildOpenDiffMessage(path, cwd, missReason, diff, snapshot), sessionId);
    }

    /**
     * 点击目标所在会话的 id（DSH ConversationContent 容器上的 data-conversation-session）。
     * 切到另一个文件夹的历史会话时，桥接的 lastSeenSessionId / uiWorkspace.selection 可能还没跟上，
     * DOM 上的会话归属是最直接的依据；取不到返回 undefined（调用方继续退回其他来源）。
     */
    function readConversationSession(target) {
      try {
        if (typeof target.closest !== "function") return undefined;
        const node = target.closest("[data-conversation-session]");
        if (node === null || node === undefined || typeof node.getAttribute !== "function") return undefined;
        const raw = node.getAttribute("data-conversation-session");
        return typeof raw === "string" && raw !== "" ? raw : undefined;
      } catch {
        return undefined;
      }
    }

    /** 点击目标的会话 id：优先 DOM 上的会话归属，其次当前选中会话，最后 lastSeenSessionId */
    function clickSessionId(target) {
      return readConversationSession(target) || resolveCurrentSessionId(dshCtx, lastSeenSessionId) || "";
    }

    /**
     * 对话图片：把 <img> 的 src（历史图片是 blob: URL，上传预览也可能是 blob:/data: URL）
     * 读成 data URL 发给父页面，由扩展写到磁盘并在 VS Code 图片预览里打开。
     * blob: 只有 iframe 自己读得到（扩展宿主拿不到浏览器 blob），所以必须在这里 fetch。
     */
    async function postImageToVscode(img, button) {
      const epoch = generation;
      let alt = "";
      try {
        alt = (img.getAttribute && img.getAttribute("alt")) || (button && button.getAttribute && button.getAttribute("aria-label")) || "";
      } catch {
        alt = "";
      }
      try {
        const raw = img.currentSrc || img.src || (img.getAttribute ? img.getAttribute("src") : "") || "";
        if (typeof raw !== "string" || raw === "") throw new Error("image src unavailable");
        let dataUrl = raw;
        if (!raw.startsWith("data:")) {
          // 用 window.fetch：它已被拦截器包装，会放行非 prompt RPC 的 URL；测试桩也挂在 window.fetch 上
          const res = await window.fetch(raw, { credentials: "include" });
          if (!res || !res.ok) throw new Error("HTTP " + (res ? res.status : "error"));
          const blob = await res.blob();
          dataUrl = await blobToDataUrl(blob);
        }
        if (!bridgeToken || generation !== epoch) return;
        parent.postMessage({ kind: "openImage", ...(epoch ? { generation: epoch } : {}), dataUrl, alt: String(alt || "") }, "*");
      } catch (err) {
        if (!bridgeToken || generation !== epoch) return;
        parent.postMessage({ kind: "imageOpenFailed", ...(epoch ? { generation: epoch } : {}), message: String(err && err.message ? err.message : err) }, "*");
      }
    }

    /** Blob → data URL（用 arrayBuffer + btoa：Node 测试沙箱没有 FileReader） */
    async function blobToDataUrl(blob) {
      const buf = new Uint8Array(await blob.arrayBuffer());
      let binary = "";
      const chunk = 0x8000;
      for (let i = 0; i < buf.length; i += chunk) {
        binary += String.fromCharCode.apply(null, buf.subarray(i, i + chunk));
      }
      const mime = (blob && typeof blob.type === "string" && blob.type) || "application/octet-stream";
      return "data:" + mime + ";base64," + btoa(binary);
    }

    /** 点击目标所在的会话轮次（DSH ChatNodeSeat 上的 data-chat-turn，或 turn tail 的 data-turn-tail）；取不到返回 undefined */
    function readChatTurn(target) {
      try {
        if (typeof target.closest !== "function") return undefined;
        const node = target.closest("[data-chat-turn]") || target.closest("[data-turn-tail]");
        if (node === null || node === undefined || typeof node.getAttribute !== "function") return undefined;
        const raw = node.getAttribute("data-chat-turn") || node.getAttribute("data-turn-tail");
        if (typeof raw !== "string" || !/^\d+$/.test(raw)) return undefined;
        const turn = Number(raw);
        return Number.isInteger(turn) ? turn : undefined;
      } catch {
        return undefined;
      }
    }

    // 按 id 取元素（ChangedFiles 卡片的文件绝对路径放在 aria-describedby 指向的 span 里）；
    // 老测试桩可能没有 getElementById，缺了就当取不到，不能因此让点击变哑。
    function elementById(id) {
      if (typeof document.getElementById !== "function") return null;
      return document.getElementById(id);
    }

    // —— DOM 拦截：外链与文件入口（markdown 文件名 / produced 芯片 / present 卡片 / 本轮改动卡片）点击 → postMessage 转发给父页面（扩展） ——
    function bindLinkInterception() {
      listen(document, "click", (e) => {
        if (bridgeToken === "") return; // 未握手（普通浏览器打开）不激活
        const target = e.target;
        if (!target || typeof target.closest !== "function") return;
        // 外链：DSH 前端给 http(s) 链接挂了 target="_blank"，但 mailto:/tel: 等就是普通 <a href>，
        // 点击会让 iframe 自己导航；VS Code 无法处理外部协议 → 空白页（issue：点邮箱后界面空白）。
        // 因此统一拦截：白名单协议转发给扩展打开，其余显式协议只阻止导航。
        const anchor = target.closest("a");
        if (anchor) {
          // DSH 下载原件时会点击临时链接。仅放行同源 Blob 下载，仍拦截普通导航。
          if (anchor.protocol === "blob:" && anchor.hasAttribute("download") &&
              anchor.origin !== "null" && anchor.origin === window.location.origin) return;
          const action = anchorClickAction(anchor.href);
          if (action === "open") {
            e.preventDefault();
            e.stopPropagation();
            const message = buildOpenExternalMessage(anchor.href);
            if (generation) message.generation = generation;
            parent.postMessage(message, "*");
            return;
          }
          if (action === "block") {
            // 未列入白名单的显式协议：禁止 iframe 导航，避免整片空白
            e.preventDefault();
            e.stopPropagation();
            return;
          }
        }
        // 对话里的图片有两类按钮：
        //  1) 附件 / 历史消息图片：MessageImage 缩略图按钮（button[data-variant="single|tile|thumbnail"]）；
        //  2) Markdown 正文里的图片（含助手回复里的截图）：button[class*="imageButton"]（DSH render.tsx 的 LoadedMarkdownImage）。
        // 两类点击都会在 iframe 内打开 ImageLightbox 最大化；但 iframe 被面板锁得很小时看不清。
        // 改为读出图片字节转成 data URL 发给扩展，在 VS Code 里用图片预览打开（大图、可缩放）。
        const imageBtn = target.closest("button[data-variant], button[class*='imageButton']");
        if (imageBtn !== null && imageBtn !== undefined) {
          const variant = typeof imageBtn.getAttribute === "function" ? imageBtn.getAttribute("data-variant") : "";
          const cls = typeof imageBtn.className === "string"
            ? imageBtn.className
            : (typeof imageBtn.getAttribute === "function" ? (imageBtn.getAttribute("class") || "") : "");
          const isMessageImage = variant === "single" || variant === "tile" || variant === "thumbnail";
          const isMarkdownImage = cls.includes("imageButton");
          const img = typeof imageBtn.querySelector === "function" ? imageBtn.querySelector("img") : null;
          if ((isMessageImage || isMarkdownImage) && img !== null && img !== undefined) {
            e.preventDefault();
            e.stopPropagation();
            void postImageToVscode(img, imageBtn);
            return;
          }
        }
        // 文件入口按钮：markdown 文件名（CSS Module 哈希类名）/ produced 芯片 / present 卡片
        // 统一走 FILE_ENTRY_SELECTOR + resolveFileEntryPath（替代原先恒不命中的
        // classList.contains('fileMention')，见 issue #22）。
        const btn = target.closest(FILE_ENTRY_SELECTOR);
        if (btn) {
          const path = resolveFileEntryPath(btn);
          if (path !== null && path !== "") {
            e.preventDefault();
            e.stopPropagation();
            // 工具行（write / edit / apply_patch）里的文件链接：打开 VS Code diff（基线 git HEAD），
            // 与「本轮改动」卡片一致；read / search 等只读工具保持「直接打开文件」。
            const toolRow = target.closest("[data-tool]");
            const toolName = toolRow !== null && toolRow !== undefined && typeof toolRow.getAttribute === "function"
              ? toolRow.getAttribute("data-tool")
              : "";
            const messageSessionId = clickSessionId(target);
            if (isFileMutationTool(toolName)) void openChangedEntry(path, readChatTurn(target), messageSessionId);
            else postOpenFile(path, messageSessionId);
            return;
          }
        }
        // 「本轮改动」卡片（ChangedFiles，标题形如 “Edited N files”）：DSH 点行/单文件卡头会打开
        // 它自己的右侧 review 面板；在 VS Code 里改为用 VS Code 的 diff 编辑器打开该文件
        // （基线为 git HEAD；非 git 工作区由扩展侧回退成直接打开文件）。
        // 多文件卡头没有 aria-describedby（打开的是整轮 review，不是单个文件），保持 DSH 行为。
        const changedBtn = target.closest("[data-changed-files] button");
        if (changedBtn) {
          const changedPath = resolveChangedFilePath(changedBtn, elementById);
          if (changedPath !== null && changedPath !== "") {
            e.preventDefault();
            e.stopPropagation();
            const messageSessionId = clickSessionId(target);
            void openChangedEntry(changedPath, readChatTurn(target), messageSessionId);
            return;
          }
        }
      }, true); // 捕获阶段：先于 DSH 自身处理器
    }

    // —— keydown 拦截：仿真标准编辑快捷键（VS Code 吞掉 Cmd+C/V/A/X/Z 的修复） ——
    function onKeyDown(e) {
      // Esc 仅用于收起自定义右键菜单，任何状态下都响应
      if (e.key === "Escape") {
        hideMenu();
        // 不 preventDefault：把 Esc 继续交给 DSH 页面自身处理（如关闭弹窗）
        return;
      }
      if (bridgeToken === "") return; // 未握手（普通浏览器）不干涉原生行为
      const cmd = getShortcutCommand(e);
      if (!cmd) return;
      // 捕获阶段拦截：阻止事件继续传播，避免 DSH 自身处理器或 VS Code 二次处理产生冲突
      e.preventDefault();
      e.stopPropagation();
      hideMenu();
      void handleEditCommand(cmd);
    }

    // DSH 的图片、文件等菜单先处理事件，编辑菜单只在冒泡到 window 后兜底。
    function onContextMenu(e) {
      if (bridgeToken === "" || e.defaultPrevented) return;
      e.preventDefault();
      e.stopPropagation();
      showMenuAt(e.clientX, e.clientY);
    }

    // —— 接收父页面消息：握手 + 剪贴板回执 ——
    function fromPanel(e) {
      if (e.source !== parent || parent === window || !e.origin || e.origin === "null") return false;
      // 即使来源策略隐藏了 URL，Chromium 仍提供直接父页面的来源。
      const ancestor = window.location.ancestorOrigins?.[0] || document.referrer;
      if (!ancestor) return false;
      try {
        const url = new URL(ancestor);
        if (url.protocol === "vscode-webview:") return !!url.host && e.origin === "vscode-webview://" + url.host;
        return url.protocol === "https:" && url.hostname.endsWith(".vscode-cdn.net") && e.origin === url.origin;
      } catch { return false; }
    }
    function onParentMessage(e) {
      if (!fromPanel(e)) return;
      const d = e.data;
      if (!d || typeof d !== "object") return;
      // 握手：父页面下发 { kind: 'bridgeHello', token }，校验非空后回执 bridgeAck
      if (d.kind === "bridgeHello" && typeof d.token === "string" && d.token !== "") {
        const next = typeof d.generation === "string" ? d.generation : "";
        if (generation !== next || bridgeToken !== d.token || d.exactOpenFile !== 1) resetOpener();
        generation = next;
        bridgeToken = d.token;
        imageFallbackEnabled = d.imageFallback === true; // v0.3.0：非视觉模型图片降级开关（随 hello 下发）
        // v0.5.1：新开编辑区标签页时绑定 VS Code 工作区（恢复的标签页不会带 bootstrapWorkspace=true）。
        // hello 每 250ms 重发一次，同 token 和根复用在途操作。
        // Reload Window 恢复：hello 带 restoreSessionId 时优先恢复该会话，不再请求工作区空白会话。
        if (typeof d.restoreSessionId === "string" && d.restoreSessionId !== "") {
          workspaceBootstrap = null;
          noteRestoreSession(d);
        } else {
          noteWorkspaceBootstrap(d);
        }
        startActiveSessionPoll();
        // 诊断日志：页面可据此确认握手成功与降级开关状态（排查“图片上传不生效”用）
        console.log("[dsh-vscode-bridge] handshake ok, v" + BRIDGE_VERSION + ", imageFallback=" + imageFallbackEnabled);
        // 附件图片捕获已由工厂期常驻绑定（bindImageCapture），此处仅刷新开关即可生效
        const ack = buildSyncWorkspaceAck(true, undefined, BRIDGE_VERSION);
        if (generation) ack.generation = generation;
        parent.postMessage(ack, "*");
        exactOpen = !!generation && d.exactOpenFile === 1;
        // 焦点环：握手后补报一次当前焦点状态（异步，不改变 bridgeAck 的同步时序）
        setTimeout(() => {
          try {
            notifyIframeFocus(currentIframeHasFocus());
          } catch {
            /* 忽略 */
          }
        }, 0);
        return;
      }
      if (d.kind === "openFileAck" && d.generation === generation && typeof d.ok === "boolean") {
        finishOpen(d.requestId, d.ok ? null : d.error || "宿主拒绝打开");
        return;
      }
      // 下行：把引用文本插入输入框（编辑器右键「添加到对话」）。无论成败都回执，
      // 扩展据此决定提示「已添加」还是「面板未就绪 / 找不到输入框」。
      // 兼容两种字段：mentions（v0.5.1，已含 @ 与引号/尾斜杠）优先；paths（v0.5.0 旧扩展，
      // 这里补回 @ 前缀）。同一个 DSH profile 可能被新旧两个 VS Code 窗口共用，桥接要都认。
      if (d.kind === 'insertMentions' && (Array.isArray(d.mentions) || Array.isArray(d.paths))) {
        const raw = Array.isArray(d.mentions) ? d.mentions : d.paths.map((p) => '@' + p);
        const mentions = raw.filter((m) => typeof m === 'string' && m.length > 0).slice(0, 20);
        let ok = false;
        try {
          ok = insertMentions(mentions);
        } catch (err) {
          console.warn('[dsh-vscode-bridge] insertMentions failed', err);
        }
        parent.postMessage({ kind: 'insertMentionsAck', ok }, '*');
        return;
      }
      // 剪贴板写回执：resolve / reject 对应的 writeText Promise
      if (d.kind === "copyTextAck" && typeof d.requestId === "string" && typeof d.ok === "boolean") {
        const pending = copyPending.get(d.requestId);
        if (pending) {
          copyPending.delete(d.requestId);
          pending.resolve(d.ok);
        }
        return;
      }
      // 剪贴板读回执：resolve / reject 对应的 readText Promise
      if (d.kind === "readTextAck" && typeof d.requestId === "string" && typeof d.ok === "boolean") {
        const pending = readPending.get(d.requestId);
        if (pending) {
          readPending.delete(d.requestId);
          pending.resolve(d.ok, d.ok && typeof d.text === "string" ? d.text : "");
        }
        return;
      }
      // 「本轮改动」清单缓存回执：resolve 等待中的 summary 读取（无缓存时 payload 缺省）
      if (d.kind === "cacheSummaryAck" && typeof d.requestId === "string") {
        const pending = summaryCachePending.get(d.requestId);
        if (pending) {
          summaryCachePending.delete(d.requestId);
          pending(d.payload === undefined ? null : d.payload);
        }
        return;
      }
      // 全文快照保存完成回执：记住已存快照的下标，之后点击走快路径（不再向 Host 取 diff）
      if (d.kind === "snapshotTurnAck" && typeof d.sessionId === "string" && Number.isInteger(d.seq) && Array.isArray(d.indices)) {
        noteSnapshotIndices(d.sessionId, d.seq, d.indices);
        return;
      }
      // 全文快照下标查询回执
      if (d.kind === "snapshotStateAck" && typeof d.requestId === "string") {
        const timer = snapshotQueryTimers.get(d.requestId);
        if (timer !== undefined) {
          clearTimeout(timer);
          snapshotQueryTimers.delete(d.requestId);
        }
        if (typeof d.sessionId === "string" && Number.isInteger(d.seq) && Array.isArray(d.indices)) {
          noteSnapshotIndices(d.sessionId, d.seq, d.indices);
          wakeSnapshotStateWaiters(d.sessionId, d.seq);
        }
        return;
      }
    }


    // —— v0.3.0 图片自由上传：捕获图片字节 + 发送被拒(模型无视觉)自动降级为路径转发 ——
    // 全程仅在该标识为 true（父页面握手时随 bridgeHello 下发 dsh.image.fallback=true）时生效；
    // 未握手或降级关闭时，本段落不改变任何原生行为（与 v0.2.4 保持一致）。
    let imageFallbackEnabled = false; // 是否允许非视觉模型图片降级
    const imageCache = new Map(); // key(imageCacheKey) -> { name, b64, mime }（当前待用的捕获，用后即消费移除）
    let fallbackResendInFlight = false; // 幂等：一个被拒只触发一次重发
    let lastSeenSessionId = ""; // 最近一次对话(session) id，用于会话切换时判定上一对话终止
    let imgNameSeq = 0; // 图片文件名全局递增序号：保证同一毫秒内落盘的多批图片也不重名（防覆盖）

    // —— 临时图片「模型看完即删」生命周期 ——
    // 模型在回合内通过图像工具按路径读取文件，文件必须存活到读取完成。因此每条消息的
    // 临时图按「批次」管理：① 同会话发出下一条消息时删除**更早的批次**（保留最新一批——
    //    queue 模式下最新批可能仍在被读取，见 code review）；② 若不再发消息，TTL 兜底自动删
    //    （默认 5 分钟，测试可经 window.__dshBridgeImageTtlMs 覆盖）：模型读取通常在数秒内完成，
    //    5 分钟足以覆盖长回合，同时避免长任务期间图片被提前删除；
    // ③ 会话新建/删除/切换、页面卸载、扩展停用、手动命令等既有触发全部保留（全删）。
    const IMAGE_TTL_MS =
      typeof window.__dshBridgeImageTtlMs === "number" && window.__dshBridgeImageTtlMs > 0
        ? window.__dshBridgeImageTtlMs
        : 300000;
    const pendingBatches = []; // { paths: string[], timer }：已落盘、尚未删除的临时图批次

    // 删除一个批次：从待删表移除（幂等）、清定时器、向扩展宿主发 deleteImages 并从落盘表摘除
    function deleteBatch(batch) {
      const idx = pendingBatches.indexOf(batch);
      if (idx < 0) return;
      pendingBatches.splice(idx, 1);
      if (batch.timer) { clearTimeout(batch.timer); batch.timer = null; }
      if (batch.paths.length === 0) return;
      parent.postMessage(buildDeleteImagesRequest("imgused-" + Date.now(), batch.paths), "*");
      console.log("[dsh-vscode-bridge] image fallback: 临时图片已用完，删除 " + batch.paths.length + " 张: " + batch.paths.join(", "));
    }

    // 立即删除全部待删批次（会话结束/页面卸载/扩展停用等场景）
    function flushAllBatches(reason) {
      if (pendingBatches.length === 0) return;
      const count = pendingBatches.reduce((n, b) => n + b.paths.length, 0);
      for (const batch of [...pendingBatches]) deleteBatch(batch);
      console.log("[dsh-vscode-bridge] image fallback: " + reason + "，立即删除已用完的临时图片 " + count + " 张");
    }

    // 下一条消息发出时：只删除「更早的批次」，保留最新一批。
    // 背景（code review）：DSH ≥0.1.2 的 queue 模式允许模型仍在跑时继续发消息，若「发下一条
    // 就全删」，可能删掉模型尚未读取的图片。串行场景下最新批即上一条消息的图（多半已读完），
    // 但它同时是「可能正在被读」的那批，故一律保留，交由 TTL 兜底清理。
    function flushBatchesExceptLatest(reason) {
      if (pendingBatches.length <= 1) return;
      const latest = pendingBatches[pendingBatches.length - 1];
      const older = pendingBatches.filter((b) => b !== latest);
      const count = older.reduce((n, b) => n + b.paths.length, 0);
      for (const batch of older) deleteBatch(batch);
      console.log("[dsh-vscode-bridge] image fallback: " + reason + "，删除更早的临时图片 " + count + " 张（保留最新一批，TTL 兜底）");
    }

    // 消费本条消息匹配到的缓存条目（成功路径与降级路径共用；返回被消费的条目数组）
    function consumeCapturedImages(content) {
      const used = matchCapturedImages(content, Array.from(imageCache.entries()).map(([key, v]) => ({ key, ...v })));
      for (const entry of used) {
        if (entry && typeof entry.key === "string") imageCache.delete(entry.key);
      }
      return used;
    }

    // 对话终止（新建/删除/切换会话）→ 立即删除已落盘临时图片并清偿缓存。
    // clearCaptures=true 仅用于明确的「新建/删除会话」：此刻尚未进入新会话的输入，
    // 缓存的旧字节不会再被使用；会话切换(仅 prompt 观测)不清 imageCache，
    // 避免误删当前消息刚捕获、正要用于降级的图片。
    function handleConversationEnd(reason, clearCaptures) {
      flushAllBatches("会话" + reason);
      if (clearCaptures && imageCache.size > 0) imageCache.clear();
    }

    // 字节数组 → base64（页面内 btoa 可用；仅用于桥接通道传输，不影响 DSH 原生附件）
    function bytesToBase64(bytes) {
      let bin = "";
      for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      return btoa(bin);
    }

    // 附件捕获入口：图片类型 + 有指纹 + 未缓存，才把字节缓存起来
    function captureImageFile(file) {
      if (!imageFallbackEnabled) return; // 降级关闭不捕获
      if (!file || typeof file.arrayBuffer !== "function") return;
      if (typeof file.type !== "string" || !file.type.toLowerCase().startsWith("image/")) return;
      const key = imageCacheKey(file);
      if (!key || imageCache.has(key)) return; // 同指纹去重
      file.arrayBuffer()
        .then((buf) => { if (imageCache.has(key)) return; imageCache.set(key, { name: file.name, b64: bytesToBase64(new Uint8Array(buf)), mime: file.type }); })
        .catch(() => {});
    }

    // DOM 附件捕获：change(文件选择)/drop(拖拽)/paste(粘贴) 三路，捕获阶段先于 DSH 处理器
    // 注：本函数在握手成功时由 hello 分支调用（绑定一次即常驻，内部用开关过滤）
    function bindImageCapture() {
      listen(document, "change", (e) => {
        const t = e.target;
        if (t && t.files) { for (const f of Array.from(t.files)) captureImageFile(f); }
      }, true);
      listen(document, "drop", (e) => {
        if (e.dataTransfer && e.dataTransfer.files) { for (const f of Array.from(e.dataTransfer.files)) captureImageFile(f); }
      }, true);
      listen(document, "paste", (e) => {
        if (e.clipboardData && e.clipboardData.items) {
          for (const it of Array.from(e.clipboardData.items)) {
            if (it.kind === "file") { const f = it.getAsFile(); if (f) captureImageFile(f); }
          }
        }
      }, true);
    }

    // 经桥接把一张图片落盘到扩展宿主侧（工作区根），成功返回绝对路径，失败/超时返回 null
    function saveImageViaBridge(b64, name, requestId) {
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          remove();
          resolve(null);
        }, 5000);
        function onAck(e) {
          if (!fromPanel(e)) return;
          const parsed = parseSaveImageAck(e.data, requestId);
          if (!parsed) return;
          clearTimeout(timer);
          remove();
          resolve(parsed.ok && parsed.path ? parsed.path : null);
        }
        const remove = listen(window, "message", onAck);
        parent.postMessage(buildSaveImageRequest(requestId, name, b64, undefined), "*");
      });
    }

    // 图片被拒后：只把「本条消息实际包含的图片」（按消息顺序）落盘并组装
    // 「原文 + 图片一/二…：路径」内容 → 以新 rpcId 重发 → 用后从缓存消费移除。
    // 返回重发响应（调用方据此认为发送成功，DSH 不再弹"不支持图像输入"报错）；
    // 任何一步失败或无法落盘时返回 null（调用方回退原生被拒响应，绝不吞用户消息）。
    async function handlePromptImageRejected(parsed, url, init, origFetch) {
      try {
        // 两代线格式统一解包（≤0.1.1 payload.content；≥0.1.2 payload.args.request.content）
        const payload = unwrapRpcRequest(parsed);
        // 按消息内的顺序把图片块映射到已捕获缓存（匹配 name/data），只取本条消息实际用到的图片
        const used = matchCapturedImages(payload.content,
          Array.from(imageCache.entries()).map(([key, v]) => ({ key, ...v })));
        const pointerLines = [];
        const savedPaths = [];
        for (let i = 0; i < used.length; i++) {
          const entry = used[i];
          const ext = "." + (entry.mime ? entry.mime.split("/")[1].toLowerCase() : "png");
          const name = imageCacheFilename(String(Date.now()) + "-" + (imgNameSeq++), i, ext);
          if (!name) continue; // 扩展名不在白名单：跳过该张
          const p = await saveImageViaBridge(entry.b64, name, "img-" + Date.now() + "-" + i);
          if (p) { savedPaths.push(p); pointerLines.push(buildImagePointerLine(p, i + 1)); }
        }
        if (savedPaths.length === 0) {
          console.warn("[dsh-vscode-bridge] image fallback: 没有可落盘的图片缓存（未打开工作区?），保持原生报错");
          return null; // 无可用落盘：不作降级
        }
        const content = buildTextOnlyContent(payload.content, pointerLines);
        const resendBody = buildTextResendRequest(parsed, content);
        // 重发时剥离原请求的 signal：避免复用可能已中止/中止中的 AbortSignal 导致重发被中途取消
        const { signal: _signal, ...initNoSignal } = init || {};
        const resp = await origFetch(url, { ...initNoSignal, body: JSON.stringify(resendBody) });
        // 消费：**重发成功拿到响应后**才从缓存移除本条消息用到的图片——若重发抛错（网络异常），
        // 缓存保留，用户重试仍可降级（先删后发会因缓存已空而彻底降级失败）。
        for (const entry of used) {
          if (entry && typeof entry.key === "string") imageCache.delete(entry.key);
        }
        // 登记本批临时图：模型在回合内读取；下一条消息发出时删除更早批次（保留最新批），TTL 兜底自动删
        const batch = { paths: savedPaths.slice(), timer: null };
        batch.timer = setTimeout(() => deleteBatch(batch), IMAGE_TTL_MS);
        pendingBatches.push(batch);
        console.log("[dsh-vscode-bridge] image fallback: 已把图片改为地址随消息重发（" + savedPaths.length + " 张）: " + savedPaths.join(", ") + "（模型读完后即删）");
        return resp;
      } catch (err) {
        // 降级全程失败：返回 null，由调用方回退原生被拒响应（绝不吞用户消息）
        console.error("[dsh-vscode-bridge] image fallback failed:", err);
        return null;
      } finally {
        fallbackResendInFlight = false;
      }
    }

    // —— 「本轮改动」卡片持久化 ——
    // 卡片清单来自 GET api/changes.summary，由 Host 用「内存记录 + tmpdir 快照」按需服务，
    // 进程重启 / Session 释放后一律 404（DSH 官方设计），于是卡片在下次打开会话时消失。
    // 在 VS Code 面板里由扩展宿主（globalState）保留成功响应：重启后同一坐标 404 时回放缓存，
    // 卡片就能像 Copilot 的历史改动一样保留。只是清单（文件/行数），不缓存 diff 内容。
    const summaryCachePending = new Map(); // requestId -> resolve(payload|null)
    let summaryCacheCounter = 0;
    // 最近拿到的 summary 清单（内存，只服务当前页面）：点击时用来定位文件 index，
    // 再向 Host 取 DSH 的 turn 快照 diff（/api/changes.diff），把「本轮改了什么」原样搬进 VS Code。
    // 0.3.0 起 summary 还带 cwd / turn；turn 用于按点击所在的会话轮次精确定位。
    const recentSummaries = new Map(); // sessionId -> [{ seq, turn, cwd, files }]（最新在前，最多 20 条）
    const MAX_RECENT_SUMMARIES = 20;
    const MAX_TURN_DIFF_LINES = 20000;
    // 一轮改动最多预取多少个文件的 diff 用于全文快照（避免超大回合一次打 500 个请求）
    const MAX_SNAPSHOT_FILES = 100;
    // 一轮快照所有 hunk 的总行数上限（超大回合直接少采，避免消息体积失控）
    const MAX_SNAPSHOT_LINES = 100000;
    // 本页面里已经为哪些轮次发起过快照采集（避免重复抓 diff）
    const snapshotCaptureStarted = new Set();
    // 扩展侧已确认存在全文快照的文件坐标（sessionId:seq:index）：点击时走快路径，
    // 不再向 DSH Host 请求 /api/changes.diff（Host 按需计算 diff，往返通常要几百毫秒）。
    const snapshotKnown = new Set();
    const snapshotQueryTimers = new Map();
    // "sessionId:seq" → Set<finish>：等扩展回执「这一轮哪些文件已有快照」后再决定抓不抓 diff
    const snapshotStateWaiters = new Map();
    let snapshotQueryCounter = 0;

    function snapshotKey(sessionId, seq, index) {
      return sessionId + ":" + seq + ":" + index;
    }

    /** 记录扩展确认存在的快照下标（来自 snapshotTurnAck / snapshotStateAck） */
    function noteSnapshotIndices(sessionId, seq, indices) {
      if (typeof sessionId !== "string" || sessionId === "" || !Number.isInteger(seq) || !Array.isArray(indices)) return;
      for (const index of indices) {
        if (Number.isInteger(index) && index >= 0) snapshotKnown.add(snapshotKey(sessionId, seq, index));
      }
    }

    function isSnapshotKnown(ref) {
      return ref !== null && ref !== undefined && snapshotKnown.has(snapshotKey(ref.sessionId, ref.seq, ref.index));
    }

    /** 扩展回执到了：唤醒等这个 (sessionId, seq) 的查询方（先 noteSnapshotIndices 再唤醒） */
    function wakeSnapshotStateWaiters(sessionId, seq) {
      const set = snapshotStateWaiters.get(sessionId + ":" + seq);
      if (set === undefined) return;
      snapshotStateWaiters.delete(sessionId + ":" + seq);
      for (const wake of [...set]) {
        try { wake(); } catch { /* 忽略 */ }
      }
    }

    /**
     * 问扩展：这一轮哪些文件下标已经有持久化全文快照。
     * 返回的 Promise 在收到回执或 3 秒超时后 resolve（失败无害：调用方按旧行为走慢路径）。
     */
    function querySnapshotState(sessionId, seq, fileCount) {
      if (typeof sessionId !== "string" || sessionId === "" || !Number.isInteger(seq)) return Promise.resolve();
      return new Promise((resolve) => {
        const requestId = "snapq-" + (++snapshotQueryCounter) + "-" + Date.now();
        const waiterKey = sessionId + ":" + seq;
        let settled = false;
        let timer;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const set = snapshotStateWaiters.get(waiterKey);
          if (set !== undefined) {
            set.delete(finish);
            if (set.size === 0) snapshotStateWaiters.delete(waiterKey);
          }
          resolve();
        };
        let set = snapshotStateWaiters.get(waiterKey);
        if (set === undefined) {
          set = new Set();
          snapshotStateWaiters.set(waiterKey, set);
        }
        set.add(finish);
        timer = setTimeout(() => {
          snapshotQueryTimers.delete(requestId);
          finish();
        }, 3000);
        snapshotQueryTimers.set(requestId, timer);
        try {
          parent.postMessage({
            kind: "snapshotStateQuery",
            requestId,
            sessionId,
            seq,
            ...(Number.isInteger(fileCount) && fileCount > 0 ? { fileCount } : {}),
          }, "*");
        } catch {
          snapshotQueryTimers.delete(requestId);
          finish();
        }
      });
    }

    /** 只认 GET api/changes.summary?sessionId=…&seq=…，返回缓存键与坐标 */
    function changesSummaryCoords(input) {
      let url;
      try {
        url = new URL(resolveFetchUrl(input), window.location.href);
      } catch {
        return null;
      }
      if (!url.pathname.endsWith("/api/changes.summary")) return null;
      const sessionId = url.searchParams.get("sessionId") || "";
      const seq = url.searchParams.get("seq") || "";
      if (sessionId === "" || !/^\d+$/.test(seq)) return null;
      return { key: sessionId + ":" + seq, sessionId, seq: Number(seq) };
    }

    /** 记住一份成功拿到的清单（内存，仅当前页面用） */
    function rememberChangesSummary(sessionId, seq, summary) {
      if (typeof sessionId !== "string" || sessionId === "" || !Array.isArray(summary && summary.files)) return;
      let records = recentSummaries.get(sessionId);
      if (records === undefined) {
        records = [];
        recentSummaries.set(sessionId, records);
      }
      const at = records.findIndex((record) => record.seq === seq);
      const entry = {
        seq,
        turn: Number.isInteger(summary.turn) ? summary.turn : undefined,
        cwd: typeof summary.cwd === "string" && summary.cwd !== "" ? summary.cwd : undefined,
        files: summary.files,
      };
      if (at >= 0) records[at] = entry;
      else records.unshift(entry);
      if (records.length > MAX_RECENT_SUMMARIES) records.length = MAX_RECENT_SUMMARIES;
    }

    /** 取一份 DSH 的 turn 快照比较；取不到/形状不对/过大都返回 null（调用方退回 git 基线） */
    async function fetchChangesDiff(sessionId, seq, index) {
      try {
        const base = typeof document.baseURI === "string" && document.baseURI !== "" ? document.baseURI : window.location.href;
        const query = new URLSearchParams({ sessionId, seq: String(seq), index: String(index) }).toString();
        const url = new URL("api/changes.diff?" + query, base).toString();
        const res = await window.fetch(url);
        if (!res.ok) return null;
        const value = await res.json();
        if (!isTextChangesDiff(value)) return null;
        let lines = 0;
        for (const hunk of value.hunks) lines += hunk.lines.length;
        if (lines > MAX_TURN_DIFF_LINES) return null;
        return value;
      } catch {
        return null;
      }
    }

    /** 当前会话 cwd：优先 summary.cwd（0.3.0），老版本退回会话服务查询 */
    function summaryCwdFor(summary, sessionId) {
      if (typeof summary.cwd === "string" && summary.cwd !== "") return summary.cwd;
      try {
        return resolveSessionCwd(dshCtx, sessionId);
      } catch {
        return undefined;
      }
    }

    /**
     * 轮次结束时（summary 首次成功拿到）把每个文本文件的 diff 与当前磁盘内容交给扩展侧：
     * 扩展用「磁盘 + 反向套 hunk」还原改前全文后持久化。之后即使文件被还原/提交/DSH 重启，
     * 点击历史卡片仍能看到当时的 diff（与 VS Code Chat 的 checkpoint 快照同理）。
     */
    async function captureTurnSnapshot(sessionId, seq, summary) {
      try {
        if (typeof sessionId !== "string" || sessionId === "") return;
        if (!Array.isArray(summary.files) || summary.files.length === 0) return;
        const key = sessionId + ":" + seq;
        if (snapshotCaptureStarted.has(key)) return;
        snapshotCaptureStarted.add(key);
        const cwd = summaryCwdFor(summary, sessionId);
        const files = [];
        const limit = Math.min(summary.files.length, MAX_SNAPSHOT_FILES);
        let totalLines = 0;
        for (let index = 0; index < limit; index += 1) {
          const file = summary.files[index];
          if (file === null || typeof file !== "object" || typeof file.path !== "string") continue;
          // 扩展已确认这个文件已有持久化全文快照：不必再向 Host 请求 diff（避免 Reload 后重抓整段历史）
          if (snapshotKnown.has(snapshotKey(sessionId, seq, index))) continue;
          const diff = await fetchChangesDiff(sessionId, seq, index);
          if (diff === null) continue; // 二进制 / 过大 / 取不到：不收藏
          let lines = 0;
          for (const hunk of diff.hunks) lines += hunk.lines.length;
          if (totalLines + lines > MAX_SNAPSHOT_LINES) break;
          totalLines += lines;
          files.push({
            index,
            path: file.path,
            display: typeof file.display === "string" ? file.display : file.path,
            diff,
          });
        }
        if (files.length === 0) return;
        parent.postMessage({
          kind: "snapshotTurn",
          sessionId,
          seq,
          ...(Number.isInteger(summary.turn) ? { turn: summary.turn } : {}),
          ...(typeof cwd === "string" && cwd !== "" ? { cwd } : {}),
          files,
        }, "*");
      } catch {
        /* 快照失败不影响页面本身 */
      }
    }

    /** 按点击路径 + 点击所在轮次定位文件坐标；没有精确轮次时退回「含该路径的最近一轮」 */
    async function locateTurnEntry(filePath, turn, clickedSessionId) {
      const sessionId = typeof clickedSessionId === "string" && clickedSessionId !== ""
        ? clickedSessionId
        : resolveCurrentSessionId(dshCtx, lastSeenSessionId);
      if (sessionId === "") return null;
      const records = recentSummaries.get(sessionId);
      if (records === undefined || records.length === 0) return null;
      let cwd;
      try {
        cwd = resolveSessionCwd(dshCtx, sessionId);
      } catch {
        cwd = undefined;
      }
      const ordered = [];
      if (turn !== undefined) {
        for (const record of records) if (record.turn === turn) ordered.push(record);
      }
      for (const record of records) if (!ordered.includes(record)) ordered.push(record);
      const samePath = (file, record) => {
        for (const base of [cwd, record.cwd, undefined]) {
          if (sameWorkspacePath(resolveWorkspacePath(file.path, base), resolveWorkspacePath(filePath, base))) return true;
        }
        return false;
      };
      for (const record of ordered) {
        for (let index = 0; index < record.files.length; index += 1) {
          const file = record.files[index];
          if (file === null || typeof file !== "object") continue;
          if (!samePath(file, record)) continue;
          return {
            sessionId,
            seq: record.seq,
            index,
            ...(Number.isInteger(record.turn) ? { turn: record.turn } : {}),
          };
        }
      }
      return null;
    }

    /**
     * 点击改动卡片 / 修改类工具行：定位轮次坐标。
     * 若扩展已确认这轮该文件有持久化全文快照 → 直接带坐标转发（快路径，不请求 Host）；
     * 否则才取 Host 的 diff 作为回退（之后仍会尝试全文快照，再退回 git 基线）。
     */
    async function openChangedEntry(filePath, turn, clickedSessionId) {
      const epoch = generation;
      const ref = await locateTurnEntry(filePath, turn, clickedSessionId);
      if (!bridgeToken || epoch !== generation) return;
      if (ref === null) {
        postOpenDiff(filePath, clickedSessionId);
        return;
      }
      if (isSnapshotKnown(ref)) {
        postOpenDiffWith(filePath, undefined, ref, clickedSessionId);
        return;
      }
      const diff = await fetchChangesDiff(ref.sessionId, ref.seq, ref.index);
      if (!bridgeToken || epoch !== generation) return;
      postOpenDiffWith(filePath, diff, ref, clickedSessionId);
    }

    /** 向扩展宿主取缓存；超时/无缓存解析为 null（不阻塞页面原有的 404 路径） */
    function cacheSummaryGet(key) {
      const requestId = "chgc-" + (++summaryCacheCounter) + "-" + Date.now();
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          summaryCachePending.delete(requestId);
          resolve(null);
        }, 3000);
        summaryCachePending.set(requestId, (payload) => {
          clearTimeout(timer);
          summaryCachePending.delete(requestId);
          resolve(payload);
        });
        parent.postMessage({ kind: "cacheSummaryGet", key, requestId }, "*");
      });
    }

    /** 缓存成功响应（清单很小；由扩展宿主做容量/过期清理） */
    function cacheSummaryPut(key, payload) {
      try {
        parent.postMessage({ kind: "cacheSummaryPut", key, payload }, "*");
      } catch {
        /* 父页面不可达（普通浏览器）：放弃缓存，不影响页面本身 */
      }
    }

    function cachedSummaryResponse(payload) {
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    // 拦截 prompt RPC：发送含图内容被「模型不支持图像输入」拒绝时，把图片落盘为文件、
    // 以「原文 + 图片地址」重发，并用重发成功响应顶替被拒响应返回给 DSH——
    // 用户视角：图片照常发出、模型正常回答，全程无感知，不再弹"不支持图像输入"报错。
    function interceptPromptFetch() {
      const original = window.fetch;
      const origFetch = original.bind(window);
      const intercept = async (input, init) => {
        const summary = bridgeToken === "" ? null : changesSummaryCoords(input);
        const isGet = !init || init.method === undefined || String(init.method).toUpperCase() === "GET";
        let res;
        try {
          res = await origFetch(input, init);
        } catch (err) {
          // 网络层失败也尝试回放缓存（重启后 Host 短暂不可达时卡片不至于闪没）
          if (summary !== null && isGet) {
            const cached = await cacheSummaryGet(summary.key);
            if (cached !== null) {
              if (summary.sessionId !== "") lastSeenSessionId = summary.sessionId;
              rememberChangesSummary(summary.sessionId, summary.seq, cached);
              querySnapshotState(summary.sessionId, summary.seq, Array.isArray(cached.files) ? cached.files.length : 0);
              return cachedSummaryResponse(cached);
            }
          }
          throw err;
        }
        if (summary !== null && isGet) {
          if (res.ok) {
            // 成功响应缓存一份；clone 读取不影响调用方拿到的响应
            const clone = res.clone();
            void clone.json().then((value) => {
              if (value !== null && typeof value === "object") {
                // 记录当前会话：重开历史会话后可能还没发过 prompt，summary 请求本身就是会话坐标
                if (summary.sessionId !== "") lastSeenSessionId = summary.sessionId;
                cacheSummaryPut(summary.key, value);
                rememberChangesSummary(summary.sessionId, summary.seq, value);
                // 问扩展这一轮是否已有快照（重开页面/重启后点击也能走快路径）；
                // 先等回执再决定抓不抓 diff：Reload 恢复旧会话时旧快照已存在，避免把整段历史再向 Host 重抓一遍
                void querySnapshotState(summary.sessionId, summary.seq, Array.isArray(value.files) ? value.files.length : 0)
                  .then(() => captureTurnSnapshot(summary.sessionId, summary.seq, value));
              }
            }).catch(() => {});
          } else {
            // Host 已经不认这次 summary（重启/会话释放）：用缓存合成 200 响应
            const cached = await cacheSummaryGet(summary.key);
            if (cached !== null) {
              if (summary.sessionId !== "") lastSeenSessionId = summary.sessionId;
              rememberChangesSummary(summary.sessionId, summary.seq, cached);
              querySnapshotState(summary.sessionId, summary.seq, Array.isArray(cached.files) ? cached.files.length : 0);
              return cachedSummaryResponse(cached);
            }
          }
        }
        try {
          if (!imageFallbackEnabled || bridgeToken === "") return res;
          if (!init || init.method !== "POST" || typeof init.body !== "string" || init.body === "") return res;
          const parsed = JSON.parse(init.body);
          // DSH 线格式两代兼容：
          //  - ≤0.1.1：{ type, method:'session.prompt', rpcId, payload:{ sessionId, content } }
          //  - ≥0.1.2：{ type:'client-request', method:'session/prompt', rpcId,
          //              payload:{ args:{ request:{ requestId, sessionId, mode, content } } } }
          // unwrapRpcRequest 负责把两代都还原成「业务请求对象」，normalizeRpcMethod 把
          // 斜杠端点归一成点分（session/prompt → session.prompt）供下方判断复用。
          const payload = unwrapRpcRequest(parsed);
          // —— 对话生命周期：新建/删除会话或 prompt 观测到会话 id 变更 → 上一对话终止，清理临时图片 ——
          const method = normalizeRpcMethod(parsed && parsed.method);
          const sessionId = payload && typeof payload.sessionId === "string" ? payload.sessionId : "";
          if (method === "session.create") handleConversationEnd("新建", true);
          // 注：DSH ≥0.1.2 已无 session.delete 端点（删除会话走 workspace/archiveSession），
          // 该分支仅为 ≤0.1.1 兼容保留；0.1.2 下靠 sessionId 变更与 TTL 兜底清理
          else if (method === "session.delete") handleConversationEnd("删除", true);
          else if (sessionId !== "" && lastSeenSessionId !== "" && sessionId !== lastSeenSessionId) {
            handleConversationEnd("切换", false); // 保留当前消息刚捕获的图片（不清 imageCache）
          }
          if (sessionId !== "") lastSeenSessionId = sessionId;
          // 同会话继续发送消息：删除「更早的」临时图批次，**保留最新一批**——DSH ≥0.1.2 的
          // queue 模式允许模型仍在跑时继续发消息，全删可能删掉模型尚未读取的图片
          // （code review 发现）；最新批由 TTL 兜底清理。
          if (method === "session.prompt" && sessionId !== "") flushBatchesExceptLatest("下一条消息");
          if (!payload || !Array.isArray(payload.content) || !isPromptWithImages(payload.content)) return res;
          const clone = res.clone();
          let respJson = null;
          try { respJson = await clone.json(); } catch {}
          if (!detectModelReject(respJson)) {
            // 视觉模型正常接受（或其它非「模型不支持图片」的失败）：本条消息的图片已由 DSH
            // 原生处理，桥接缓存不再需要 → 立即消费，避免同会话后续同名文件命中陈旧条目
            // 把旧图字节落盘（code review Critical：静默发错图）。
            consumeCapturedImages(payload.content);
            return res;
          }
          console.log("[dsh-vscode-bridge] image fallback: 模型不支持图片，落盘并改为地址重发");
          if (fallbackResendInFlight) { console.log("[dsh-vscode-bridge] image fallback: 已有进行中的降级，保持原生响应"); return res; }
          // input 多为 URL 实例（.href）；resolveFetchUrl 兼容 string/URL/Request 三种
          const u = resolveFetchUrl(input);
          if (u === "") { console.warn("[dsh-vscode-bridge] image fallback: 无法解析请求 URL，保持原生报错"); return res; }
          fallbackResendInFlight = true;
          const patched = await handlePromptImageRejected(parsed, u, init, origFetch);
          if (!patched) return res; // 降级失败/无法落盘：回退原生被拒响应（不吞错误）
          // 用「原请求身份(rpcId)」把重发响应交回调用方：DSH 按发送成功处理
          console.log("[dsh-vscode-bridge] image fallback: 已用重发成功响应顶替被拒响应");
          return typeof parsed.rpcId === "string"
            ? await rewriteRpcId(patched, parsed.rpcId)
            : patched;
        } catch {}
        return res;
      };
      window.fetch = intercept;
      cleanups.add(() => { if (window.fetch === intercept) window.fetch = original; });
    }

    // 页面卸载清理：删除本次已由本页落盘的缓存图片（避免长期占用工作区存储）
    function bindPageCleanup() {
      listen(window, "pagehide", () => {
        flushAllBatches("页面卸载");
        resetOpener();
        workspaceBootstrap = null;
        bridgeToken = "";
      });
    }

    // —— 会话 cwd（issue #32）：由 cordis apply(ctx) 注入根上下文后取值 ——
    // 为什么要 ctx：DSH 把「当前会话的工作目录」挂在 ctx.sessions.list 的快照里
    // （官方前端 dsh-client-ui-chat 即如此取），桥接自身没有别的可靠来源。
    // 取不到时保持 undefined：转发不带 cwd，宿主退回工作区根（旧行为，绝不丢点击）。
    let dshCtx = null;

    // —— VS Code 工作区绑定（v0.5.1） ——
    // 新开编辑区标签页时，让 DSH 把当前工作区切到 VS Code 打开的工作区文件夹，并在其中打开
    // （复用）空白会话；重载恢复的标签页由扩展侧下发 bootstrapWorkspace=false，不触发。
    // 依赖 DSH 客户端服务 workspaces（注册/查询）与 uiWorkspace（切换并打开空白会话）；
    // 老版本 DSH 没有这两个服务时静默降级，不影响文件/剪贴板等既有桥接能力。
    let workspaceBootstrap = null; // 当前握手的请求，卸载或切换目标后旧请求失效
    // 仅用作会话恢复的挂载标记。工作区绑定的两个阶段分别读取当前服务。
    let workspaceServices = null;
    const WORKSPACE_BOOTSTRAP_TIMEOUT_MS = 4000; // 等 DSH 列表就绪的上限

    // rc.4 替换插件会重新执行 factory。只在同一文档内交接最近一项操作，
    // 匹配键留在闭包中，交接对象只含工作区 ID 和导航结果的 Promise 或完成标记。
    function pageWorkspaceBinding(key) {
      const slot = Symbol.for("dsh-vscode-bridge.workspaceBinding.v1");
      if (!Object.hasOwn(document, slot)) {
        let currentKey;
        let binding;
        Object.defineProperty(document, slot, {
          value(nextKey) {
            if (currentKey !== nextKey) {
              currentKey = nextKey;
              binding = {};
            }
            return binding;
          },
        });
      }
      return document[slot](key);
    }

    /** 仅保留最近一次握手的绑定请求，服务尚未就绪时仍可稍后执行。 */
    function noteWorkspaceBootstrap(data) {
      const root = workspaceBootstrapRoot(data);
      if (root === null) {
        workspaceBootstrap = null;
        return;
      }
      const binding = pageWorkspaceBinding(JSON.stringify([bridgeToken, root]));
      if (workspaceBootstrap?.binding !== binding) workspaceBootstrap = { root, binding };
      maybeBootstrapWorkspace();
    }

    /** 服务与请求都就绪时执行一次绑定 */
    function maybeBootstrapWorkspace() {
      const request = workspaceBootstrap;
      if (!dshCtx || !request || request.started || request.binding.done) return;
      request.started = true;
      void bindWorkspace(request);
    }

    /** 取工作区相关服务；缺失（老版本 DSH）时返回 null → 自动降级为无操作 */
    function resolveWorkspaceServices() {
      if (!dshCtx || typeof dshCtx.get !== "function") return null;
      try {
        const workspaces = dshCtx.get("workspaces");
        const uiWorkspace = dshCtx.get("uiWorkspace");
        if (!workspaces || !uiWorkspace) return null;
        return { workspaces, uiWorkspace, sessions: dshCtx.get("sessions") };
      } catch (err) {
        console.warn("[dsh-vscode-bridge] workspace services unavailable", err);
        return null;
      }
    }

    /** 读客户端列表的 phase（异常时 undefined = 视为就绪，避免卡死） */
    function listPhase(source) {
      try {
        const snapshot = source && typeof source.getSnapshot === "function" ? source.getSnapshot() : null;
        return snapshot ? snapshot.phase : undefined;
      } catch (err) {
        return undefined;
      }
    }

    /** 就绪、超时或卸载都结束等待。调用方在 await 后核对挂载周期。 */
    function waitForStartup(ready, deadline = Date.now() + WORKSPACE_BOOTSTRAP_TIMEOUT_MS) {
      if (ready() || Date.now() >= deadline) return Promise.resolve();
      return new Promise((resolve) => {
        const finish = () => {
          clearInterval(timer);
          cleanups.delete(finish);
          resolve();
        };
        const timer = setInterval(() => {
          if (ready() || Date.now() >= deadline) finish();
        }, 100);
        cleanups.add(finish);
      });
    }

    /** 等 workspaces/sessions 列表就绪，便于复用空白会话。 */
    function waitForWorkspaceLists(services) {
      return waitForStartup(() => workspaceListsReady(
        services.workspaces ? listPhase(services.workspaces.list) : undefined,
        services.sessions ? listPhase(services.sessions.list) : undefined,
      ));
    }

    function bindingListsReady(services, workspaceId) {
      try {
        const workspaces = services.workspaces.list?.getSnapshot?.();
        const sessions = services.sessions?.list?.getSnapshot?.();
        if (!workspaceListsReady(workspaces?.phase, sessions?.phase)) return false;
        // rc.4 的 connectBlank 按 ID 在当前快照中查找，ready 不保证已收到注册结果。
        return !workspaceId || !Array.isArray(workspaces?.items)
          || workspaces.items.some(item => item.workspaceId === workspaceId);
      } catch {
        return false;
      }
    }

    async function openWorkspaceSession(uiWorkspace, workspaceId) {
      // rc.4 被新导航取代或服务卸载时正常返回，但不会调用 beforeOpen。
      // 兼容只提供 openWorkspace 的旧服务，不依赖代理或包装函数的形参数量。
      const legacy = typeof uiWorkspace.connectWorkspace !== "function"
        && typeof uiWorkspace.selection?.getSnapshot !== "function";
      let opened = false;
      await uiWorkspace.openWorkspace(workspaceId, () => { opened = true; });
      return opened || legacy;
    }

    /** 注册（幂等）VS Code 工作区并打开它的空白会话；失败只记日志，绝不打扰用户 */
    async function bindWorkspace(request) {
      const { root, binding } = request;
      let opening = binding.opening;
      let workspaceId;
      let deadline;
      let ok = false;
      let reason = "";
      try {
        while (!opening) {
          if (binding.registration && !workspaceId) {
            workspaceId = await binding.registration;
            if (typeof workspaceId !== "string" || !workspaceId) {
              delete binding.registration;
              reason = "workspace id empty";
              return;
            }
          }
          if (request !== workspaceBootstrap) return;
          // 等待期间服务可独立热替换。每次唤醒后重读并同步检查，不比较代理身份。
          deadline ??= Date.now() + WORKSPACE_BOOTSTRAP_TIMEOUT_MS;
          await waitForStartup(() => {
            if (request !== workspaceBootstrap) return true;
            const services = resolveWorkspaceServices();
            return !services || bindingListsReady(services, workspaceId);
          }, deadline);
          if (request !== workspaceBootstrap) return;
          const services = resolveWorkspaceServices();
          if (!services) {
            request.started = false; // 保留注册结果，等下一次 inject 或 hello，不回执。
            return;
          }
          if (!bindingListsReady(services, workspaceId)) {
            if (Date.now() < deadline) continue;
            reason = "workspace lists not ready";
            return;
          }
          if (workspaceId) {
            opening = binding.opening = openWorkspaceSession(services.uiWorkspace, workspaceId);
          } else {
            if (typeof services.workspaces.create !== "function" || typeof services.uiWorkspace.openWorkspace !== "function") {
              reason = "workspace services unavailable";
              return;
            }
            binding.registration = Promise.resolve(services.workspaces.create({ path: root }))
              .then(view => view?.workspaceId);
            deadline = undefined; // 注册耗时不占用新列表的等待时间。
          }
        }
        ok = await opening;
        if (!ok) reason = "workspace navigation canceled";
        if (request !== workspaceBootstrap) return;
        // 取消也终止此请求，重复 hello 不得抢回用户刚选择的会话。
        binding.done = true;
        delete binding.registration;
        delete binding.opening;
      } catch (err) {
        if (opening) {
          if (binding.opening === opening) delete binding.opening;
        } else if (!workspaceId) delete binding.registration;
        reason = String(err);
      } finally {
        if (request === workspaceBootstrap && request.started) finishWorkspaceBootstrap(request, ok, reason);
      }
    }

    function finishWorkspaceBootstrap(request, ok, reason) {
      // 任意回执都结算当前请求。只有新的绑定握手可以复用已完成的步骤重试。
      workspaceBootstrap = null;
      if (ok) {
        console.log("[dsh-vscode-bridge] bound workspace:", request.root);
      } else {
        console.warn("[dsh-vscode-bridge] bind workspace failed", reason);
      }
      // 无论成败都回执（带失败原因）：扩展据此停止重渲染时重发请求，并把原因写进 DSH 日志
      try {
        parent.postMessage(buildWorkspaceBootstrapAck(ok, reason), "*");
      } catch (err) {
        // 父页面不可达（独立浏览器打开）时忽略
      }
    }

    // —— Reload Window 后恢复上次对话 ——
    // 扩展在 hello 里带 restoreSessionId（按工作区根持久化的最近活跃会话 id）；
    // 有它时扩展不再请求「工作区绑定 → 空白会话」，桥接等 DSH 自己完成启动选择后，
    // 用侧栏点击会话用的同一个接口 uiWorkspace.openSession(id) 切回上次的会话。
    let pendingRestoreSessionId = null;
    let restoreSessionRequested = false;
    let restoreSessionRequestedAt = 0;
    let restoreInFlight = false;

    function noteRestoreSession(data) {
      if (restoreSessionRequested) return;
      const raw = data && data.restoreSessionId;
      if (typeof raw !== "string" || raw === "") return;
      restoreSessionRequested = true;
      restoreSessionRequestedAt = Date.now();
      pendingRestoreSessionId = raw;
      maybeRestoreSession();
    }

    function maybeRestoreSession() {
      if (pendingRestoreSessionId === null || restoreInFlight) return;
      const services = resolveWorkspaceServices();
      if (services === null) return; // 服务未就绪：等 ctx.inject 回调再次调用
      workspaceServices = services;
      const target = pendingRestoreSessionId;
      pendingRestoreSessionId = null;
      restoreInFlight = true;
      void restoreSession(services, target).finally(() => {
        if (services !== workspaceServices) return;
        restoreInFlight = false;
        // 恢复尝试结束（无论成败）后再上报当前会话，避免启动默认会话把目标覆盖
        reportActiveSession();
      });
    }

    async function restoreSession(services, target) {
      try {
        await waitForWorkspaceLists(services);
        if (services !== workspaceServices) return;
        // 等 DSH 自己的启动恢复（restoreSelection）先选出一个会话，否则它随后可能把我们切回的会话顶掉
        await waitForStartup(() => resolveCurrentSessionId(dshCtx, ""));
        if (services !== workspaceServices) return;
        if (resolveCurrentSessionId(dshCtx, "") === target) {
          console.log("[dsh-vscode-bridge] restored session already active:", target);
          return;
        }
        let rows;
        try {
          rows = services.sessions && services.sessions.list && services.sessions.list.getSnapshot
            ? services.sessions.list.getSnapshot().byId
            : undefined;
        } catch {
          rows = undefined;
        }
        if (rows && rows[target] === undefined) {
          console.warn("[dsh-vscode-bridge] restore session skipped (not in list):", target);
          return;
        }
        const uiWorkspace = services.uiWorkspace;
        if (services !== workspaceServices || !uiWorkspace || typeof uiWorkspace.openSession !== "function") return;
        uiWorkspace.openSession(target);
        console.log("[dsh-vscode-bridge] restored session:", target);
      } catch (err) {
        console.warn("[dsh-vscode-bridge] restore session failed", err);
      }
    }

    // —— 把「当前显示的会话」变化上报给扩展（扩展持久化，供下次 Reload 恢复） ——
    let activeSessionTimer;
    let lastReportedActiveSession = "";
    function reportActiveSession() {
      try {
        if (bridgeToken === "") return;
        // 恢复流程进行中（或还在等 DSH 服务就绪）时不要上报启动默认会话，避免把保存的目标冲掉
        if (restoreSessionRequested && (pendingRestoreSessionId !== null || restoreInFlight)
          && Date.now() - restoreSessionRequestedAt < 8000) return;
        const id = resolveCurrentSessionId(dshCtx, "");
        if (typeof id !== "string" || id === "" || id === lastReportedActiveSession) return;
        lastReportedActiveSession = id;
        parent.postMessage({ kind: "activeSession", sessionId: id }, "*");
      } catch {
        /* 忽略：只是持久化辅助，不影响页面 */
      }
    }
    function scheduleNextActiveSessionPoll() {
      const timer = activeSessionTimer = setTimeout(() => {
        reportActiveSession();
        scheduleNextActiveSessionPoll();
      }, 800);
      // Node 测试沙箱：别让常驻轮询阻止进程退出（浏览器里 setTimeout 返回数字，没有 unref）
      if (timer && typeof timer.unref === "function") timer.unref();
    }
    function startActiveSessionPoll() {
      if (activeSessionTimer !== undefined) return;
      cleanups.add(() => {
        clearTimeout(activeSessionTimer);
        activeSessionTimer = undefined;
      });
      reportActiveSession();
      scheduleNextActiveSessionPoll();
    }
    // 通知父页面用户正在操作当前 DSH 页面：侧边栏与编辑区多面板并存时，
    // 扩展据此把右键「添加到对话」写入最近使用的一页（修复侧边栏操作误开新页面）。
    let lastPanelFocusPost = 0;
    const notifyPanelFocus = () => {
      const now = Date.now();
      if (now - lastPanelFocusPost < 200) return;
      lastPanelFocusPost = now;
      try {
        parent.postMessage({ kind: "panelFocus" }, "*");
      } catch (err) {
        // 父页面不可达（独立浏览器打开）时忽略
      }
    };
    // —— 键盘焦点环：把「DSH iframe 是否持有键盘焦点」上报给外层 webview（纯视觉，不影响按键）——
    // window focus/blur 只在焦点进入/离开本 iframe 文档时触发（iframe 内输入框之间切换不触发）。
    const notifyIframeFocus = (focused) => {
      if (bridgeToken === "") return; // 未握手（普通浏览器 / 桥接未启用）不上报
      try {
        parent.postMessage({ kind: "iframeFocus", focused: focused === true }, "*");
      } catch (err) {
        // 父页面不可达时忽略
      }
    };
    const currentIframeHasFocus = () => {
      try {
        return typeof document.hasFocus === "function" ? document.hasFocus() === true : false;
      } catch {
        return false;
      }
    };
    function bindBridge() {
      installClipboardBridge();
      bindLinkInterception();
      bindImageCapture();
      bindUndoTracking();
      interceptPromptFetch();
      bindPageCleanup();
      listen(window, "message", onParentMessage);
      listen(window, "keydown", onKeyDown, true);
      listen(window, "contextmenu", onContextMenu);
      listen(window, "focus", notifyPanelFocus);
      listen(document, "pointerdown", notifyPanelFocus, true);
      listen(window, "focus", () => notifyIframeFocus(true));
      listen(window, "blur", () => notifyIframeFocus(false));
      listen(window, "pagehide", () => notifyIframeFocus(false));
      listen(document, "visibilitychange", () => {
        let hidden = false;
        try {
          hidden = document.hidden === true || document.visibilityState === "hidden";
        } catch {
          hidden = false;
        }
        // 面板隐藏（切标签页/隐藏侧栏）时上报失焦；重新可见时按文档真实焦点补报
        notifyIframeFocus(hidden ? false : currentIframeHasFocus());
      });
      // 点击菜单外任意处／滚动／窗口失焦时收起自定义菜单
      listen(document, "pointerdown", (e) => {
        if (menuEl && !menuEl.contains(e.target)) hideMenu();
      }, true);
      listen(window, "blur", hideMenu);
      listen(window, "scroll", hideMenu, true);
    }

    function unbindBridge() {
      resetOpener();
      bridgeToken = generation = "";
      imageFallbackEnabled = false;
      dshCtx = workspaceServices = workspaceBootstrap = null;
      if (pendingRestoreSessionId !== null || restoreInFlight) {
        pendingRestoreSessionId = null;
        restoreInFlight = restoreSessionRequested = false;
      }
      for (const cleanup of cleanups) {
        try { cleanup(); } catch (error) { console.warn("[dsh-vscode-bridge] cleanup", error); }
      }
      cleanups.clear();
      flushAllBatches("插件卸载");
      imageCache.clear();
    }

    // 首次仍在 factory 阶段接收 hello，热重载后由 apply 恢复。
    bindBridge();
    // cordis 插件约定：apply 挂载点。DSH 在挂载本插件时把客户端根上下文传进来：
    // 保存下来供文件转发取会话 cwd（issue #32）；工作区绑定（v0.5.1）需要的
    // workspaces/uiWorkspace 服务用 inject 等就绪，老版本 DSH 缺服务时自动降级。
    exports.apply = (ctx) => {
      if (dshCtx === ctx && ctx) return;
      if (!cleanups.size) bindBridge();
      dshCtx = ctx ?? null;
      if (typeof ctx?.effect === "function") {
        try {
          ctx.effect(() => {
            const dispose = typeof ctx.reflect?.provide === "function" ? provideOpener(ctx) : undefined;
            return () => {
              unbindBridge();
              return dispose?.();
            };
          });
        } catch (err) {
          unbindBridge();
          throw err;
        }
        if (!bridgeToken && parent !== window) parent.postMessage({ kind: "bridgeReady" }, "*");
      }
      if (dshCtx && typeof dshCtx.inject === "function") {
        try {
          dshCtx.inject(["workspaces", "uiWorkspace"], () => {
            maybeBootstrapWorkspace();
            maybeRestoreSession();
          });
        } catch (err) {
          // 极老版本 cordis 不支持 inject：退回「握手时按需 get」路径，不影响其余桥接能力
          console.warn("[dsh-vscode-bridge] workspace inject unavailable", err);
        }
      }
      maybeBootstrapWorkspace();
      maybeRestoreSession();
    };
    return module.exports;
  }
});
