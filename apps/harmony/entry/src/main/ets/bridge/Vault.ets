import { common } from '@kit.AbilityKit';
import { preferences } from '@kit.ArkData';
import { util } from '@kit.ArkTS';
import { asset } from '@kit.AssetStoreKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { cryptoFramework } from '@kit.CryptoArchitectureKit';

const ROOT_ALIAS = 'ocira.mobile.secrets.v1';
const GATEWAY = 'myagent.pref.server-url';
const encoder = util.TextEncoder.create();
const b64 = new util.Base64Helper();

function queryForRoot(): asset.AssetMap {
  const query: asset.AssetMap = new Map<asset.Tag, asset.Value>();
  query.set(asset.Tag.ALIAS, encoder.encodeInto(ROOT_ALIAS));
  query.set(asset.Tag.RETURN_TYPE, asset.ReturnType.ALL);
  return query;
}

// Asset Store keeps the device-only wrapping key, not the session JSON:
// account metadata and pairing indexes can exceed a single asset's size.
async function loadKey(create: boolean): Promise<Uint8Array> {
  try {
    const rows = await asset.query(queryForRoot());
    if (rows.length) {
      const key = rows[0].get(asset.Tag.SECRET);
      if (key instanceof Uint8Array && key.length === 32) return key;
      throw new Error('无效的安全存储密钥');
    }
  } catch (e) {
    if ((e as BusinessError).code !== asset.ErrorCode.NOT_FOUND) throw e as Error;
  }
  if (!create) throw new Error('无法读取本机安全存储密钥');
  const fields: asset.AssetMap = new Map<asset.Tag, asset.Value>();
  fields.set(asset.Tag.ALIAS, encoder.encodeInto(ROOT_ALIAS));
  fields.set(asset.Tag.ACCESSIBILITY, asset.Accessibility.DEVICE_FIRST_UNLOCKED);
  fields.set(asset.Tag.CONFLICT_RESOLUTION, asset.ConflictResolution.THROW_ERROR);
  const key = (await cryptoFramework.createRandom().generateRandom(32)).data;
  fields.set(asset.Tag.SECRET, key);
  try {
    await asset.add(fields);
  } catch (e) {
    // Another write may have won the first-use race. Never replace an existing key.
    if ((e as BusinessError).code !== asset.ErrorCode.DUPLICATED) throw e as Error;
  } finally {
    key.fill(0);
  }
  return loadKey(false);
}

async function crypt(name: string, bytes: Uint8Array, encrypt: boolean): Promise<Uint8Array> {
  if (!encrypt && bytes.length < 28) throw new Error('安全存储内容损坏');
  const raw = await loadKey(encrypt);
  const generator = cryptoFramework.createSymKeyGenerator('AES256');
  const key = await generator.convertKey({ data: raw }).finally(() => { raw.fill(0); });
  try {
    const iv = encrypt ? (await cryptoFramework.createRandom().generateRandom(12)).data : bytes.slice(0, 12);
    const params: cryptoFramework.GcmParamsSpec = {
      algName: 'GcmParamsSpec',
      iv: { data: iv },
      aad: { data: encoder.encodeInto(name) },
      authTag: { data: encrypt ? new Uint8Array(16) : bytes.slice(-16) }
    };
    const cipher = cryptoFramework.createCipher('AES256|GCM');
    await cipher.init(encrypt ? cryptoFramework.CryptoMode.ENCRYPT_MODE : cryptoFramework.CryptoMode.DECRYPT_MODE,
      key, params);
    const result = await cipher.doFinal({ data: encrypt ? bytes : bytes.slice(12, -16) });
    if (!encrypt) return result.data;
    // doFinal appends the 16-byte authentication tag.
    const stored = new Uint8Array(iv.length + result.data.length);
    stored.set(iv);
    stored.set(result.data, iv.length);
    return stored;
  } finally {
    key.clearMem();
  }
}

export class Vault {
  private store: preferences.Preferences;

  constructor(context: common.UIAbilityContext) {
    this.store = preferences.getPreferencesSync(context, { name: 'ocira_mobile_v1' });
  }

  gateway(): string {
    return this.store.getSync(GATEWAY, '') as string;
  }

  private associatedData(key: string): string {
    // A session encrypted for a self-hosted gateway must not be replayed to
    // another origin after a preference restore or interrupted server change.
    return key === 'myagent.cloud-session' ? key + ':' + this.gateway() : key;
  }

  private validate(key: string, secure: boolean): void {
    const valid = secure ?
      /^myagent\.(cloud-session|pairing-index|pairing\.[A-Za-z0-9._-]+)$/.test(key) :
      /^myagent\.pref\.[A-Za-z0-9._-]+$/.test(key);
    if (!valid || key.length > preferences.MAX_KEY_LENGTH) throw new Error('无效的存储项');
  }

  async get(key: string, secure: boolean): Promise<string | null> {
    this.validate(key, secure);
    if (!this.store.hasSync(key)) return null;
    if (!secure) return this.store.getSync(key, '') as string;
    const chunks = this.store.getSync(key, new Array<string>()) as string[];
    const plain = await crypt(this.associatedData(key), b64.decodeSync(chunks.join('')), false);
    try {
      return util.TextDecoder.create('utf-8').decodeToString(plain);
    } finally {
      plain.fill(0);
    }
  }

  async set(key: string, value: string, secure: boolean): Promise<void> {
    this.validate(key, secure);
    if (secure) {
      const data = encoder.encodeInto(value);
      if (data.length > 256 * 1024) throw new Error('安全存储项过大');
      const encoded = await b64.encodeToString(await crypt(this.associatedData(key), data, true).finally(() => { data.fill(0); }));
      const chunks = new Array<string>();
      for (let i = 0; i < encoded.length; i += 4096) chunks.push(encoded.slice(i, i + 4096));
      this.store.putSync(key, chunks);
    } else {
      const previous = this.store.getSync(key, '') as string;
      this.store.putSync(key, value);
      try {
        await this.store.flush();
      } catch (e) {
        if (previous) this.store.putSync(key, previous);
        else this.store.deleteSync(key);
        throw new Error('未能保存偏好设置');
      }
      return;
    }
    await this.store.flush();
  }

  async remove(key: string, secure: boolean): Promise<void> {
    this.validate(key, secure);
    this.store.deleteSync(key);
    await this.store.flush();
  }
}
