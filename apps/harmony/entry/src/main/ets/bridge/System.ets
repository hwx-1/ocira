import { abilityAccessCtrl, common, Permissions, Want, wantAgent } from '@kit.AbilityKit';
import { preferences, uniformTypeDescriptor as utd } from '@kit.ArkData';
import { url, util } from '@kit.ArkTS';
import { deviceInfo, pasteboard } from '@kit.BasicServicesKit';
import { notificationManager } from '@kit.NotificationKit';
import { pushService } from '@kit.PushKit';
import { vibrator } from '@kit.SensorServiceKit';
import { systemShare } from '@kit.ShareKit';

interface Grant {
  granted: boolean;
  canAskAgain: boolean;
}

// API 18-19 cannot distinguish an unrequested permission from a denial
// without prompting. Retain this process's last answer until settings grant it.
const declined = new Set<string>();

function grantResult(name: string, granted: boolean, requested: boolean): Grant {
  if (granted) declined.delete(name);
  else if (requested) declined.add(name);
  return { granted: granted, canAskAgain: granted || !declined.has(name) };
}

export async function permission(context: common.UIAbilityContext, name: string, request: boolean): Promise<Grant> {
  if (name === 'notifications') {
    if (request && !(await notificationManager.isNotificationEnabled())) {
      await notificationManager.requestEnableNotification(context).catch(() => {});
    }
    const granted = await notificationManager.isNotificationEnabled();
    return grantResult(name, granted, request);
  }
  if (name !== 'camera' && name !== 'microphone') throw new Error('不支持此权限');
  const access: Permissions = name === 'camera' ? 'ohos.permission.CAMERA' : 'ohos.permission.MICROPHONE';
  const manager = abilityAccessCtrl.createAtManager();
  const status = await manager.checkAccessToken(context.applicationInfo.accessTokenId, access);
  if (status === abilityAccessCtrl.GrantStatus.PERMISSION_GRANTED) return grantResult(name, true, request);
  if (deviceInfo.sdkApiVersion >= 20) {
    try {
      const state = manager.getSelfPermissionStatus(access);
      if (state === abilityAccessCtrl.PermissionStatus.GRANTED) return grantResult(name, true, request);
      if (state === abilityAccessCtrl.PermissionStatus.NOT_DETERMINED) declined.delete(name);
      else return grantResult(name, false, true);
    } catch (e) { /* Fall back to the last in-process permission response. */ }
  }
  if (!request) return grantResult(name, false, false);
  const answer = await manager.requestPermissionsFromUser(context, [access]);
  const granted = answer.authResults[0] === abilityAccessCtrl.GrantStatus.PERMISSION_GRANTED;
  return grantResult(name, granted, true);
}

export async function openSettings(context: common.UIAbilityContext): Promise<void> {
  const want: Want = {
    bundleName: 'com.huawei.hmos.settings',
    abilityName: 'com.huawei.hmos.settings.MainAbility',
    uri: 'application_info_entry',
    parameters: { pushParams: context.abilityInfo.bundleName }
  };
  await context.startAbility(want);
}

export async function openBrowser(context: common.UIAbilityContext, link: string): Promise<void> {
  const target = url.URL.parseURL(link);
  if ((target.protocol !== 'https:' && target.protocol !== 'http:') || !target.hostname ||
      target.username || target.password) throw new Error('不支持此链接');
  await context.openLink(target.href, { appLinkingOnly: false });
}

export async function shareText(context: common.UIAbilityContext, message: string): Promise<void> {
  const data = new systemShare.SharedData({ utd: utd.UniformDataType.TEXT, content: message, title: 'Ocira' });
  await new systemShare.ShareController(data).show(context, {
    selectionMode: systemShare.SelectionMode.SINGLE,
    previewMode: systemShare.SharePreviewMode.DETAIL
  });
}

export async function haptic(): Promise<void> {
  await vibrator.startVibration({ type: 'time', duration: 12 }, { usage: 'touch' }).catch(() => {});
}

export async function copyText(text: string): Promise<void> {
  const data = pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, text);
  await pasteboard.getSystemPasteboard().setData(data);
}

// Called only by the ArkUI PasteButton's SUCCESS handler, not directly by JS.
// No persistent clipboard permission is requested.
export async function pasteText(): Promise<string> {
  const data = await pasteboard.getSystemPasteboard().getData();
  return data.getPrimaryText() || '';
}

interface Tap {
  key: string;
  data: string;
}

function taps(context: common.UIAbilityContext): preferences.Preferences {
  return preferences.getPreferencesSync(context, { name: 'ocira_notification_taps' });
}

function readTaps(store: preferences.Preferences): Tap[] {
  return JSON.parse(store.getSync('pending', '[]') as string) as Tap[];
}

let notificationId = Date.now() % 1000000000;

