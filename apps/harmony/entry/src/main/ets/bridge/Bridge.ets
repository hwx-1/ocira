import { common } from '@kit.AbilityKit';
import { webview } from '@kit.ArkWeb';
import { window } from '@kit.ArkUI';
import { pickMedia, scan } from './Media';
import { Speech } from './Speech';
import { copyText, haptic, inbox, lifecycle, notificationToken, notify, openBrowser, openSettings,
  permission, shareText } from './System';
import { Transport } from './Transport';
import { Vault } from './Vault';

export const ORIGIN = 'https://ocira.invalid';
export const ENTRY = ORIGIN + '/web/index.html';
const PART = 49152;
const MAX_MESSAGE = 64 * 1024 * 1024;
const GATEWAY = 'myagent.pref.server-url';

interface BridgeParams {
  key?: string;
  value?: string;
  name?: string;
  lang?: string;
  url?: string;
  message?: string;
  title?: string;
  body?: string;
  data?: Object;
  limit?: number;
}

interface RequestMessage {
  id: string;
  method: string;
  params: BridgeParams;
}

interface Frame {
  parts: string[];
  length: number;
  timer: number;
}

function requestId(id: string): boolean {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
}

export function isEntry(url: string): boolean {
  return url.split('#')[0] === ENTRY;
}

