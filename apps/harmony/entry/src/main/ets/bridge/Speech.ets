import { util } from '@kit.ArkTS';
import { speechRecognizer } from '@kit.CoreSpeechKit';

interface SpeechError {
  error: string;
  message: string;
}
interface Alternative {
  transcript: string;
}
interface Transcript {
  results: Alternative[];
  isFinal: boolean;
}

// One session at a time. Starting an engine is asynchronous, so an abort or
// background transition can arrive before the engine becomes available.
export class Speech {
  private engine?: speechRecognizer.SpeechRecognitionEngine;
  private session = '';
  private timer: number = -1;
  private emit: (name: string, payload: string) => void;

  constructor(emit: (name: string, payload: string) => void) {
    this.emit = emit;
  }

  async start(lang: string): Promise<void> {
    this.abort();
    if (lang && !lang.startsWith('zh')) throw new Error('当前鸿蒙系统听写仅支持中文');
    const id = util.generateRandomUUID();
    this.session = id;
    try {
      const engine = await speechRecognizer.createEngine({
        language: 'zh-CN', online: 1, extraParams: { 'locate': 'CN', 'recognizerMode': 'short' }
      });
      if (this.session !== id) {
        engine.shutdown();
        return;
      }
      this.engine = engine;
      const listener: speechRecognizer.RecognitionListener = {
        onStart: (session: string, message: string) => {
          if (session === this.session) this.emit('speech.start', '{}');
        },
        onEvent: (session: string, code: number, message: string) => {
          // The offline recognizer exposes VAD boundaries rather than raw microphone amplitude.
          if (session === this.session && (code === 1 || code === 3)) {
            this.emit('speech.volumechange', code === 1 ? '{"value":6}' : '{"value":0}');
          }
        },
        onResult: (session: string, result: speechRecognizer.SpeechRecognitionResult) => {
          if (session !== this.session || !result.result) return;
          const alternative: Alternative = { transcript: result.result };
          const transcript: Transcript = { isFinal: result.isFinal === true, results: [alternative] };
          this.emit('speech.result', JSON.stringify(transcript));
        },
        onComplete: (session: string, message: string) => {
          if (session === this.session) this.release(false);
        },
        onError: (session: string, code: number, message: string) => {
          if (session !== this.session) return;
          const denied = code === 1002200012;
          const error: SpeechError = {
            error: denied ? 'not-allowed' : 'service',
            message: denied ? '请开启麦克风权限' : '系统听写暂不可用，请检查离线语音包'
          };
          this.emit('speech.error', JSON.stringify(error));
          this.release(false);
        }
      };
      engine.setListener(listener);
      engine.startListening({
        sessionId: id,
        audioInfo: { audioType: 'pcm', sampleRate: 16000, soundChannel: 1, sampleBit: 16 },
        extraParams: { 'recognitionMode': 0 }
      });
      this.timer = setTimeout(() => this.stop(), 59000);
    } catch (e) {
      if (this.session === id) {
        this.release(true, false);
        throw new Error('请在系统设置中检查中文离线语音包及麦克风权限');
      }
    }
  }

  stop(): void {
    if (!this.engine) {
      this.abort();
      return;
    }
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.abort(), 3000);
    try {
      this.engine.finish(this.session);
    } catch (e) {
      this.abort();
    }
  }

  abort(): void {
    this.release(true);
  }

  private release(cancel: boolean, emit: boolean = true): void {
    clearTimeout(this.timer);
    const id = this.session;
    const engine = this.engine;
    this.session = '';
    this.engine = undefined;
    if (engine) {
      if (cancel) {
        try { engine.cancel(id); } catch (e) { /* The engine may already be stopped. */ }
      }
      try { engine.shutdown(); } catch (e) { /* Nothing remains active. */ }
    }
    if (id && emit) this.emit('speech.end', '{}');
  }
}
