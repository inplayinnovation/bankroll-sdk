// Server-side confirmation of a settled charge. `bankroll.charge()` resolves
// with the settled transfer's signature; this module fetches that transaction
// from the app's own Solana RPC and returns the charge's facts — who paid whom,
// in what asset, how much, and the memo. Comparing those facts to the order,
// and storing the signature against replay, is deliberately left to the app:
// the SDK observes, the app decides.
import { APP_ENVIRONMENT, appEnvironment } from './environment';
import { isMockSignature, mockEnabled, parseMockSignature } from './mock';
import { rpcUrl } from './rpc';

/** Bankroll Cash (BCASH), the money of a live app. */
export const BCASH_MINT = '4FVaHEubcqws8hKwJSiW8f8CmKGUyMsBxTKUytcGdRvd';
/**
 * Test cash, the money of an app's test environment: the same shape as BCASH,
 * unlimited, worth nothing anywhere. Bankroll mints it from a faucet.
 */
export const TEST_CASH_MINT = 'BSHVy5kVBKrrPtD2kasMQKacqzUEMQE2DVGJckNEi2Jf';
/**
 * The mint cash settles in for THIS deployment: BCASH, or test cash when
 * BANKROLL_ENVIRONMENT=test, which Bankroll sets on an app's test deployments.
 * Every charge and payout defaults to it, so an app's code is the same in
 * both environments; only the money differs.
 */
export const HSUSD_MINT = appEnvironment() === APP_ENVIRONMENT.test ? TEST_CASH_MINT : BCASH_MINT;
export const HSUSD_DECIMALS = 9;
/** Payments are denominated in whole US cents; HSUSD has 9 decimals. */
export const BASE_UNITS_PER_CENT = 10n ** 7n;
/**
 * Coinflow's vault for Bankroll Credits. Credits are money a person bought by
 * card. Coinflow holds it here, and a payment with credits moves it from the
 * vault, through the person's own token account, to the payee, all in one
 * transaction. So the vault is debited for the credits part of a charge and
 * the person only for the cash part, which is nothing when credits paid it all.
 */
export const CREDITS_VAULT = 'G5XzJctzwbEpLLwQ6TD6LpWN4YEYoNTGbDi63EKJbmjx';

const DEFAULT_TIMEOUT_MS = 15_000;
// A payment the user just watched settle can be missing from the queried
// node's transaction index for a few hundred milliseconds — "confirmed" is a
// push from the node that confirmed it, while getTransaction reads the index
// of whichever node answers, which lags ingestion. "Not found" therefore means
// "not visible yet" until the deadline passes. Poll quickly at first so a
// slight index lag doesn't stall gameplay for 1.5s, then back off to 1.5s for
// sustained RPC blips or slow ingestion.
const POLL_INTERVALS_MS = [250, 400, 600, 1_000, 1_500] as const;
// Each RPC attempt gets at least this much time even when the deadline is
// nearly spent, so a tight timeout can't strangle the one request it makes.
const MIN_ATTEMPT_TIMEOUT_MS = 1_000;

export type ConfirmChargeErrorCode =
  | 'not_found' // never became visible before the deadline
  | 'failed_on_chain' // the transaction landed but failed
  | 'not_a_payment' // no lone payer→payee transfer, in an accepted asset, in the transaction
  | 'rpc_error'; // the RPC endpoint kept failing or answered malformed until the deadline

export class ConfirmChargeError extends Error {
  readonly code: ConfirmChargeErrorCode;

  constructor(code: ConfirmChargeErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ConfirmChargeError';
    this.code = code;
  }
}

