export type WelcomeState = { account: string | null; dismissed: boolean };

export const INITIAL_WELCOME: WelcomeState = { account: null, dismissed: false };

/** One welcome per sign-in or restored session at cold launch; refresh does not replay it. */
export function syncWelcomeAccount(state: WelcomeState, account: string | null): WelcomeState {
  return state.account === account ? state : { account, dismissed: false };
}

export function dismissWelcome(state: WelcomeState, account: string): WelcomeState {
  return state.account === account ? { account, dismissed: true } : state;
}

export const WELCOME_STEPS = [
  { start: 80, draw: 790, marks: 0 },
  { start: 680, draw: 260, marks: 100 },
  { start: 930, draw: 575, marks: 90 }
] as const;
export const WELCOME_HOLD_UNTIL = 1740;
export const WELCOME_END = 1980;
export const WELCOME_REDUCED_END = 700;

// Waiting for the code, preference, navigation or native layout is NOT playback time.
export const WELCOME_LOAD_LIMIT = 3000;
export const WELCOME_PLAY_LIMIT = 6000;
const MAX_FRAME_ADVANCE = 64;

/** Keep the pen position across foreground changes. Never jump a whole word on a slow frame. */
export function createWelcomeClock() {
  let elapsed = 0;
  let staticMode = false;
  return {
    play(reduced: boolean, draw: (ms: number) => void, finish: () => void) {
      if (reduced && !staticMode) {
        staticMode = true;
        elapsed = 0;
      }
      const duration = staticMode ? WELCOME_REDUCED_END : WELCOME_END;
      let previous: number | undefined;
      let frame: number;
      let stopped = false;
      const complete = () => {
        if (stopped) return;
        stop();
        finish();
      };
      const tick = (now: number) => {
        if (stopped) return;
        const delta = Math.max(0, now - (previous ?? now));
        previous = now;
        elapsed = Math.min(duration, elapsed + Math.min(delta, MAX_FRAME_ADVANCE));
        if (!staticMode) draw(elapsed);
        if (elapsed === duration) complete();
        else frame = requestAnimationFrame(tick);
      };
      const deadline = setTimeout(complete, WELCOME_PLAY_LIMIT);
      const stop = () => {
        stopped = true;
        clearTimeout(deadline);
        cancelAnimationFrame(frame);
      };
      frame = requestAnimationFrame(tick);
      return stop;
    }
  };
}
