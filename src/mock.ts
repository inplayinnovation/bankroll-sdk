import type { Json } from './matchmaking';
// A stand-in for the Bankroll host, for tests and for coding agents working in
// a plain browser. Two halves that must agree:
//
//   mockHostScript()  the browser half — defines window.bankroll the way the
//                     Bankroll app does, so the client SDK reports 'ready' and
//                     every call succeeds without a phone. Hand it to
//                     Playwright's addInitScript or Puppeteer's
//                     evaluateOnNewDocument.
//   mockSession() /   the server half — accepts that host's unsigned token, and
//   mock signatures   the made-up signatures its pay() returns, so the app's
//                     own routes run end to end. Matchmaking has a stand-in
//                     too: createMatchmaking pairs in this process instead of
//                     calling Bankroll (src/matchmaking-mock.ts).
//
// The browser half also talks to a simulator: a page on the developer's own
// computer that frames the app and shows what it asks of its host. See "The
// simulator" below.
//
// The server half is honoured ONLY when BANKROLL_MOCK=1 and NODE_ENV is not
// production. A production build never reads the flag, so a token or
// signature from this file is worthless against a deployment.
import { createHash, randomUUID } from 'node:crypto';

import type { PaymentSigner } from './payouts';
import type { BankrollSession } from './server';

export const MOCK_FLAG = 'BANKROLL_MOCK';
const ENABLED = '1';
const PRODUCTION = 'production';

/** True when the server half is switched on: BANKROLL_MOCK=1 outside production. */
export function mockEnabled(): boolean {
  return process.env.NODE_ENV !== PRODUCTION && process.env[MOCK_FLAG] === ENABLED;
}

// The claim that marks a token as this file's. A real token never carries it,
// and a verifying server never looks for it.
const MOCK_CLAIM = 'mock';
const MOCK_ISSUER = 'bankroll-mock';
const MOCK_HOST_VERSION = '4';
const TOKEN_TTL_SECONDS = 3600;
const MS_PER_SECOND = 1000;

/**
 * The test user's wallet: a valid Solana address, because the payout path
 * checks every recipient the way it always does, mock signer or not, and an
 * address that does not decode would make every payout to the test user
 * throw. It is off the ed25519 curve, so no private key for it exists: the
 * program-derived address of the seed "bankroll mock wallet" under the System
 * Program, which anyone can recompute.
 */
export const MOCK_WALLET = 'EE7KPsvdguwMrnpMBNgbwMkqnjTnFw2Mb2ZKZaRyxrYX';
/**
 * The player the mock's matchmaking pairs a lone ticket with after a few
 * seconds, so one tester sees a match. It never plays; the app resolves the
 * round the way it would for any opponent who does not.
 */
export const MOCK_OPPONENT = 'mock-opponent';
const DEFAULT_USERNAME = 'tester';
const DEFAULT_AGE = 30;
const DEFAULT_CASH_CENTS = 100_000;

export interface MockUser {
  /** The test user's wallet address. */
  wallet?: string;
  username?: string;
  /**
   * The verified age. `false` makes the user unverified, so the app's
   * identity gates can be exercised too.
   */
  age?: number | false;
  /** The session's region, e.g. "US-CA". */
  geo?: string;
}

export interface MockHostOptions extends MockUser {
  /**
   * The address the app's manifest declares under capabilities.payments. The
   * mock signature carries it, so the server's payee check passes for this
   * app and fails for any other — the same check a real payment faces.
   */
  payee: string;
  /** The test cash balance, in cents. */
  cashCents?: number;
}

const base64url = (value: object): string =>
  Buffer.from(JSON.stringify(value)).toString('base64url');