export interface ConfirmedCharge {
  /**
   * The charge's transaction signature — unique per charge, and the key to
   * store it under so the same payment can't be redeemed twice. Redundant when
   * you called confirmCharge() with it in hand; the point of it being here is
   * findChargeByReference(), where the signature is the thing you didn't have.
   */
  signature: string;
  /**
   * Wallet that paid. Compare to your verified session's `user.wallet`. For a
   * charge paid with Bankroll Credits this is still the person: the credits
   * leave Coinflow's vault, and the person signs for them.
   */
  payer: string;
  /** Wallet the funds arrived at. Compare to your `capabilities.payments` address. */
  payee: string;
  /**
   * The mint that actually paid. ALWAYS check this before releasing value: an
   * app token is money the app minted for nothing, so a charge settled in one
   * must never release something priced in HSUSD.
   */
  mint: string;
  /** Amount received, in US cents. Fractional only if the transfer wasn't whole cents. */
  amountCents: number;
  /**
   * Memo attached to the transaction, or null. For charges made through
   * `charge()` this is the string the page passed (trimmed, ≤ 80 chars), but
   * the value is read from the chain — a transaction built outside `charge()`
   * can carry anything, so treat it as untrusted, unbounded input.
   */
  memo: string | null;
  /**
   * The slot the transaction landed in — a monotonic, chain-assigned sequence
   * number. Useful as an ordering key: unlike a timestamp you record, it is a
   * property of the transaction, so every confirmation of the same signature
   * yields the same slot. Storing a purchase under a slot-derived key makes a
   * listing time-ordered without giving up signature-keyed idempotency.
   */
  slot: number;
}

export interface ConfirmChargeOptions {
  /**
   * How long to keep polling while the transaction isn't visible yet or the
   * RPC fails transiently. Each RPC attempt is also individually bounded, so a
   * hung connection can't stall past the deadline. Default 15 000 ms.
   */
  timeoutMs?: number;
}

// The slice of the jsonParsed getTransaction response this module reads.
interface RpcTokenBalance {
  accountIndex?: number;
  mint: string;
  owner?: string;
  uiTokenAmount: { amount: string };
}

interface RpcInstruction {
  program?: string;
  parsed?: unknown;
}

interface RpcTransaction {
  slot: number;
  meta: {
    err: unknown;
    preTokenBalances?: RpcTokenBalance[];
    postTokenBalances?: RpcTokenBalance[];
    innerInstructions?: Array<{ instructions: RpcInstruction[] }>;
  } | null;
  transaction: {
    message: {
      accountKeys?: Array<string | { pubkey: string; signer?: boolean }>;
      instructions: RpcInstruction[];
    };
  };
}

async function fetchTransaction(
  endpoint: string,
  signature: string,
  attemptTimeoutMs: number,
): Promise<RpcTransaction | null> {
  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(attemptTimeoutMs),
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'getTransaction',
        params: [
          signature,
          { commitment: 'confirmed', encoding: 'jsonParsed', maxSupportedTransactionVersion: 0 },
        ],
      }),
    });
  } catch (cause) {
    throw new ConfirmChargeError('rpc_error', `RPC request to ${endpoint} failed`, { cause });
  }
  if (!response.ok) {
    throw new ConfirmChargeError('rpc_error', `RPC responded ${response.status}`);
  }
  let body: { error?: { code?: number; message?: string }; result?: RpcTransaction | null };
  try {
    body = await response.json();
  } catch (cause) {
    throw new ConfirmChargeError('rpc_error', 'RPC responded with invalid JSON', { cause });
  }
  if (body.error) {
    throw new ConfirmChargeError(
      'rpc_error',
      `RPC error ${body.error.code}: ${body.error.message}`,
    );
  }
  if (!('result' in body)) {
    throw new ConfirmChargeError('rpc_error', 'RPC response has neither result nor error');
  }
  return body.result ?? null;
}

// Net movement per (mint, owner). Balance deltas are net of everything in the
// transaction — including transfers executed inside program calls
// (smart-contract wallets), which instruction-walking would miss. Keying by
// mint as well as owner is what keeps two different assets in one transaction
// from being summed into each other.
function movementsByMint(
  meta: NonNullable<RpcTransaction['meta']>,
): Map<string, Map<string, bigint>> {
  const movements = new Map<string, Map<string, bigint>>();
  const add = (balances: RpcTokenBalance[] | undefined, sign: bigint) => {
    for (const balance of balances ?? []) {
      if (!balance.owner) continue;
      let deltas = movements.get(balance.mint);
      if (!deltas) {
        deltas = new Map();
        movements.set(balance.mint, deltas);
      }
      const delta = sign * BigInt(balance.uiTokenAmount.amount);
      deltas.set(balance.owner, (deltas.get(balance.owner) ?? 0n) + delta);
    }
  };
  add(meta.preTokenBalances, -1n);
  add(meta.postTokenBalances, 1n);
  return movements;
}

