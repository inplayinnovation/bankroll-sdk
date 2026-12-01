// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import type { MotionReading } from '../src/index';

// The module keeps the one reading session. A clean module per test, started
// the way an app starts it.
async function load() {
  vi.resetModules();
  const module = await import('../src/index');
  void module.bankroll.init();
  return module.bankroll;
}

const IPHONE_USER_AGENT =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';
const PIXEL_USER_AGENT =
  'Mozilla/5.0 (Linux; Android 17; Pixel 6; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/157.0.8103.50 Mobile Safari/537.36';
const FIRST_READING_TIMEOUT_MS = 1500;

// What the iPhone and the Pixel sent on 2026-11-30, flat on a table with the
// screen up: the same position, opposite signs, and `interval` in other units.
const WEBKIT_FLAT = {
  acceleration: { x: 0.5, y: -0.25, z: 0 },
  accelerationIncludingGravity: { x: 0.43, y: 0.59, z: -9.75 },
  rotationRate: { alpha: 1, beta: 2, gamma: 3 },
  interval: 0.5,
};
const CHROMIUM_FLAT = {
  acceleration: { x: -0.5, y: 0.25, z: 0 },
  accelerationIncludingGravity: { x: -0.43, y: -0.59, z: 9.75 },
  rotationRate: { alpha: 1, beta: 2, gamma: 3 },
  interval: 500,
};
const FLAT_READING: MotionReading = {
  acceleration: { x: -0.5, y: 0.25, z: 0 },
  accelerationIncludingGravity: { x: -0.43, y: -0.59, z: 9.75 },
  rotationRate: { x: 1, y: 2, z: 3 },
  orientation: null,
  interval: 500,
};
const NO_SENSOR = { acceleration: null, accelerationIncludingGravity: null, rotationRate: null, interval: 16 };

type HostMotion = ReturnType<typeof vi.fn>;

function setHost(motion?: HostMotion): void {
  (window as unknown as { bankroll?: unknown }).bankroll = {
    version: motion ? '7' : '6',
    identity: vi.fn(),
    pay: vi.fn(),
    ...(motion ? { motion } : {}),
  };
}

// The browser's two constructors. `requestPermission` is there in WebKit and
// in a current Chromium, and missing in an older one.
function setBrowser({ requestPermission, userAgent }: { requestPermission?: () => Promise<string>; userAgent: string }): void {
  vi.stubGlobal('DeviceMotionEvent', requestPermission ? { requestPermission } : {});
  vi.stubGlobal('DeviceOrientationEvent', requestPermission ? { requestPermission } : {});
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(userAgent);
}

const send = (type: string, fields: object) => window.dispatchEvent(Object.assign(new Event(type), fields));

// start() listens only after the permission is answered. Resolves once it does.
async function listening(): Promise<void> {
  await vi.waitFor(() => {
    expect(addListener.mock.calls.some(([type]) => type === 'devicemotion')).toBe(true);
  });
}

let addListener: MockInstance;

