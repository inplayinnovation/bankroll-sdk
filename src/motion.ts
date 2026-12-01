// The phone's motion sensors, for an app the player steers by moving the phone.
//
// A browser gives a page these numbers itself, as the DOM events
// `devicemotion` and `deviceorientation`. The phones do not agree on them.
// Measured inside the Bankroll app on 2026-11-30, on an iPhone (iOS 18.7) and
// a Pixel 6 (Android 17, WebView 157):
//
// - WebKit gives both accelerations with the opposite sign to the W3C
//   specification, on all three axes. Chromium follows the specification.
// - WebKit gives `interval` in seconds. Chromium gives milliseconds.
// - WebKit sends no event until DeviceMotionEvent.requestPermission() is
//   answered, and a page may ask only while a tap is handled. The Bankroll
//   app can ask for the page with no tap.
// - Chromium's WebView sends no event until the page has focus, which the
//   player's first touch gives it. The Bankroll app can give it focus.
// - WebKit refuses navigator.wakeLock inside an app, so there only the
//   Bankroll app can keep the screen on.
//
// startMotion() hides all of it: one call, the specification's numbers on
// every phone, and the Bankroll app's help where the Bankroll app has its
// `motion` method (found by its presence, like every newer method).

const MOTION_EVENT = 'devicemotion';
const ORIENTATION_EVENT = 'deviceorientation';
const MOTION_CONSTRUCTOR = 'DeviceMotionEvent';
const ORIENTATION_CONSTRUCTOR = 'DeviceOrientationEvent';

const STATUS_GRANTED = 'granted';
const STATUS_DENIED = 'denied';
const STATUS_UNAVAILABLE = 'unavailable';

const ACTION_START = 'start';
const ACTION_STOP = 'stop';
const PLATFORM_IOS = 'ios';
const WAKE_LOCK_SCREEN = 'screen';

// How long the first reading may take. A phone sends it within a few
// milliseconds of the permission; a computer has no sensor and sends none.
const FIRST_READING_TIMEOUT_MS = 1500;
const SECONDS_TO_MS = 1000;
// No sensor reports faster than once a millisecond, so a smaller `interval`
// is WebKit's, in seconds.
const SHORTEST_INTERVAL_MS = 1;
const FLIPPED = -1;
const AS_SENT = 1;

/** One value for each axis of the phone: x to the right of the screen, y to its top, z out of the screen toward the player. */
export interface MotionVector {
  x: number;
  y: number;
  z: number;
}

/** How the phone is turned, in degrees: `alpha` around z, `beta` around x (front to back), `gamma` around y (left to right). */
export interface MotionOrientation {
  alpha: number;
  beta: number;
  gamma: number;
}

/** One reading of the phone's motion sensors. The numbers mean the same on every phone. */
export interface MotionReading {
  /** Acceleration in m/s², with gravity taken out. Null on a phone that cannot separate the two. */
  acceleration: MotionVector | null;
  /**
   * Acceleration in m/s², gravity included. A phone that lies flat on a table
   * with its screen up reads about z = +9.81. Held upright it reads about
   * y = +9.81. Tilt it to the right and x goes negative.
   */
  accelerationIncludingGravity: MotionVector | null;
  /** How fast the phone turns around each axis, in degrees a second. */
  rotationRate: MotionVector | null;
  /** How the phone is turned. Null until the phone has sent it. */
  orientation: MotionOrientation | null;
  /** The time between two readings, in milliseconds. */
  interval: number;
}

/**
 * How start() ended.
 *   'granted'     — readings arrive at your listener.
 *   'denied'      — the player or the phone refused. No reading will come.
 *   'unavailable' — no motion sensor answers here: a computer, a server render.
 */
export type MotionStatus =
  | typeof STATUS_GRANTED
  | typeof STATUS_DENIED
  | typeof STATUS_UNAVAILABLE;

export type MotionListener = (reading: MotionReading) => void;

/** What this module asks of window.bankroll: the one method, when the Bankroll app has it. */
export interface MotionHost {
  motion?(input: { action: typeof ACTION_START | typeof ACTION_STOP }): Promise<{
    permission?: string;
    platform?: string;
  } | void>;
}