// The memo can sit in a CPI inner instruction when a smart-contract wallet
// executed the payment, so scan those too — same reason balance deltas are
// used for the transfer itself.
function extractMemo(parsed: RpcTransaction): string | null {
  const instructions = [
    ...parsed.transaction.message.instructions,
    ...(parsed.meta?.innerInstructions ?? []).flatMap((group) => group.instructions),
  ];
  for (const instruction of instructions) {
    if (instruction.program === 'spl-memo' && typeof instruction.parsed === 'string') {
      return instruction.parsed;
    }
  }
  return null;
}

const SPL_TOKEN_PROGRAM = 'spl-token';
const DIGITS = /^\d+$/;

function signersOf(parsed: RpcTransaction): Set<string> {
  return new Set(
    (parsed.transaction.message.accountKeys ?? []).flatMap((key) =>
      typeof key === 'object' && key.signer ? [key.pubkey] : [],
    ),
  );
}

interface TokenTransfer {
  amount: bigint;
  authority: string;
  destination: string;
}

// The SPL Token transfer that an instruction is, when it is one. `transfer`
// states a bare amount and `transferChecked` a tokenAmount. A transfer by a
// multisig has no single authority, so it is not one here.
function tokenTransferOf(instruction: RpcInstruction): TokenTransfer | undefined {
  if (instruction.program !== SPL_TOKEN_PROGRAM) return undefined;
  const { parsed } = instruction;
  if (!parsed || typeof parsed !== 'object') return undefined;
  const { info, type } = parsed as { info?: unknown; type?: unknown };
  if ((type !== 'transfer' && type !== 'transferChecked') || !info || typeof info !== 'object') {
    return undefined;
  }
  const { amount, authority, destination, tokenAmount } = info as Record<string, unknown>;
  const units =
    type === 'transfer' ? amount : (tokenAmount as { amount?: unknown } | undefined)?.amount;
  if (typeof units !== 'string' || !DIGITS.test(units)) return undefined;
  if (typeof authority !== 'string' || typeof destination !== 'string') return undefined;
  return { amount: BigInt(units), authority, destination };
}

// The wallet that signed the token transfer into the payee's account. This is
// the one reading that walks instructions, and it only names the payer: the
// amount, the mint and the payee still come from the balances. One signer must
// have moved the whole amount, so a second sender, a transfer that nobody
// signed and a part payment all name nobody.
function transferSigner(
  parsed: RpcTransaction,
  mint: string,
  payee: string,
  units: bigint,
): string | undefined {
  const { meta } = parsed;
  if (!meta) return undefined;
  const keys = parsed.transaction.message.accountKeys ?? [];
  const payeeAccounts = new Set<string>();
  for (const balance of [...(meta.preTokenBalances ?? []), ...(meta.postTokenBalances ?? [])]) {
    if (balance.mint !== mint || balance.owner !== payee) continue;
    const key = balance.accountIndex === undefined ? undefined : keys[balance.accountIndex];
    const address = typeof key === 'object' ? key.pubkey : key;
    if (address) payeeAccounts.add(address);
  }

  const moved = new Map<string, bigint>();
  const instructions = [
    ...parsed.transaction.message.instructions,
    ...(meta.innerInstructions ?? []).flatMap((group) => group.instructions),
  ];
  for (const instruction of instructions) {
    const transfer = tokenTransferOf(instruction);
    if (!transfer || !payeeAccounts.has(transfer.destination)) continue;
    moved.set(transfer.authority, (moved.get(transfer.authority) ?? 0n) + transfer.amount);
  }
  const senders = [...moved];
  const sender = senders[0];
  if (senders.length !== 1 || !sender) return undefined;
  const [authority, amount] = sender;
  return amount === units && signersOf(parsed).has(authority) ? authority : undefined;
}

