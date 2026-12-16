import { common } from '@kit.AbilityKit';
import { KeyboardAvoidMode } from '@kit.ArkUI';
import { webview } from '@kit.ArkWeb';
import { Bridge, ENTRY, ORIGIN, isEntry } from '../bridge/Bridge';
import { pasteText } from '../bridge/System';

// A reserved, non-routable HTTPS origin gives the offline assets one origin
// under CSP. Nothing under this hostname is allowed out to the network.
function bundled(request: WebResourceRequest): WebResourceResponse | null {
  const url = request.getRequestUrl().split('#')[0];
  if (!url.startsWith(ORIGIN + '/') && !request.isMainFrame()) return null;
  const response = new WebResourceResponse();
  let status = 200;
  if (url === ENTRY) {
    response.setResponseData($rawfile('web/index.html'));
    response.setResponseMimeType('text/html');
  } else if (!request.isMainFrame() && url === ORIGIN + '/web/app.js') {
    response.setResponseData($rawfile('web/app.js'));
    response.setResponseMimeType('application/javascript');
  } else if (!request.isMainFrame() && url === ORIGIN + '/web/app.css') {
    response.setResponseData($rawfile('web/app.css'));
    response.setResponseMimeType('text/css');
  } else {
    status = 404;
    response.setResponseData('');
    response.setResponseMimeType('text/plain');
  }
  response.setResponseEncoding('utf-8');
  response.setResponseCode(status);
  response.setReasonMessage(status === 200 ? 'OK' : 'Not Found');
  response.setResponseHeader([{ headerKey: 'Cache-Control', headerValue: 'no-store' }]);
  response.setResponseIsReady(true);
  return response;
}

@Entry
@Component
struct Index {
  @State private exited: boolean = false;
  @State private pasting: boolean = false;
  private controller: webview.WebviewController = new webview.WebviewController();
  private bridge?: Bridge;
  private pasteResult?: (text: string | null) => void;
  private pasteTimer: number = -1;

  aboutToAppear(): void {
    this.getUIContext().setKeyboardAvoidMode(KeyboardAvoidMode.RESIZE);
    this.connect();
  }

  private connect(): void {
    const context = this.getUIContext().getHostContext() as common.UIAbilityContext;
    this.bridge = new Bridge(context, this.controller, () => this.requestPaste());
  }

  private disconnect(): void {
    this.finishPaste(null);
    this.bridge?.close();
    this.bridge = undefined;
  }

  aboutToDisappear(): void {
    this.disconnect();
  }

  onBackPress(): boolean {
    if (this.pasting) {
      this.finishPaste(null);
      return true;
    }
    if (!this.bridge || this.exited) return false;
    this.bridge.back();
    return true;
  }

  private requestPaste(): Promise<string | null> {
    return new Promise<string | null>((resolve) => {
      this.finishPaste(null);
      this.pasteResult = resolve;
      this.pasting = true;
      this.pasteTimer = setTimeout(() => this.finishPaste(null), 25000);
    });
  }

  private finishPaste(text: string | null): void {
    clearTimeout(this.pasteTimer);
    this.pasting = false;
    this.pasteResult?.(text);
    this.pasteResult = undefined;
  }

  private failed(): void {
    this.disconnect();
    this.exited = true;
  }

  build() {
    Stack({ alignContent: Alignment.Center }) {
      if (this.exited) {
        Column({ space: 18 }) {
          Text('页面已停止运行').fontSize(18)
          Button('重新载入').onClick(() => {
            this.controller = new webview.WebviewController();
            this.connect();
            this.exited = false;
          })
        }
      } else {
        Web({ src: ENTRY, controller: this.controller })
          .width('100%').height('100%')
          .javaScriptAccess(true)
          .javaScriptProxy({ controller: this.controller, object: this.bridge!, name: 'ociraNative', methodList: ['invoke', 'chunk'] })
          .fileAccess(false)
          .domStorageAccess(false)
          .mixedMode(MixedMode.None)
          .multiWindowAccess(false)
          .zoomAccess(false)
          .keyboardAvoidMode(WebKeyboardAvoidMode.RESIZE_CONTENT)
          .darkMode(WebDarkMode.Auto)
          .forceDarkAccess(false)
          .onInterceptRequest((event: OnInterceptRequestEvent) => bundled(event.request))
          .onLoadIntercept((event: OnLoadInterceptEvent) => {
            // External links are explicitly passed to the system browser. No
            // other document or child frame should ever inherit this proxy.
            const target = event.data.getRequestUrl();
            if (event.data.isMainFrame()) return !isEntry(target);
            return !target.startsWith('https://') && !target.startsWith('data:') && !target.startsWith('blob:');
          })
          .onOverrideUrlLoading((request: WebResourceRequest) => !isEntry(request.getRequestUrl()))
          .onErrorReceive((event: OnErrorReceiveEvent) => {
            if (event.request.isMainFrame()) this.failed();
          })
          .onRenderExited((event: OnRenderExitedEvent) => this.failed())
      }
      if (this.pasting) {
        Stack({ alignContent: Alignment.Center }) {
          Column().width('100%').height('100%').backgroundColor('#55000000').onClick(() => this.finishPaste(null))
          Column({ space: 20 }) {
            Text('粘贴桌面端配对链接').fontSize(18).fontColor('#161616')
            PasteButton({ icon: PasteIconStyle.LINES, text: PasteDescription.PASTE, buttonType: ButtonType.Capsule })
              .onClick((event: ClickEvent, result: PasteButtonOnClickResult) => {
                if (result !== PasteButtonOnClickResult.SUCCESS) {
                  this.finishPaste(null);
                  return;
                }
                const pending = this.pasteResult;
                pasteText().then((text: string) => {
                  if (pending === this.pasteResult) this.finishPaste(text);
                }).catch(() => {
                  if (pending === this.pasteResult) this.finishPaste(null);
                });
              })
            Button('取消').backgroundColor(Color.Transparent).fontColor('#444444').onClick(() => this.finishPaste(null))
          }
          .padding(24).backgroundColor(Color.White).borderRadius(22)
        }
        .width('100%').height('100%')
      }
    }
    .width('100%').height('100%')
  }
}