export async function notify(context: common.UIAbilityContext, title: string, body: string, data: string): Promise<void> {
  if (!(await notificationManager.isNotificationEnabled())) throw new Error('通知权限未开启');
  const id = ++notificationId;
  const key = util.generateRandomUUID();
  const agent = await wantAgent.getWantAgent({
    wants: [{ bundleName: context.abilityInfo.bundleName, abilityName: 'EntryAbility', parameters: { ociraTap: key } }],
    actionType: wantAgent.OperationType.START_ABILITY,
    requestCode: id,
    actionFlags: [wantAgent.WantAgentFlags.CONSTANT_FLAG, wantAgent.WantAgentFlags.ONE_TIME_FLAG]
  });
  const store = taps(context);
  const pending = readTaps(store);
  const tap: Tap = { key, data: data.length <= 1536 ? data : '{}' };
  pending.push(tap);
  while (pending.length > 1 && JSON.stringify(pending).length > 6000) pending.shift();
  store.putSync('pending', JSON.stringify(pending));
  await store.flush();
  await notificationManager.publish({
    id: id, wantAgent: agent, tapDismissed: true,
    content: {
      notificationContentType: notificationManager.ContentType.NOTIFICATION_CONTENT_BASIC_TEXT,
      normal: { title: title, text: body }
    }
  });
}

export async function notificationToken(): Promise<string> {
  if (!(await notificationManager.isNotificationEnabled())) throw new Error('通知权限未开启');
  try {
    const token = await pushService.getToken();
    if (token) return token;
  } catch (e) {
    // Do not leak the token or provider diagnostics through the renderer.
  }
  throw new Error('华为推送服务未配置或暂不可用');
}

interface RemoteNavigation {
  type: string;
  taskId: string;
  approvalId?: string;
}

// The exported ability may receive untrusted Wants. Push Kit supplies flat
// parameters; forward only navigation identifiers, never commands or URLs.
function remoteTarget(want: Want): string | null {
  const type = want.parameters?.['type'];
  const task = want.parameters?.['taskId'];
  const approval = want.parameters?.['approvalId'];
  if (typeof type !== 'string') return null;
  if (type !== 'approval.required' && type !== 'plan.review_required' && type !== 'task.finished') return null;
  if (typeof task !== 'string' || !/^[A-Za-z0-9_-]{1,192}$/.test(task)) return null;
  const target: RemoteNavigation = { type: type, taskId: task };
  if (typeof approval === 'string' && /^[A-Za-z0-9_-]{1,192}$/.test(approval)) target.approvalId = approval;
  return JSON.stringify(target);
}

export class Lifecycle {
  private listener?: (active: boolean) => void;
  private foreground: boolean = true;

  isActive(): boolean {
    return this.foreground;
  }

  setListener(listener?: (active: boolean) => void): void {
    this.listener = listener;
  }

  update(active: boolean): void {
    if (this.foreground === active) return;
    this.foreground = active;
    this.listener?.(active);
  }
}

export const lifecycle = new Lifecycle();
interface NavigationEvent {
  name: string;
  data: string;
}

export function navigationPath(uri: string): string | null {
  if (uri.length > 1024 || !uri.startsWith('ocira://')) return null;
  const path = '/' + uri.slice(8).replace(/^\//, '').split(/[?#]/)[0];
  if (/^\/(tasks|terminals|settings|computer|pair|memories|chats)?$/.test(path)) return path;
  if (/^\/(task|terminal)\/[A-Za-z0-9_-]{1,192}$/.test(path)) return path;
  if (/^\/cloud-task\/[A-Za-z0-9_-]{1,192}\/[A-Za-z0-9_-]{1,192}$/.test(path)) return path;
  return null;
}

class Inbox {
  private waiting?: NavigationEvent;
  private send?: (name: string, data: string) => void;

  receive(context: common.UIAbilityContext, want: Want): void {
    const path = navigationPath(want.uri || '');
    if (path !== null) {
      this.forward(JSON.stringify(path), 'deeplink');
      return;
    }
    const key = want.parameters?.['ociraTap'];
    if (typeof key !== 'string') {
      const target = remoteTarget(want);
      if (target !== null) this.forward(target);
      return;
    }
    const store = taps(context);
    const pending = readTaps(store);
    const tap = pending.find((item: Tap) => item.key === key);
    if (!tap) return;
    store.putSync('pending', JSON.stringify(pending.filter((item: Tap) => item.key !== key)));
    store.flush().catch(() => {});
    this.forward(tap.data);
  }

  private forward(data: string, name: string = 'notification'): void {
    if (this.send) this.send(name, data);
    else this.waiting = { name, data };
  }

  listen(send: (name: string, data: string) => void): void {
    this.send = send;
    if (this.waiting) send(this.waiting.name, this.waiting.data);
    this.waiting = undefined;
  }

  detach(): void {
    this.send = undefined;
  }
}

export const inbox = new Inbox();