// A charge paid only with Bankroll Credits debits no account of the person:
// the vault pays into the person's token account and the charge spends it in
// the same transaction. The person is then the signer whose account for this
// mint is in the transaction with no net change. Exactly one must match, so a
// transaction that carries a second such account names nobody.
//
// A person who never held this asset has no such account. Coinflow then opens
// one for the length of the transaction and closes it again, so no balance
// names the person, and the transfer into the payee's account does.
function creditsPayer(
  parsed: RpcTransaction,
  deltas: Map<string, bigint>,
  mint: string,
  payee: string,
  units: bigint,
): string | undefined {
  const signers = signersOf(parsed);
  const carriers = [...deltas].filter(([owner, delta]) => delta === 0n && signers.has(owner));
  if (carriers.length === 0) return transferSigner(parsed, mint, payee, units);
  return carriers.length === 1 ? carriers[0]![0] : undefined;
}

/**
 * Fetches the settled charge `tx` (the signature `bankroll.charge()` resolved
 * with) from your Solana RPC (SOLANA_RPC_URL, or the rate-limited public
 * endpoint when unset) and returns its facts. Throws
 * ConfirmChargeError — a return value means the transfer settled on-chain.
 *
 * The facts are yours to check before releasing value: `payee` must be your
 * payment address, `mint` must be the asset you priced the order in,
 * `amountCents` must match the order, `payer` must match the session's wallet —
 * and store the signature (it's unique per charge) so the same charge can't be
 * redeemed twice.
 *
 * The `mint` check is not optional. The signature is supplied by the client, so
 * anything settled on-chain reaches here — including a worthless token the
 * sender minted themselves and transferred straight to your address. It passes
 * every other check.
 */
export async function confirmCharge(
  tx: string,
  options?: ConfirmChargeOptions,
): Promise<ConfirmedCharge> {
  // A signature the mock host made up carries its own facts. Only in
  // development with BANKROLL_MOCK=1; a production build never reads it.
  if (mockEnabled() && isMockSignature(tx)) {
    const facts = parseMockSignature(tx);
    if (!facts) throw new ConfirmChargeError('not_a_payment', `malformed mock signature ${tx}`);
    return {
      signature: tx,
      payer: facts.payer,
      payee: facts.payee,
      mint: facts.mint ?? HSUSD_MINT,
      amountCents: facts.amountCents,
      memo: facts.memo,
      slot: Date.now(),
    };
  }

  const endpoint = rpcUrl();

  const deadline = Date.now() + (options?.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  let parsed: RpcTransaction | null = null;
  let lastRpcError: ConfirmChargeError | null = null;
  let attempt = 0;
  while (!parsed) {
    const attemptTimeoutMs = Math.max(deadline - Date.now(), MIN_ATTEMPT_TIMEOUT_MS);
    try {
      parsed = await fetchTransaction(endpoint, tx, attemptTimeoutMs);
      lastRpcError = null;
    } catch (error) {
      if (!(error instanceof ConfirmChargeError)) throw error;
      lastRpcError = error;
    }
    if (parsed) break;
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw (
        lastRpcError ??
        new ConfirmChargeError('not_found', `transaction ${tx} not found before the deadline`)
      );
    }
    const intervalMs = POLL_INTERVALS_MS[Math.min(attempt, POLL_INTERVALS_MS.length - 1)]!;
    attempt += 1;
    await new Promise((resolve) => setTimeout(resolve, Math.min(intervalMs, remaining)));
  }

  if (parsed.meta?.err) {
    throw new ConfirmChargeError('failed_on_chain', `transaction ${tx} failed on-chain`);
  }
  if (!parsed.meta) {
    throw new ConfirmChargeError('not_a_payment', `transaction ${tx} has no balance metadata`);
  }

  // One transaction, one asset: two mints moving at once is ambiguous about
  // which one was the payment, so it is refused rather than resolved by
  // picking one.
  const movements = [...movementsByMint(parsed.meta)].filter(([, deltas]) =>
    [...deltas.values()].some((delta) => delta !== 0n),
  );
  const moved = movements[0];
  if (movements.length !== 1 || !moved) {
    throw new ConfirmChargeError(
      'not_a_payment',
      `transaction ${tx} does not move exactly one asset (${movements.length} moved)`,
    );
  }
  const [mint, deltas] = moved;

  const credits = [...deltas].filter(([, delta]) => delta > 0n);
  const debits = [...deltas].filter(([, delta]) => delta < 0n);
  // Bankroll Credits leave Coinflow's vault, so the vault is never the payer.
  // The person is the one other wallet debited (the cash part of the charge),
  // or, when credits paid it all, the signer the credits passed through.
  const wallets = debits.filter(([owner]) => owner !== CREDITS_VAULT);
  const paidWithCredits = wallets.length < debits.length;
  const credit = credits[0];
  const payer =
    wallets.length === 1
      ? wallets[0]![0]
      : wallets.length === 0 && paidWithCredits && credits.length === 1 && credit
        ? creditsPayer(parsed, deltas, mint, credit[0], credit[1])
        : undefined;
  if (credits.length !== 1 || !credit || !payer) {
    throw new ConfirmChargeError(
      'not_a_payment',
      `transaction ${tx} is not a single ${mint} payer→payee transfer ` +
        `(${debits.length} debited, ${credits.length} credited)`,
    );
  }

  // Divide in bigint when the amount is whole cents so it stays exact well
  // past Number's 2^53 limit on atomic units; only dust needs the float path.
  const units = credit[1];
  return {
    signature: tx,
    payer,
    payee: credit[0],
    mint,
    amountCents:
      units % BASE_UNITS_PER_CENT === 0n
        ? Number(units / BASE_UNITS_PER_CENT)
        : Number(units) / Number(BASE_UNITS_PER_CENT),
    memo: extractMemo(parsed),
    slot: parsed.slot,
  };
}