type Permission = typeof STATUS_GRANTED | typeof STATUS_DENIED;
type HostMotion = NonNullable<MotionHost['motion']>;
type PermissionGate = { requestPermission?: () => Promise<string> };
type Axes = { x: number | null; y: number | null; z: number | null };
type Rates = { alpha: number | null; beta: number | null; gamma: number | null };

const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

// The browser's constructor for one of the two events, or undefined where
// the browser has none: a server render, an old desktop browser.
const gate = (name: typeof MOTION_CONSTRUCTOR | typeof ORIENTATION_CONSTRUCTOR): PermissionGate | undefined =>
  (globalThis as unknown as Record<string, PermissionGate | undefined>)[name];

// WebKit on an iPhone or an iPad, read from the browser when the Bankroll app
// does not say which phone this is. An iPad calls itself a Mac and has a
// touch screen.
function isAppleWebKit(): boolean {
  const { maxTouchPoints, platform, userAgent } = navigator;
  return /iPhone|iPad|iPod/.test(userAgent) || (platform === 'MacIntel' && maxTouchPoints > 1);
}

// Asks the browser itself. Both calls start before this function returns, so
// they run in the caller's own turn: WebKit lets a page ask only while a tap
// is handled, and answers anything else with a NotAllowedError.
function askBrowser(): Promise<Permission> {
  const motion = gate(MOTION_CONSTRUCTOR);
  if (typeof motion?.requestPermission !== 'function') {
    // No gate in this browser: its events need no permission.
    return Promise.resolve(STATUS_GRANTED);
  }
  const asked = motion.requestPermission();
  const orientation = gate(ORIENTATION_CONSTRUCTOR);
  // One answer covers both events. The second call only joins the first.
  if (typeof orientation?.requestPermission === 'function') orientation.requestPermission().catch(() => undefined);
  return asked.then(
    (state): Permission => (state === STATUS_GRANTED ? STATUS_GRANTED : STATUS_DENIED),
    (): Permission => STATUS_DENIED
  );
}

// Asks through the Bankroll app, which needs no tap, gives the page focus and
// keeps the screen on. Null when the Bankroll app refused the call itself: the
// browser is asked then, as under a Bankroll app without the method.
async function askHost(motion: HostMotion): Promise<{ permission: Permission; flips: boolean } | null> {
  try {
    const answer = await motion({ action: ACTION_START });
    return {
      permission: answer?.permission === STATUS_GRANTED ? STATUS_GRANTED : STATUS_DENIED,
      flips: answer?.platform ? answer.platform === PLATFORM_IOS : isAppleWebKit(),
    };
  } catch {
    return null;
  }
}

// `+ 0` turns a negative zero into zero.
function vector(source: Axes | null | undefined, sign: number): MotionVector | null {
  if (!source || !isNumber(source.x) || !isNumber(source.y) || !isNumber(source.z)) return null;
  return { x: source.x * sign + 0, y: source.y * sign + 0, z: source.z * sign + 0 };
}

// The browsers name the three rates after angles, and both give them around
// x, y and z in that order.
function rates(source: Rates | null | undefined): MotionVector | null {
  if (!source || !isNumber(source.alpha) || !isNumber(source.beta) || !isNumber(source.gamma)) return null;
  return { x: source.alpha, y: source.beta, z: source.gamma };
}

function reading(event: DeviceMotionEvent, sign: number, orientation: MotionOrientation | null): MotionReading {
  const interval = isNumber(event.interval) ? event.interval : 0;
  return {
    acceleration: vector(event.acceleration, sign),
    accelerationIncludingGravity: vector(event.accelerationIncludingGravity, sign),
    rotationRate: rates(event.rotationRate),
    orientation,
    interval: interval < SHORTEST_INTERVAL_MS ? interval * SECONDS_TO_MS : interval,
  };
}

interface Listening {
  /** True once a reading with numbers has come; false when none can. */
  first: Promise<boolean>;
  end(): void;
}