function decodeJson(segment: string | undefined): Record<string, unknown> | null {
  if (!segment) return null;
  try {
    const value: unknown = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * An unsigned token in the same shape as a real Bankroll session token, with
 * a `mock: true` claim. The client SDK reads `exp` and `kyc` from it exactly
 * as it would from a real one.
 */
export function mockToken(user: MockUser = {}): string {
  const now = Math.floor(Date.now() / MS_PER_SECOND);
  const age = user.age ?? DEFAULT_AGE;
  const payload = {
    [MOCK_CLAIM]: true,
    iss: MOCK_ISSUER,
    sub: user.wallet ?? MOCK_WALLET,
    username: user.username ?? DEFAULT_USERNAME,
    kyc: age === false ? false : { age },
    ...(user.geo ? { geo: user.geo } : {}),
    iat: now,
    exp: now + TOKEN_TTL_SECONDS,
  };
  return `${base64url({ alg: 'none', typ: 'JWT' })}.${base64url(payload)}.`;
}

/**
 * The session a mock token describes, or null for anything that is not one.
 * No signature is checked — there is none — so call this only behind
 * `mockEnabled()`. `getSession` from `@joinbankroll/sdk/next` already does.
 */
export function mockSession(token: string | null | undefined): BankrollSession | null {
  if (!token) return null;
  const payload = decodeJson(token.split('.')[1]);
  if (payload?.[MOCK_CLAIM] !== true) return null;
  const now = Math.floor(Date.now() / MS_PER_SECOND);
  const kyc = payload.kyc;
  const age = typeof kyc === 'object' && kyc !== null ? (kyc as { age?: unknown }).age : undefined;
  return {
    iss: MOCK_ISSUER,
    aud: typeof payload.aud === 'string' ? payload.aud : '',
    iat: typeof payload.iat === 'number' ? payload.iat : now,
    exp: typeof payload.exp === 'number' ? payload.exp : now + TOKEN_TTL_SECONDS,
    ...(typeof payload.geo === 'string' ? { geo: payload.geo } : {}),
    user: {
      wallet: typeof payload.sub === 'string' ? payload.sub : MOCK_WALLET,
      username: typeof payload.username === 'string' ? payload.username : DEFAULT_USERNAME,
      identity:
        typeof kyc === 'object' && kyc !== null
          ? typeof age === 'number'
            ? { age }
            : {}
          : false,
    },
  };
}

// ---------------------------------------------------------------------------
// Signatures
// ---------------------------------------------------------------------------

export const MOCK_SIGNATURE_PREFIX = 'mock-';

/** What the mock host's pay() encodes into the signature it returns. */
export interface MockCharge {
  amountCents: number;
  payer: string;
  payee: string;
  /** The mint that paid, or null for HSUSD. */
  mint: string | null;
  memo: string | null;
}

export function isMockSignature(signature: string): boolean {
  return signature.startsWith(MOCK_SIGNATURE_PREFIX);
}

// A payout the mock "sent": the same family as the charge signatures above,
// with its own marker so the two can never be mistaken for each other. It
// carries no facts — a payout has nothing a route needs to read back, only
// an outcome — so `parseMockSignature` says null for it, deliberately.
const MOCK_PAYOUT_PREFIX = `${MOCK_SIGNATURE_PREFIX}payout-`;

export function isMockPayoutSignature(signature: string): boolean {
  return signature.startsWith(MOCK_PAYOUT_PREFIX);
}

/**
 * A PaymentSigner for the mock: it signs nothing and broadcasts nothing, and
 * answers each send with a mock payout signature that `confirmPayout`
 * accepts outright while the mock is enabled — the payout twin of the
 * host's `pay()`. What a coding agent's dev server and `npm run check` pay
 * out with, so the whole payout path runs end to end without a key and
 * without money. Worthless in production, where the mock is never read.
 */
export function mockPayoutSigner(address: string): PaymentSigner {
  const signer: PaymentSigner = {
    address,
    async sendTransaction(txBase64: string): Promise<string> {
      // The same bytes answer the same signature, the way a keypair's
      // signature is a function of the bytes and a Privy replay answers the
      // original send: a resend of a stored attempt learns its signature.
      return `${MOCK_PAYOUT_PREFIX}${createHash('sha256').update(txBase64).digest('hex').slice(0, 32)}`;
    },
  };
  mockSigners.add(signer);
  return signer;
}

// The signers this file made, so buildPayout can tell one from a real signer
// that happens to run with the flag on.
const mockSigners = new WeakSet<PaymentSigner>();

/** True for a signer `mockPayoutSigner` made. */
export function isMockPayoutSigner(signer: PaymentSigner): boolean {
  return mockSigners.has(signer);
}

/**
 * What `buildPayout` answers for a mock signer under the mock: no blockhash
 * is fetched and nothing can be broadcast, so the "transaction" is a marker,
 * not wire bytes. Its signature is whatever the mock signer answers on send.
 */
export const MOCK_BLOCKHASH = 'mock-blockhash';
export function mockBuiltPayout(input: unknown): { transaction: string; blockhash: string; lastValidBlockHeight: number } {
  return {
    transaction: Buffer.from(JSON.stringify({ mock: 'payout', input })).toString('base64'),
    blockhash: MOCK_BLOCKHASH,
    lastValidBlockHeight: 0,
  };
}

/** The facts a mock signature carries, or null if it is not a well-formed one. */
export function parseMockSignature(signature: string): MockCharge | null {
  if (!isMockSignature(signature) || isMockPayoutSignature(signature)) return null;
  const facts = decodeJson(signature.slice(MOCK_SIGNATURE_PREFIX.length));
  if (!facts) return null;
  const { amountCents, payer, payee, mint, memo } = facts;
  if (typeof amountCents !== 'number' || typeof payer !== 'string' || typeof payee !== 'string') {
    return null;
  }
  return {
    amountCents,
    payer,
    payee,
    mint: typeof mint === 'string' ? mint : null,
    memo: typeof memo === 'string' ? memo : null,
  };
}

// ---------------------------------------------------------------------------
// Managed references under the mock
// ---------------------------------------------------------------------------
//
// createManagedReference() mints the reference here instead of at Bankroll:
// a marker carrying the meta and the window, so a delivery needs no memory of
// it. The events Bankroll would send arrive at the app's own webhook route,
// unsigned: from the mock host's pay() for a charge, from sendPayout() for a
// mock payout, and from a timer for the window's end.

export const MOCK_REFERENCE_PREFIX = `${MOCK_SIGNATURE_PREFIX}ref-`;
export const MOCK_WEBHOOK_PATH = '/api/bankroll/webhook';
const MOCK_EVENT_CONFIRMED = 'reference.confirmed';
const MOCK_EVENT_EXPIRED = 'reference.expired';
// Where the dev server answers: `next dev` records its port here.
const PORT_ENV = 'PORT';
const DEFAULT_PORT = '3000';

export interface MockReference {
  meta: Json;
  expiresAt: string;
}

export function mockReference(meta: Json, expiresAt: string): string {
  return MOCK_REFERENCE_PREFIX + base64url({ meta, expiresAt });
}

export function isMockReference(reference: string): boolean {
  return reference.startsWith(MOCK_REFERENCE_PREFIX);
}

/** The meta and window a mock reference carries, or null if it is not one. */
export function parseMockReference(reference: string): MockReference | null {
  if (!isMockReference(reference)) return null;
  const marker = decodeJson(reference.slice(MOCK_REFERENCE_PREFIX.length));
  if (!marker || typeof marker.expiresAt !== 'string' || !('meta' in marker)) return null;
  return { meta: marker.meta as Json, expiresAt: marker.expiresAt };
}

/** The mock reference a mock payout carries, or null. */
export function mockPayoutReference(transaction: string): string | null {
  let marker: Record<string, unknown> | null;
  try {
    marker = JSON.parse(Buffer.from(transaction, 'base64').toString('utf8'));
  } catch {
    return null;
  }
  const input = marker && typeof marker === 'object' ? (marker.input as Record<string, unknown> | undefined) : undefined;
  const reference = input && typeof input === 'object' ? input.reference : undefined;
  return typeof reference === 'string' && isMockReference(reference) ? reference : null;
}

/** Deliver an event to the dev server's own webhook route, the way Bankroll would. */
export async function deliverMockEvent(event: Record<string, unknown>): Promise<void> {
  const response = await fetch(`http://localhost:${process.env[PORT_ENV] ?? DEFAULT_PORT}${MOCK_WEBHOOK_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(event),
  });
  if (!response.ok) throw new Error(`The mock delivery to ${MOCK_WEBHOOK_PATH} answered ${response.status}`);
}

export function mockConfirmedEvent(reference: string, signature: string): Record<string, unknown> {
  return { type: MOCK_EVENT_CONFIRMED, reference, signature, slot: Date.now() };
}

// References the route has already been told about, so the window's end
// stays silent for them, as it does at Bankroll.
const confirmedMockReferences = new Set<string>();

export function noteMockConfirmed(reference: string): void {
  confirmedMockReferences.add(reference);
}

/** Deliver `reference.expired` when the window ends, unless a transaction was seen first. */
export function armMockExpiry(reference: string, expiresAt: string): void {
  const timer = setTimeout(() => {
    if (confirmedMockReferences.has(reference)) return;
    // A timer has nobody to throw to; the dev console is where this belongs.
    deliverMockEvent({ type: MOCK_EVENT_EXPIRED, reference, expiredAt: expiresAt }).catch((error) => {
      console.error('[bankroll mock] reference.expired was not delivered:', error);
    });
  }, Math.max(0, Date.parse(expiresAt) - Date.now()));
  timer.unref?.();
}

// ---------------------------------------------------------------------------
// The browser half
// ---------------------------------------------------------------------------

// A test's stand-in host, as the Bankroll app would be. In a simulator the
// SDK's own bridge is the host (./bridge), and this steps aside: a page framed
// by a page on this computer gets no stand-in, so the bridge takes its place
// and the simulator answers, as a person of the developer's choosing.
export { SIMULATOR_CHANNEL, type SafeAreaInsets, type SimulatorMessage } from './bridge';

/**
 * JavaScript that defines `window.bankroll` as the Bankroll app would, with
 * every call succeeding at once. Run it before the page's own scripts:
 *
 *   await context.addInitScript(mockHostScript({ payee }));   // Playwright
 *
 * `payee` is the address the app's manifest declares; read it from
 * `/.well-known/bankroll.jwt` so the server's payee check exercises the real
 * value.
 *
 * In a Next app, `MockHost` from `@joinbankroll/sdk/next` puts this on the page.
 * In a simulator it does nothing, and the SDK's bridge is the host instead.
 */
export function mockHostScript(options: MockHostOptions): string {
  const token = mockToken(options);
  const wallet = options.wallet ?? MOCK_WALLET;
  const cashCents = options.cashCents ?? DEFAULT_CASH_CENTS;
  // Everything the script needs is baked in as JSON, so it has no closure
  // over this module and works in any page.
  const config = JSON.stringify({
    token,
    wallet,
    payee: options.payee,
    cashCents,
    version: MOCK_HOST_VERSION,
    prefix: MOCK_SIGNATURE_PREFIX,
    referencePrefix: MOCK_REFERENCE_PREFIX,
    webhookPath: MOCK_WEBHOOK_PATH,
    confirmedEvent: MOCK_EVENT_CONFIRMED,
  });
  return `(() => {
  const config = ${config};
  // Framed by a page on this computer: a simulator, whose host is the SDK's
  // bridge. The browser says who the parent is where it can; where it cannot,
  // the page that opened this one is the next best word.
  const parent = window.parent && window.parent !== window ? window.parent : null;
  const local = /^https?:\\/\\/(localhost|127\\.0\\.0\\.1|\\[::1\\]|[a-z0-9-]+\\.localhost)(:\\d+)?$/;
  if (parent) {
    const ancestors = window.location && window.location.ancestorOrigins;
    let above = ancestors && ancestors.length > 0 ? ancestors[0] : null;
    if (above === null && window.document && window.document.referrer) {
      try {
        above = new URL(window.document.referrer).origin;
      } catch {
        above = null;
      }
    }
    if (above !== null && local.test(above)) return;
  }
  const base64url = (value) =>
    btoa(unescape(encodeURIComponent(JSON.stringify(value))))
      .replace(/\\+/g, '-')
      .replace(/\\//g, '_')
      .replace(/=+$/, '');
  window.bankroll = {
    version: config.version,
    // Where a page says which SDK it runs.
    init: async () => undefined,
    session: async () => config.token,
    identity: async () => config.token,
    pay: async (input) => {
      const signature =
        config.prefix +
        base64url({
          amountCents: input && typeof input.amountCents === 'number' ? input.amountCents : 0,
          payer: config.wallet,
          payee: config.payee,
          mint: input && typeof input.token === 'string' ? input.token : null,
          memo: input && typeof input.memo === 'string' ? input.memo : null,
        });
      // A charge carrying a managed reference: the event Bankroll would send
      // goes to the app's own webhook route from here, before the page hears
      // the signature, so a route that expects the webhook first is served.
      const reference = input && typeof input.reference === 'string' ? input.reference : null;
      if (reference && reference.startsWith(config.referencePrefix)) {
        const delivery = await fetch(config.webhookPath, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ type: config.confirmedEvent, reference, signature, slot: Date.now() }),
        });
        // Bankroll would retry; the mock cannot, so a refusal is said out
        // loud, where npm run check fails on it.
        if (!delivery.ok) console.error('[bankroll mock] ' + config.webhookPath + ' answered ' + delivery.status + ' to reference.confirmed for ' + reference);
      }
      return signature;
    },
    balances: async () => ({ cashCents: config.cashCents, creditsCents: 0, tokens: {} }),
    deposit: async () => undefined,
    haptics: async () => undefined,
    promptReview: async () => undefined,
    trackEvent: async () => undefined,
    quote: async () => undefined,
    requestAmount: async () => ({ status: 'dismissed' }),
  };
})();`;
}

// ---------------------------------------------------------------------------
// Timers under the mock
// ---------------------------------------------------------------------------
//
// createTimer() mints the id here: a marker carrying the meta and the time,
// so the delivery needs no memory of it. A setTimeout delivers `timer.fired`
// to the app's own webhook route when the time comes.

export const MOCK_TIMER_PREFIX = `${MOCK_SIGNATURE_PREFIX}timer-`;
const MOCK_EVENT_FIRED = 'timer.fired';

export interface MockTimer {
  meta: Json;
  at: string;
}

export function mockTimer(meta: Json, at: string): string {
  return MOCK_TIMER_PREFIX + base64url({ meta, at });
}

export function isMockTimer(id: string): boolean {
  return id.startsWith(MOCK_TIMER_PREFIX);
}

/** The meta and time a mock timer id carries, or null if it is not one. */
export function parseMockTimer(id: string): MockTimer | null {
  if (!isMockTimer(id)) return null;
  const marker = decodeJson(id.slice(MOCK_TIMER_PREFIX.length));
  if (!marker || typeof marker.at !== 'string' || !('meta' in marker)) return null;
  return { meta: marker.meta as Json, at: marker.at };
}

/** Deliver `timer.fired` when the time comes. */
export function armMockTimer(id: string, at: string): void {
  const timer = setTimeout(() => {
    deliverMockEvent({ type: MOCK_EVENT_FIRED, id, at }).catch((error) => {
      console.error('[bankroll mock] timer.fired was not delivered:', error);
    });
  }, Math.max(0, Date.parse(at) - Date.now()));
  timer.unref?.();
}