function quote(value: string): string {
  // A JSON string literal, never executable source, even for untrusted stream data.
  return JSON.stringify(value).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

// Keep scripts below IPC limits. Serialize the whole sequence so that an SSE
// end event can never overtake a split chunk, and interleaved requests never
// share a partially assembled response.
class Sender {
  private controller: webview.WebviewController;
  private queue: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(controller: webview.WebviewController) {
    this.controller = controller;
  }

  trusted(): boolean {
    if (this.closed) return false;
    try {
      return isEntry(this.controller.getUrl());
    } catch (e) {
      return false;
    }
  }

  private async send(callback: string, json: string): Promise<void> {
    if (!this.trusted()) return;
    if (json.length <= PART) {
      await this.controller.runJavaScript('void ' + callback + 'JSON.parse(' + quote(json) + '))');
      return;
    }
    for (let start = 0; start < json.length;) {
      if (!this.trusted()) return;
      let end = Math.min(json.length, start + PART);
      if (end < json.length && /[\uD800-\uDBFF]/.test(json[end - 1])) end--;
      const reset = start === 0 ? 'window.__ociraParts=[];' : '';
      const append = 'void window.__ociraParts.push(' + quote(json.slice(start, end)) + ');';
      await this.controller.runJavaScript(reset + append);
      start = end;
    }
    if (!this.trusted()) return;
    await this.controller.runJavaScript('try{void ' + callback +
      'JSON.parse(window.__ociraParts.join("")))}finally{delete window.__ociraParts}');
  }

  resolve(id: string, ok: boolean, data: string, error: string): void {
    const callback = 'window.__ociraResolve(' + quote(id) + ',' + (ok ? 'true,' : 'false,');
    this.queue = this.queue.then(() => this.send(callback, ok ? data || 'null' : JSON.stringify(error)))
      .catch(() => {});
  }

  event(name: string, data: string): void {
    const callback = 'window.__ociraEvent(' + quote(name) + ',';
    this.queue = this.queue.then(() => this.send(callback, data || 'null')).catch(() => {});
  }

  close(): void {
    this.closed = true;
  }
}

export class Bridge {
  private context: common.UIAbilityContext;
  private sender: Sender;
  private transport: Transport;
  private vault: Vault;
  private speech: Speech;
  private requestPaste: () => Promise<string | null>;
  private frames: Map<string, Frame> = new Map<string, Frame>();
  private loadingPicker: boolean = false;
  private keyboardWindow?: window.Window;
  private onKeyboard = (height: number): void => {
    this.sender.event('keyboard.visible', height > 0 ? 'true' : 'false');
  };
  private closed: boolean = false;

  constructor(context: common.UIAbilityContext, controller: webview.WebviewController,
    requestPaste: () => Promise<string | null>) {
    this.context = context;
    this.requestPaste = requestPaste;
    this.sender = new Sender(controller);
    this.vault = new Vault(context);
    this.transport = new Transport((id: string, ok: boolean, data: string, error: string) => {
      this.sender.resolve(id, ok, data, error);
    }, (event: string, data: string) => this.sender.event(event, data));
    this.speech = new Speech((event: string, data: string) => this.sender.event(event, data));
    const gateway = this.vault.gateway();
    if (gateway) {
      try { this.transport.setGateway(JSON.parse(gateway) as string); } catch (e) { /* No unvalidated URL. */ }
    }
    lifecycle.setListener((active: boolean) => {
      if (!active) this.speech.abort();
      this.sender.event('app.state', active ? '"active"' : '"background"');
    });
  }

  back(): void {
    this.sender.event('back', '{}');
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.sender.close();
    this.frames.forEach((frame: Frame) => clearTimeout(frame.timer));
    this.frames.clear();
    this.transport.close();
    this.speech.abort();
    try {
      this.keyboardWindow?.off('keyboardHeightChange', this.onKeyboard);
    } catch (e) { /* the window may have been destroyed before the webview */ }
    this.keyboardWindow = undefined;
    lifecycle.setListener(undefined);
    inbox.detach();
  }

  // The only two methods exposed by Web.javaScriptProxy.
  invoke(raw: string): void {
    if (this.closed || typeof raw !== 'string' || raw.length > PART) return;
    setTimeout(() => { this.dispatch(raw); }, 0);
  }

  chunk(id: string, piece: string, last: boolean): void {
    if (this.closed || !requestId(id) || typeof piece !== 'string' || piece.length > PART || !piece.length) return;
    let frame = this.frames.get(id);
    if (!frame) {
      if (this.frames.size >= 2) {
        this.sender.resolve(id, false, '', '正在处理其他附件，请稍后重试');
        return;
      }
      const timer = setTimeout(() => { this.frames.delete(id); }, 30000);
      frame = { parts: [], length: 0, timer: timer };
      this.frames.set(id, frame);
    }
    frame.length += piece.length;
    if (frame.length > MAX_MESSAGE || frame.parts.length > 1600) {
      this.frames.delete(id);
      clearTimeout(frame.timer);
      this.sender.resolve(id, false, '', '发送内容过大');
      return;
    }
    frame.parts.push(piece);
    if (!last) return;
    clearTimeout(frame.timer);
    this.frames.delete(id);
    const parts = frame.parts;
    setTimeout(() => { this.dispatch(parts.join(''), id); }, 0);
  }

  private dispatch(raw: string, outerId: string = ''): void {
    if (!this.sender.trusted()) return;
    let request: RequestMessage;
    try {
      request = JSON.parse(raw) as RequestMessage;
    } catch (e) {
      return;
    }
    if (!request || !requestId(request.id) || (outerId && outerId !== request.id) ||
      typeof request.method !== 'string' || !request.params || typeof request.params !== 'object') return;
    const id = request.id;
    this.route(request).then((result: string | undefined) => {
      if (result !== undefined) this.sender.resolve(id, true, result, '');
    }).catch((error: Error) => {
      // Never forward an SDK error containing file paths, tokens or raw network data.
      const message = error.message && /^[\u3400-\u9fff][\u3400-\u9fff\d MB，。]+$/.test(error.message)
        ? error.message : '系统操作失败，请检查权限后重试';
      this.sender.resolve(id, false, '', message);
    });
  }

  private async route(request: RequestMessage): Promise<string | undefined> {
    const method = request.method;
    const p = request.params;
    if (method.startsWith('http.') || method === 'ws.validate') {
      if (!this.transport.handle(request.id, method, p)) throw new Error('未知网络操作');
      return undefined;
    }
    switch (method) {
      case 'ready':
        // A background transition may predate the JS listener, e.g. on cold
        // launch or renderer restart. Restore it before forwarding deep links.
        this.sender.event('app.state', lifecycle.isActive() ? '"active"' : '"background"');
        if (!this.keyboardWindow) {
          try {
            const target = this.context.windowStage.getMainWindowSync();
            target.on('keyboardHeightChange', this.onKeyboard);
            this.keyboardWindow = target;
          } catch (e) { /* visualViewport remains a fallback */ }
        }
        inbox.listen((name: string, data: string) => this.sender.event(name, data));
        break;
      case 'app.theme': {
        const dark = p.value === 'dark';
        const bg = dark ? '#212121' : '#ffffff';
        const fg = dark ? '#ffffff' : '#000000';
        const target = this.context.windowStage.getMainWindowSync();
        await target.setWindowSystemBarProperties({
          statusBarColor: bg, statusBarContentColor: fg,
          navigationBarColor: bg, navigationBarContentColor: fg
        });
        break;
      }
      case 'app.minimize':
        await this.context.moveAbilityToBackground();
        break;
      case 'secure.get': case 'prefs.get':
        return JSON.stringify(await this.vault.get(p.key || '', method === 'secure.get'));
      case 'secure.set': case 'prefs.set':
        if (typeof p.value !== 'string') throw new Error('无效的存储值');
        if (p.key === GATEWAY && method === 'prefs.set') {
          const next = JSON.parse(p.value) as string;
          const previous = this.vault.gateway();
          if (typeof next !== 'string' || !this.transport.setGateway(next)) throw new Error('服务器地址无效');
          try {
            await this.vault.set(GATEWAY, p.value, false);
          } catch (error) {
            this.transport.setGateway(previous ? JSON.parse(previous) as string : '');
            throw new Error('未能保存服务器设置');
          }
          break;
        }
        await this.vault.set(p.key || '', p.value, method === 'secure.set');
        break;
      case 'secure.remove': case 'prefs.remove':
        await this.vault.remove(p.key || '', method === 'secure.remove');
        if (p.key === GATEWAY && method === 'prefs.remove') this.transport.setGateway('');
        break;
      case 'permissions.check': case 'permissions.request':
        return JSON.stringify(await permission(this.context, p.name || '', method === 'permissions.request'));
      case 'notification.publish':
        await notify(this.context, p.title || 'Ocira', p.body || '', JSON.stringify(p.data || {}));
        break;
      case 'notification.token':
        return JSON.stringify(await notificationToken());
      case 'browser.open':
        await openBrowser(this.context, p.url || '');
        break;
      case 'settings.open':
        await openSettings(this.context);
        break;
      case 'share':
        await shareText(this.context, p.message || '');
        break;
      case 'clipboard.set':
        await copyText(p.value || '');
        break;
      case 'clipboard.get':
        return JSON.stringify(await this.requestPaste());
      case 'haptic':
        await haptic();
        break;
      case 'scan': case 'pick.images': case 'pick.camera': case 'pick.files':
        if (this.loadingPicker) throw new Error('请先关闭已打开的选择器');
        this.loadingPicker = true;
        try {
          if (method === 'scan') return JSON.stringify(await scan(this.context));
          return JSON.stringify(await pickMedia(this.context, method, p.limit || 4));
        } finally {
          this.loadingPicker = false;
        }
      case 'speech.start':
        if (!lifecycle.isActive()) throw new Error('请回到前台后重新开始听写');
        await this.speech.start(p.lang || 'zh-CN');
        break;
      case 'speech.stop':
        this.speech.stop();
        break;
      case 'speech.abort':
        this.speech.abort();
        break;
      default:
        throw new Error('不支持的系统操作');
    }
    return 'null';
  }
}