// ---------------------------------------------------------------------------
// Checking a charge against what was sold
// ---------------------------------------------------------------------------

export type ChargeField = 'payee' | 'payer' | 'mint' | 'amountCents' | 'memo';

export interface ExpectedCharge {
  /** The verified session's wallet. */
  payer: string;
  /** The app's payments address. */
  payee: string;
  /** The mint the entry is priced in; an app token must never buy an HSUSD prize. */
  mint: string;
  amountCents: number;
  /**
   * The memo the quote carried: a string that must match, null for "must
   * carry none". Leave it out to not compare the memo at all.
   */
  memo?: string | null;
}

/** A confirmed charge that is not the payment the entry was sold for. */
export class ChargeMismatchError extends Error {
  /** The first field that differed. */
  readonly field: ChargeField;
  /** The charge as confirmed, for the record. */
  readonly charge: ConfirmedCharge;

  constructor(charge: ConfirmedCharge, field: ChargeField) {
    super(`Charge ${charge.signature} does not match what the entry was sold for: ${field}`);
    this.name = 'ChargeMismatchError';
    this.field = field;
    this.charge = charge;
  }
}

/** The first field on which a confirmed charge differs from what was sold, or null when it matches. */
export function chargeMismatch(charge: ConfirmedCharge, expected: ExpectedCharge): ChargeField | null {
  return charge.payee !== expected.payee ? 'payee'
    : charge.payer !== expected.payer ? 'payer'
    : charge.mint !== expected.mint ? 'mint'
    : charge.amountCents !== expected.amountCents ? 'amountCents'
    : expected.memo !== undefined && charge.memo !== expected.memo ? 'memo'
    : null;
}

/**
 * confirmCharge() plus the comparison: read the charge and check it against
 * what the entry was sold for. `payer`, `payee`, `mint` and `amountCents`
 * must match exactly; `memo` is compared only when the terms include it,
 * and null means the charge must carry none. Throws ChargeMismatchError
 * naming the first field that differed. A reference is public once it
 * lands, so a charge found by one, or reported by a webhook, is a candidate
 * until this says otherwise. Recording the signature against a second use
 * is yours: one charge buys one thing.
 */
export async function checkCharge(
  signature: string,
  expected: ExpectedCharge,
  options?: ConfirmChargeOptions,
): Promise<ConfirmedCharge> {
  const charge = await confirmCharge(signature, options);
  const field = chargeMismatch(charge, expected);
  if (field) throw new ChargeMismatchError(charge, field);
  return charge;
}
