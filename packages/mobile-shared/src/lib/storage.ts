import AsyncStorage from "@react-native-async-storage/async-storage";
import * as SecureStore from "expo-secure-store";

/**
 * 本机存储分两层：
 * - prefs：非敏感偏好（外观、服务器地址、上次选择的模型），落 AsyncStorage；
 * - secure：会话双 Token 与远控配对密钥，落 Keychain（expo-secure-store）。
 */

const PREF_PREFIX = "myagent.pref.";

type StorageOptions = { throwOnError?: boolean };

export const prefs = {
  async get<T>(key: string, fallback: T, options?: StorageOptions): Promise<T> {
    try {
      const raw = await AsyncStorage.getItem(`${PREF_PREFIX}${key}`);
      return raw === null ? fallback : (JSON.parse(raw) as T);
    } catch (error) {
      if (options?.throwOnError) throw error;
      return fallback;
    }
  },
  async set(key: string, value: unknown): Promise<void> {
    try {
      await AsyncStorage.setItem(`${PREF_PREFIX}${key}`, JSON.stringify(value));
    } catch {
      // 写入失败只影响本次会话的偏好记忆，不阻断主流程
    }
  }
};

export const secure = {
  async get(key: string, options?: StorageOptions): Promise<string | null> {
    try {
      return await SecureStore.getItemAsync(key);
    } catch (error) {
      if (options?.throwOnError) throw error;
      return null;
    }
  },
  async set(key: string, value: string): Promise<void> {
    await SecureStore.setItemAsync(key, value);
  },
  async remove(key: string, options?: StorageOptions): Promise<void> {
    try {
      await SecureStore.deleteItemAsync(key);
    } catch (error) {
      if (options?.throwOnError) throw error;
      // 条目本就不存在时忽略
    }
  }
};