function listen(listener: MotionListener, flips: boolean): Listening {
  const sign = flips ? FLIPPED : AS_SENT;
  let orientation: MotionOrientation | null = null;
  let resolveFirst: (readings: boolean) => void = () => undefined;
  const first = new Promise<boolean>((resolve) => {
    resolveFirst = resolve;
  });
  const patience = setTimeout(() => resolveFirst(false), FIRST_READING_TIMEOUT_MS);
  // The first answer is the one that counts; the wait for it ends with it.
  const answer = (readings: boolean) => {
    clearTimeout(patience);
    resolveFirst(readings);
  };

  const onOrientation = (event: DeviceOrientationEvent) => {
    if (isNumber(event.alpha) && isNumber(event.beta) && isNumber(event.gamma)) {
      orientation = { alpha: event.alpha, beta: event.beta, gamma: event.gamma };
    }
  };
  const onMotion = (event: DeviceMotionEvent) => {
    const current = reading(event, sign, orientation);
    // A browser with no sensor sends one event with nothing in it.
    if (!current.acceleration && !current.accelerationIncludingGravity && !current.rotationRate) {
      answer(false);
      return;
    }
    answer(true);
    listener(current);
  };

  window.addEventListener(ORIENTATION_EVENT, onOrientation);
  window.addEventListener(MOTION_EVENT, onMotion);
  return {
    first,
    end() {
      window.removeEventListener(ORIENTATION_EVENT, onOrientation);
      window.removeEventListener(MOTION_EVENT, onMotion);
      answer(false);
    },
  };
}

// Under a Bankroll app without the method, the page keeps the screen on as far
// as the browser lets it: Chromium does, WebKit refuses inside an app.
async function holdScreen(): Promise<{ release(): Promise<void> } | null> {
  try {
    return (await navigator.wakeLock?.request(WAKE_LOCK_SCREEN)) ?? null;
  } catch {
    return null;
  }
}

// One reading session at a time. `generation` moves on every start and stop,
// so a start that was overtaken while it waited knows it.
let generation = 0;
let endCurrent: (() => void) | null = null;

/** Stops the readings. Safe to call at any time, also when nothing runs. */
export function stopMotion(): void {
  generation += 1;
  endCurrent?.();
  endCurrent = null;
}

/**
 * Starts the readings. `host` is window.bankroll where a Bankroll app holds
 * the page, and `ready` is the SDK's start, which every call to the Bankroll
 * app waits for.
 */
export function startMotion(
  listener: MotionListener,
  host: MotionHost | undefined,
  ready: Promise<void>
): Promise<MotionStatus> {
  stopMotion();
  if (typeof window === 'undefined' || !gate(MOTION_CONSTRUCTOR)) return Promise.resolve(STATUS_UNAVAILABLE);
  const mine = generation;
  const hostMotion = typeof host?.motion === 'function' ? host.motion.bind(host) : null;
  // With no help from the Bankroll app, the browser is asked now, while the
  // caller's tap is still being handled.
  const fromBrowser = hostMotion ? null : askBrowser();

  const run = async (): Promise<MotionStatus> => {
    await ready;
    const helped = hostMotion ? await askHost(hostMotion) : null;
    const tellHostToStop = () => {
      if (helped) hostMotion?.({ action: ACTION_STOP }).catch(() => undefined);
    };
    const permission = helped ? helped.permission : await (fromBrowser ?? askBrowser());
    if (mine !== generation) {
      tellHostToStop();
      return STATUS_UNAVAILABLE;
    }
    if (permission !== STATUS_GRANTED) {
      tellHostToStop();
      return STATUS_DENIED;
    }

    const listening = listen(listener, helped ? helped.flips : isAppleWebKit());
    let screen: { release(): Promise<void> } | null = null;
    let ended = false;
    endCurrent = () => {
      ended = true;
      listening.end();
      tellHostToStop();
      screen?.release().catch(() => undefined);
    };
    if (!(await listening.first)) {
      // No reading came. If nothing else ended this session, end it here.
      if (mine === generation) stopMotion();
      return STATUS_UNAVAILABLE;
    }
    if (!helped) {
      screen = await holdScreen();
      if (ended) screen?.release().catch(() => undefined);
    }
    return ended ? STATUS_UNAVAILABLE : STATUS_GRANTED;
  };
  return run();
}