beforeEach(() => {
  delete (window as unknown as { bankroll?: unknown }).bankroll;
  addListener = vi.spyOn(window, 'addEventListener');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('motion, with the Bankroll app’s help', () => {
  it('asks through the Bankroll app and never through the browser', async () => {
    const motion = vi.fn().mockResolvedValue({ permission: 'granted', platform: 'ios' });
    const requestPermission = vi.fn().mockResolvedValue('granted');
    setHost(motion);
    setBrowser({ requestPermission, userAgent: IPHONE_USER_AGENT });
    const bankroll = await load();

    const started = bankroll.motion.start(() => undefined);
    await listening();
    send('devicemotion', WEBKIT_FLAT);

    await expect(started).resolves.toBe('granted');
    expect(motion).toHaveBeenCalledWith({ action: 'start' });
    expect(requestPermission).not.toHaveBeenCalled();
  });

  it('turns an iPhone’s numbers into the specification’s', async () => {
    setHost(vi.fn().mockResolvedValue({ permission: 'granted', platform: 'ios' }));
    setBrowser({ userAgent: IPHONE_USER_AGENT });
    const bankroll = await load();
    const readings: MotionReading[] = [];

    const started = bankroll.motion.start((reading) => readings.push(reading));
    await listening();
    send('devicemotion', WEBKIT_FLAT);
    await started;

    expect(readings).toEqual([FLAT_READING]);
  });

  it('leaves an Android phone’s numbers as they are', async () => {
    setHost(vi.fn().mockResolvedValue({ permission: 'granted', platform: 'android' }));
    setBrowser({ userAgent: PIXEL_USER_AGENT });
    const bankroll = await load();
    const readings: MotionReading[] = [];

    const started = bankroll.motion.start((reading) => readings.push(reading));
    await listening();
    send('devicemotion', CHROMIUM_FLAT);
    await started;

    expect(readings).toEqual([FLAT_READING]);
  });

  it('believes the Bankroll app about the phone, not the user agent', async () => {
    setHost(vi.fn().mockResolvedValue({ permission: 'granted', platform: 'android' }));
    setBrowser({ userAgent: IPHONE_USER_AGENT });
    const bankroll = await load();
    const readings: MotionReading[] = [];

    const started = bankroll.motion.start((reading) => readings.push(reading));
    await listening();
    send('devicemotion', CHROMIUM_FLAT);
    await started;

    expect(readings).toEqual([FLAT_READING]);
  });

  it('adds how the phone is turned, once the phone has sent it', async () => {
    setHost(vi.fn().mockResolvedValue({ permission: 'granted', platform: 'android' }));
    setBrowser({ userAgent: PIXEL_USER_AGENT });
    const bankroll = await load();
    const readings: MotionReading[] = [];

    const started = bankroll.motion.start((reading) => readings.push(reading));
    await listening();
    send('devicemotion', CHROMIUM_FLAT);
    send('deviceorientation', { alpha: 270, beta: 2.3, gamma: 1.2 });
    send('devicemotion', CHROMIUM_FLAT);
    await started;

    expect(readings.map((reading) => reading.orientation)).toEqual([null, { alpha: 270, beta: 2.3, gamma: 1.2 }]);
  });

  it('answers denied, and tells the Bankroll app to stop, when the player refuses', async () => {
    const motion = vi.fn().mockResolvedValue({ permission: 'denied', platform: 'ios' });
    setHost(motion);
    setBrowser({ userAgent: IPHONE_USER_AGENT });
    const bankroll = await load();
    const listener = vi.fn();

    await expect(bankroll.motion.start(listener)).resolves.toBe('denied');
    send('devicemotion', WEBKIT_FLAT);

    expect(listener).not.toHaveBeenCalled();
    expect(motion.mock.calls).toEqual([[{ action: 'start' }], [{ action: 'stop' }]]);
  });

  it('asks the browser when the Bankroll app refuses the call itself', async () => {
    const requestPermission = vi.fn().mockResolvedValue('granted');
    const motion = vi.fn().mockRejectedValue(new Error('Unsupported bankroll request: bankroll:motion'));
    setHost(motion);
    setBrowser({ requestPermission, userAgent: PIXEL_USER_AGENT });
    const bankroll = await load();

    const started = bankroll.motion.start(() => undefined);
    await listening();
    send('devicemotion', CHROMIUM_FLAT);

    await expect(started).resolves.toBe('granted');
    expect(requestPermission).toHaveBeenCalled();
    // The Bankroll app started nothing, so there is nothing to tell it to stop.
    expect(motion).toHaveBeenCalledTimes(1);
  });

  it('stop() ends the readings and tells the Bankroll app', async () => {
    const motion = vi.fn().mockResolvedValue({ permission: 'granted', platform: 'android' });
    setHost(motion);
    setBrowser({ userAgent: PIXEL_USER_AGENT });
    const bankroll = await load();
    const listener = vi.fn();

    const started = bankroll.motion.start(listener);
    await listening();
    send('devicemotion', CHROMIUM_FLAT);
    await started;
    bankroll.motion.stop();
    send('devicemotion', CHROMIUM_FLAT);

    expect(listener).toHaveBeenCalledTimes(1);
    expect(motion).toHaveBeenLastCalledWith({ action: 'stop' });
  });

  it('a second start() takes the place of the first', async () => {
    setHost(vi.fn().mockResolvedValue({ permission: 'granted', platform: 'android' }));
    setBrowser({ userAgent: PIXEL_USER_AGENT });
    const bankroll = await load();
    const first = vi.fn();
    const second = vi.fn();

    const startedFirst = bankroll.motion.start(first);
    await listening();
    send('devicemotion', CHROMIUM_FLAT);
    await startedFirst;
    addListener.mockClear();
    const startedSecond = bankroll.motion.start(second);
    await listening();
    send('devicemotion', CHROMIUM_FLAT);
    await startedSecond;

    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });
});

describe('motion, with no help from the Bankroll app', () => {
  it('asks the browser before start() returns, while the tap is handled', async () => {
    const requestPermission = vi.fn().mockResolvedValue('granted');
    setHost();
    setBrowser({ requestPermission, userAgent: IPHONE_USER_AGENT });
    const bankroll = await load();

    const started = bankroll.motion.start(() => undefined);
    // Both events' permission, and before anything was awaited.
    expect(requestPermission).toHaveBeenCalledTimes(2);

    await listening();
    send('devicemotion', WEBKIT_FLAT);
    await expect(started).resolves.toBe('granted');
  });

  it('knows an iPhone by its user agent', async () => {
    setHost();
    setBrowser({ requestPermission: () => Promise.resolve('granted'), userAgent: IPHONE_USER_AGENT });
    const bankroll = await load();
    const readings: MotionReading[] = [];

    const started = bankroll.motion.start((reading) => readings.push(reading));
    await listening();
    send('devicemotion', WEBKIT_FLAT);
    await started;

    expect(readings).toEqual([FLAT_READING]);
  });

  it('answers denied when WebKit refuses a call made with no tap', async () => {
    const refused = Object.assign(new Error('Requesting device motion access requires a user gesture to prompt'), {
      name: 'NotAllowedError',
    });
    setHost();
    setBrowser({ requestPermission: () => Promise.reject(refused), userAgent: IPHONE_USER_AGENT });
    const bankroll = await load();

    await expect(bankroll.motion.start(() => undefined)).resolves.toBe('denied');
  });

  it('needs no permission in a browser that has no such call', async () => {
    setBrowser({ userAgent: PIXEL_USER_AGENT });
    const bankroll = await load();
    const readings: MotionReading[] = [];

    const started = bankroll.motion.start((reading) => readings.push(reading));
    await listening();
    send('devicemotion', CHROMIUM_FLAT);

    await expect(started).resolves.toBe('granted');
    expect(readings).toEqual([FLAT_READING]);
  });

  it('keeps the screen on itself where the browser allows it, until stop()', async () => {
    const release = vi.fn().mockResolvedValue(undefined);
    const request = vi.fn().mockResolvedValue({ release });
    setBrowser({ userAgent: PIXEL_USER_AGENT });
    vi.stubGlobal('navigator', Object.assign(navigator, { wakeLock: { request } }));
    const bankroll = await load();

    const started = bankroll.motion.start(() => undefined);
    await listening();
    send('devicemotion', CHROMIUM_FLAT);
    await started;
    expect(request).toHaveBeenCalledWith('screen');
    bankroll.motion.stop();

    expect(release).toHaveBeenCalledTimes(1);
    delete (navigator as unknown as { wakeLock?: unknown }).wakeLock;
  });
});

describe('motion, where no sensor answers', () => {
  it('is unavailable in a browser without the event', async () => {
    vi.stubGlobal('DeviceMotionEvent', undefined);
    const bankroll = await load();

    await expect(bankroll.motion.start(() => undefined)).resolves.toBe('unavailable');
  });

  it('is unavailable at once when the browser sends its one empty event', async () => {
    const motion = vi.fn().mockResolvedValue({ permission: 'granted', platform: 'android' });
    setHost(motion);
    setBrowser({ userAgent: PIXEL_USER_AGENT });
    const bankroll = await load();
    const listener = vi.fn();

    const started = bankroll.motion.start(listener);
    await listening();
    send('devicemotion', NO_SENSOR);

    await expect(started).resolves.toBe('unavailable');
    expect(listener).not.toHaveBeenCalled();
    expect(motion).toHaveBeenLastCalledWith({ action: 'stop' });
    // Nothing is left running.
    send('devicemotion', CHROMIUM_FLAT);
    expect(listener).not.toHaveBeenCalled();
  });

  it('is unavailable when no reading comes in time', async () => {
    setBrowser({ userAgent: PIXEL_USER_AGENT });
    const bankroll = await load();
    vi.useFakeTimers();

    const started = bankroll.motion.start(() => undefined);
    await vi.advanceTimersByTimeAsync(FIRST_READING_TIMEOUT_MS);

    await expect(started).resolves.toBe('unavailable');
  });

  it('stop() is harmless when nothing runs', async () => {
    const bankroll = await load();

    expect(() => bankroll.motion.stop()).not.toThrow();
  });
});
