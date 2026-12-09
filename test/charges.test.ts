// @vitest-environment node
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChargeMismatchError, checkCharge } from '../src/charges';
import { MOCK_WALLET } from '../src/mock';

import {
  BASE_UNITS_PER_CENT,
  CREDITS_VAULT,
  ConfirmChargeError,
  HSUSD_MINT,
  confirmCharge,
} from '../src/charges';

const SIGNATURE = '5VERYrealLookingBase58TransactionSignatureUsedInTests1111111111111111111111111111';
const PAYER = 'PayerWa11etAddress1111111111111111111111111';
const PAYEE = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
const OTHER_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

const cents = (n: number) => (BigInt(n) * BASE_UNITS_PER_CENT).toString();

interface TokenBalanceInput {
  // The place of the token account in accountKeys. Its place in the list when left out.
  accountIndex?: number;
  owner?: string;
  amount: string;
  mint?: string;
}

interface TxInput {
  // Accounts that did not sign, after the signers in accountKeys.
  accounts?: string[];
  err?: unknown;
  // The instructions that programs ran inside the transaction.
  inner?: object[];
  pre?: TokenBalanceInput[];
  post?: TokenBalanceInput[];
  memo?: string;
  meta?: null;
  signers?: string[];
}

// The slice of a jsonParsed getTransaction result confirmCharge reads, shaped
// like the real RPC response.
function paymentTx(input: TxInput = {}): object {
  const toBalance = (balance: TokenBalanceInput, place: number) => ({
    accountIndex: balance.accountIndex ?? place,
    mint: balance.mint ?? HSUSD_MINT,
    ...(balance.owner ? { owner: balance.owner } : {}),
    uiTokenAmount: { amount: balance.amount, decimals: 9 },
  });
  const pre = input.pre ?? [
    { owner: PAYER, amount: cents(1000) },
    { owner: PAYEE, amount: '0' },
  ];
  const post = input.post ?? [
    { owner: PAYER, amount: cents(500) },
    { owner: PAYEE, amount: cents(500) },
  ];
  return {
    slot: 34567,
    blockTime: 1752800000,
    meta:
      input.meta === null
        ? null
        : {
            err: input.err ?? null,
            preTokenBalances: pre.map(toBalance),
            postTokenBalances: post.map(toBalance),
            ...(input.inner ? { innerInstructions: [{ index: 0, instructions: input.inner }] } : {}),
          },
    transaction: {
      signatures: [SIGNATURE],
      message: {
        accountKeys: [
          ...(input.signers ?? []).map((pubkey) => ({
            pubkey,
            signer: true,
            source: 'transaction',
            writable: true,
          })),
          ...(input.accounts ?? []).map((pubkey) => ({
            pubkey,
            signer: false,
            source: 'transaction',
            writable: true,
          })),
        ],
        instructions: [
          {
            program: 'spl-token',
            programId: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
            parsed: { type: 'transferChecked', info: {} },
          },
          ...(input.memo !== undefined
            ? [
                {
                  program: 'spl-memo',
                  programId: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr',
                  parsed: input.memo,
                },
              ]
            : []),
        ],
      },
    },
  };
}

type RpcReply = { status?: number; body?: unknown; rawBody?: string };

// A real local RPC server; each request consumes the next reply in the queue
// (the last reply repeats).
interface RpcServer {
  url: string;
  hits: number;
  requests: unknown[];
  close: () => Promise<void>;
}

const rpcResult = (result: unknown): RpcReply => ({ body: { jsonrpc: '2.0', id: 1, result } });

async function startRpcServer(replies: RpcReply[]): Promise<RpcServer> {
  const state = { hits: 0, requests: [] as unknown[] };
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      state.requests.push(JSON.parse(Buffer.concat(chunks).toString()));
      const reply = replies[Math.min(state.hits, replies.length - 1)] ?? rpcResult(null);
      state.hits += 1;
      res.writeHead(reply.status ?? 200, { 'content-type': 'application/json' });
      res.end(reply.rawBody ?? JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/`,
    get hits() {
      return state.hits;
    },
    get requests() {
      return state.requests;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function expectCode(
  promise: Promise<unknown>,
  code: ConfirmChargeError['code'],
): Promise<ConfirmChargeError> {
  const error = await promise.then(
    () => {
      throw new Error(`expected ConfirmChargeError(${code}), but the call resolved`);
    },
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ConfirmChargeError);
  expect((error as ConfirmChargeError).code).toBe(code);
  return error as ConfirmChargeError;
}

describe('confirmCharge', () => {
  let rpc: RpcServer | undefined;
  const savedEnv = process.env.SOLANA_RPC_URL;

  afterEach(async () => {
    if (rpc) await rpc.close();
    rpc = undefined;
    if (savedEnv === undefined) delete process.env.SOLANA_RPC_URL;
    else process.env.SOLANA_RPC_URL = savedEnv;
  });

  // confirmCharge reads SOLANA_RPC_URL — point it at the local server.
  async function serve(replies: RpcReply[]): Promise<RpcServer> {
    rpc = await startRpcServer(replies);
    process.env.SOLANA_RPC_URL = rpc.url;
    return rpc;
  }

  it('returns the facts of a settled payment', async () => {
    const server = await serve([rpcResult(paymentTx({ memo: 'order:1234' }))]);

    const payment = await confirmCharge(SIGNATURE);

    expect(payment).toEqual({
      signature: SIGNATURE,
      payer: PAYER,
      payee: PAYEE,
      mint: HSUSD_MINT,
      amountCents: 500,
      memo: 'order:1234',
      slot: 34567,
    });
  });

  it('sends a well-formed getTransaction request', async () => {
    const server = await serve([rpcResult(paymentTx())]);

    await confirmCharge(SIGNATURE);

    expect(server.requests[0]).toMatchObject({
      jsonrpc: '2.0',
      method: 'getTransaction',
      params: [
        SIGNATURE,
        { commitment: 'confirmed', encoding: 'jsonParsed', maxSupportedTransactionVersion: 0 },
      ],
    });
  });

  it('returns a null memo when the payment has none', async () => {
    const server = await serve([rpcResult(paymentTx())]);
    const payment = await confirmCharge(SIGNATURE);
    expect(payment.memo).toBeNull();
  });

  it('reports the slot the transaction landed in', async () => {
    // A chain-assigned ordering key — a caller stores a purchase under it so a
    // listing is time-ordered without giving up signature-keyed idempotency.
    const server = await serve([rpcResult(paymentTx())]);
    const payment = await confirmCharge(SIGNATURE);
    expect(payment.slot).toBe(34567);
  });

  it('finds a memo emitted from a CPI inner instruction (smart-contract wallets)', async () => {
    const tx = paymentTx() as {
      meta: Record<string, unknown>;
    };
    tx.meta.innerInstructions = [
      {
        index: 0,
        instructions: [
          {
            program: 'spl-memo',
            programId: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr',
            parsed: 'order:inner',
          },
        ],
      },
    ];
    const server = await serve([rpcResult(tx)]);

    const payment = await confirmCharge(SIGNATURE);

    expect(payment.memo).toBe('order:inner');
  });

  it('keeps whole-cent amounts exact beyond the float precision of atomic units', async () => {
    const hugeCents = 2n ** 53n - 1n; // odd, so the atomic amount is not float-representable
    const server = await serve([
      rpcResult(
        paymentTx({
          pre: [
            { owner: PAYER, amount: (hugeCents * BASE_UNITS_PER_CENT).toString() },
            { owner: PAYEE, amount: '0' },
          ],
          post: [
            { owner: PAYER, amount: '0' },
            { owner: PAYEE, amount: (hugeCents * BASE_UNITS_PER_CENT).toString() },
          ],
        }),
      ),
    ]);

    const payment = await confirmCharge(SIGNATURE);

    expect(payment.amountCents).toBe(Number(hugeCents));
  });

  it('sums balance deltas across multiple token accounts of the same owner', async () => {
    const server = await serve([
      rpcResult(
        paymentTx({
          pre: [
            { owner: PAYER, amount: cents(300) },
            { owner: PAYER, amount: cents(300) },
            { owner: PAYEE, amount: '0' },
          ],
          post: [
            { owner: PAYER, amount: '0' },
            { owner: PAYER, amount: cents(100) },
            { owner: PAYEE, amount: cents(500) },
          ],
        }),
      ),
    ]);

    const payment = await confirmCharge(SIGNATURE);

    expect(payment.payer).toBe(PAYER);
    expect(payment.amountCents).toBe(500);
  });

  it('reports dust as fractional cents so an exact-cents comparison fails', async () => {
    const server = await serve([
      rpcResult(
        paymentTx({
          pre: [
            { owner: PAYER, amount: '5000000001' },
            { owner: PAYEE, amount: '0' },
          ],
          post: [
            { owner: PAYER, amount: '0' },
            { owner: PAYEE, amount: '5000000001' },
          ],
        }),
      ),
    ]);

    const payment = await confirmCharge(SIGNATURE);

    expect(payment.amountCents).not.toBe(500);
    expect(payment.amountCents).toBeCloseTo(500.0000001, 10);
  });

  describe('Bankroll Credits', () => {
    const COINFLOW_FEE_PAYER = 'CoinflowFeePayer111111111111111111111111111';
    const BYSTANDER = 'BystanderWa11et1111111111111111111111111111';

    it('names the person as the payer when credits paid the whole charge', async () => {
      await serve([
        rpcResult(
          paymentTx({
            pre: [
              { owner: CREDITS_VAULT, amount: cents(90_000) },
              { owner: PAYER, amount: cents(250) },
              { owner: PAYEE, amount: '0' },
            ],
            post: [
              { owner: CREDITS_VAULT, amount: cents(89_500) },
              { owner: PAYER, amount: cents(250) },
              { owner: PAYEE, amount: cents(500) },
            ],
            signers: [COINFLOW_FEE_PAYER, PAYER],
          }),
        ),
      ]);

      const payment = await confirmCharge(SIGNATURE);

      expect(payment.payer).toBe(PAYER);
      expect(payment.payee).toBe(PAYEE);
      expect(payment.amountCents).toBe(500);
    });

    it('names the person and the whole amount when credits paid a part', async () => {
      await serve([
        rpcResult(
          paymentTx({
            pre: [
              { owner: CREDITS_VAULT, amount: cents(90_000) },
              { owner: PAYER, amount: cents(250) },
              { owner: PAYEE, amount: '0' },
            ],
            post: [
              { owner: CREDITS_VAULT, amount: cents(89_700) },
              { owner: PAYER, amount: cents(50) },
              { owner: PAYEE, amount: cents(500) },
            ],
            signers: [COINFLOW_FEE_PAYER, PAYER],
          }),
        ),
      ]);

      const payment = await confirmCharge(SIGNATURE);

      expect(payment.payer).toBe(PAYER);
      expect(payment.amountCents).toBe(500);
    });

    it('refuses a charge paid by the vault alone when the person did not sign', async () => {
      await serve([
        rpcResult(
          paymentTx({
            pre: [
              { owner: CREDITS_VAULT, amount: cents(90_000) },
              { owner: PAYER, amount: cents(250) },
              { owner: PAYEE, amount: '0' },
            ],
            post: [
              { owner: CREDITS_VAULT, amount: cents(89_500) },
              { owner: PAYER, amount: cents(250) },
              { owner: PAYEE, amount: cents(500) },
            ],
            signers: [COINFLOW_FEE_PAYER],
          }),
        ),
      ]);

      await expect(confirmCharge(SIGNATURE)).rejects.toMatchObject({ code: 'not_a_payment' });
    });

    it('refuses a charge paid by the vault alone when two signers carry the asset', async () => {
      await serve([
        rpcResult(
          paymentTx({
            pre: [
              { owner: CREDITS_VAULT, amount: cents(90_000) },
              { owner: PAYER, amount: cents(250) },
              { owner: BYSTANDER, amount: cents(10) },
              { owner: PAYEE, amount: '0' },
            ],
            post: [
              { owner: CREDITS_VAULT, amount: cents(89_500) },
              { owner: PAYER, amount: cents(250) },
              { owner: BYSTANDER, amount: cents(10) },
              { owner: PAYEE, amount: cents(500) },
            ],
            signers: [COINFLOW_FEE_PAYER, PAYER, BYSTANDER],
          }),
        ),
      ]);

      await expect(confirmCharge(SIGNATURE)).rejects.toMatchObject({ code: 'not_a_payment' });
    });

    it('never names the vault as the payer of a plain transfer out of it', async () => {
      await serve([
        rpcResult(
          paymentTx({
            pre: [
              { owner: CREDITS_VAULT, amount: cents(90_000) },
              { owner: PAYEE, amount: '0' },
            ],
            post: [
              { owner: CREDITS_VAULT, amount: cents(89_500) },
              { owner: PAYEE, amount: cents(500) },
            ],
            signers: [COINFLOW_FEE_PAYER],
          }),
        ),
      ]);

      await expect(confirmCharge(SIGNATURE)).rejects.toMatchObject({ code: 'not_a_payment' });
    });

    // A person who never held the asset has no token account for it. Coinflow
    // opens one for the length of the transaction and closes it again, so the
    // balances list the vault and the payee only. The instructions are those of
    // a real charge of this kind, with other addresses.
    describe('a person who held no account before', () => {
      const TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
      const PAYEE_ACCOUNT = 'PayeeTokenAccount11111111111111111111111111';
      const TEMPORARY_ACCOUNT = 'TemporaryAccount111111111111111111111111111';
      const SECOND_TEMPORARY_ACCOUNT = 'SecondTemporaryAccount111111111111111111111';

      const transfer = (
        source: string,
        destination: string,
        authority: string,
        amountCents: number,
      ) => ({
        program: 'spl-token',
        programId: TOKEN_PROGRAM_ID,
        parsed: {
          type: 'transfer',
          info: { amount: cents(amountCents), authority, destination, source },
        },
      });
      const opened = (account: string, wallet: string) => ({
        program: 'spl-associated-token-account',
        programId: 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
        parsed: {
          type: 'create',
          info: { account, mint: HSUSD_MINT, source: COINFLOW_FEE_PAYER, wallet },
        },
      });
      const closed = (account: string) => ({
        program: 'spl-token',
        programId: TOKEN_PROGRAM_ID,
        parsed: {
          type: 'closeAccount',
          info: { account, destination: COINFLOW_FEE_PAYER, owner: COINFLOW_FEE_PAYER },
        },
      });

      // The vault pays 500 and the payee gets 500. Only they are in the balances.
      const charge = (inner: object[], signers = [COINFLOW_FEE_PAYER, PAYER]) => {
        const accounts = [CREDITS_VAULT, PAYEE_ACCOUNT, TEMPORARY_ACCOUNT, SECOND_TEMPORARY_ACCOUNT];
        const placeOf = (account: string) => signers.length + accounts.indexOf(account);
        return paymentTx({
          accounts,
          inner,
          pre: [
            { owner: CREDITS_VAULT, amount: cents(90_000), accountIndex: placeOf(CREDITS_VAULT) },
            { owner: PAYEE, amount: '0', accountIndex: placeOf(PAYEE_ACCOUNT) },
          ],
          post: [
            { owner: CREDITS_VAULT, amount: cents(89_500), accountIndex: placeOf(CREDITS_VAULT) },
            { owner: PAYEE, amount: cents(500), accountIndex: placeOf(PAYEE_ACCOUNT) },
          ],
          signers,
        });
      };
      const whole = [
        opened(TEMPORARY_ACCOUNT, PAYER),
        transfer(CREDITS_VAULT, TEMPORARY_ACCOUNT, CREDITS_VAULT, 500),
        transfer(TEMPORARY_ACCOUNT, PAYEE_ACCOUNT, PAYER, 500),
        closed(TEMPORARY_ACCOUNT),
      ];

      it('names the person who signed the transfer into the payee account', async () => {
        await serve([rpcResult(charge(whole))]);

        const payment = await confirmCharge(SIGNATURE);

        expect(payment.payer).toBe(PAYER);
        expect(payment.payee).toBe(PAYEE);
        expect(payment.amountCents).toBe(500);
      });

      it('reads a transferChecked into the payee account the same way', async () => {
        const checked = {
          program: 'spl-token',
          programId: TOKEN_PROGRAM_ID,
          parsed: {
            type: 'transferChecked',
            info: {
              authority: PAYER,
              destination: PAYEE_ACCOUNT,
              mint: HSUSD_MINT,
              source: TEMPORARY_ACCOUNT,
              tokenAmount: { amount: cents(500), decimals: 9 },
            },
          },
        };
        await serve([
          rpcResult(
            charge([
              opened(TEMPORARY_ACCOUNT, PAYER),
              transfer(CREDITS_VAULT, TEMPORARY_ACCOUNT, CREDITS_VAULT, 500),
              checked,
              closed(TEMPORARY_ACCOUNT),
            ]),
          ),
        ]);

        const payment = await confirmCharge(SIGNATURE);

        expect(payment.payer).toBe(PAYER);
      });

      it('refuses the charge when the person did not sign', async () => {
        await serve([rpcResult(charge(whole, [COINFLOW_FEE_PAYER]))]);

        await expect(confirmCharge(SIGNATURE)).rejects.toMatchObject({ code: 'not_a_payment' });
      });

      it('refuses the charge when two wallets sent into the payee account', async () => {
        await serve([
          rpcResult(
            charge(
              [
                opened(TEMPORARY_ACCOUNT, PAYER),
                opened(SECOND_TEMPORARY_ACCOUNT, BYSTANDER),
                transfer(CREDITS_VAULT, TEMPORARY_ACCOUNT, CREDITS_VAULT, 300),
                transfer(CREDITS_VAULT, SECOND_TEMPORARY_ACCOUNT, CREDITS_VAULT, 200),
                transfer(TEMPORARY_ACCOUNT, PAYEE_ACCOUNT, PAYER, 300),
                transfer(SECOND_TEMPORARY_ACCOUNT, PAYEE_ACCOUNT, BYSTANDER, 200),
                closed(TEMPORARY_ACCOUNT),
                closed(SECOND_TEMPORARY_ACCOUNT),
              ],
              [COINFLOW_FEE_PAYER, PAYER, BYSTANDER],
            ),
          ),
        ]);

        await expect(confirmCharge(SIGNATURE)).rejects.toMatchObject({ code: 'not_a_payment' });
      });

      it('refuses the charge when the signed transfer is a part of what the payee got', async () => {
        await serve([
          rpcResult(
            charge([
              opened(TEMPORARY_ACCOUNT, PAYER),
              transfer(CREDITS_VAULT, TEMPORARY_ACCOUNT, CREDITS_VAULT, 300),
              transfer(TEMPORARY_ACCOUNT, PAYEE_ACCOUNT, PAYER, 300),
              closed(TEMPORARY_ACCOUNT),
            ]),
          ),
        ]);

        await expect(confirmCharge(SIGNATURE)).rejects.toMatchObject({ code: 'not_a_payment' });
      });

      it('never names the vault when the vault paid the payee account itself', async () => {
        await serve([
          rpcResult(charge([transfer(CREDITS_VAULT, PAYEE_ACCOUNT, CREDITS_VAULT, 500)])),
        ]);

        await expect(confirmCharge(SIGNATURE)).rejects.toMatchObject({ code: 'not_a_payment' });
      });
    });
  });

  describe('visibility polling', () => {
    it('retries while the transaction is not yet visible to the queried node', async () => {
      const server = await serve([rpcResult(null), rpcResult(paymentTx())]);

      const startedAt = Date.now();
      const payment = await confirmCharge(SIGNATURE);
      const elapsedMs = Date.now() - startedAt;

      expect(payment.amountCents).toBe(500);
      expect(server.hits).toBe(2);
      // First retry fires quickly (~250ms) rather than sleeping a flat 1.5s.
      expect(elapsedMs).toBeLessThan(1_000);
    });

    it('backs off progressively across consecutive misses before confirming', async () => {
      const server = await serve([
        rpcResult(null),
        rpcResult(null),
        rpcResult(null),
        rpcResult(paymentTx()),
      ]);

      const startedAt = Date.now();
      const payment = await confirmCharge(SIGNATURE);
      const elapsedMs = Date.now() - startedAt;

      expect(payment.amountCents).toBe(500);
      expect(server.hits).toBe(4);
      // 250 + 400 + 600 = 1250ms total across 3 retries (vs 4500ms at flat 1500ms).
      expect(elapsedMs).toBeGreaterThanOrEqual(1_150);
      expect(elapsedMs).toBeLessThan(2_500);
    });

    it('throws not_found once the deadline passes', async () => {
      const server = await serve([rpcResult(null)]);

      const error = await expectCode(
        confirmCharge(SIGNATURE, { timeoutMs: 50 }),
        'not_found',
      );

      expect(error.message).toContain(SIGNATURE);
      expect(server.hits).toBeGreaterThanOrEqual(2);
    });
  });

  describe('rejections', () => {
    it('throws failed_on_chain when the transaction landed but failed', async () => {
      const server = await serve([
        rpcResult(paymentTx({ err: { InstructionError: [0, { Custom: 1 }] } })),
      ]);
      await expectCode(confirmCharge(SIGNATURE), 'failed_on_chain');
    });

    it('throws not_a_payment when no HSUSD moved', async () => {
      const server = await serve([rpcResult(paymentTx({ pre: [], post: [] }))]);
      await expectCode(confirmCharge(SIGNATURE), 'not_a_payment');
    });

    it('throws not_a_payment when more than one wallet was credited', async () => {
      const server = await serve([
        rpcResult(
          paymentTx({
            pre: [
              { owner: PAYER, amount: cents(1000) },
              { owner: PAYEE, amount: '0' },
              { owner: 'ThirdWa11et111111111111111111111111111111111', amount: '0' },
            ],
            post: [
              { owner: PAYER, amount: cents(400) },
              { owner: PAYEE, amount: cents(500) },
              { owner: 'ThirdWa11et111111111111111111111111111111111', amount: cents(100) },
            ],
          }),
        ),
      ]);
      await expectCode(confirmCharge(SIGNATURE), 'not_a_payment');
    });

    it('throws not_a_payment for a self-transfer (deltas net to zero)', async () => {
      const server = await serve([
        rpcResult(
          paymentTx({
            pre: [
              { owner: PAYER, amount: cents(500) },
              { owner: PAYER, amount: '0' },
            ],
            post: [
              { owner: PAYER, amount: '0' },
              { owner: PAYER, amount: cents(500) },
            ],
          }),
        ),
      ]);
      await expectCode(confirmCharge(SIGNATURE), 'not_a_payment');
    });

    it('throws not_a_payment when the transaction has no balance metadata', async () => {
      const server = await serve([rpcResult(paymentTx({ meta: null }))]);
      await expectCode(confirmCharge(SIGNATURE), 'not_a_payment');
    });

    it('ignores balance entries without an owner', async () => {
      const server = await serve([
        rpcResult(
          paymentTx({
            pre: [
              { owner: PAYER, amount: cents(500) },
              { owner: PAYEE, amount: '0' },
              { amount: cents(999) },
            ],
            post: [
              { owner: PAYER, amount: '0' },
              { owner: PAYEE, amount: cents(500) },
              { amount: '0' },
            ],
          }),
        ),
      ]);
      const payment = await confirmCharge(SIGNATURE);
      expect(payment.amountCents).toBe(500);
    });
  });

  describe('app tokens', () => {
    // The asset is reported, never judged: the caller checks `mint` alongside
    // payee, amountCents and payer. An app token costs its issuer nothing, so a
    // server that skips that check releases HSUSD-priced value for free.
    const appTokenTx = (units = cents(500)) =>
      paymentTx({
        pre: [
          { owner: PAYER, amount: units, mint: OTHER_MINT },
          { owner: PAYEE, amount: '0', mint: OTHER_MINT },
        ],
        post: [
          { owner: PAYER, amount: '0', mint: OTHER_MINT },
          { owner: PAYEE, amount: units, mint: OTHER_MINT },
        ],
      });

    it('reports the mint that paid, so a caller can branch on the asset', async () => {
      const server = await serve([rpcResult(paymentTx())]);
      const payment = await confirmCharge(SIGNATURE);
      expect(payment.mint).toBe(HSUSD_MINT);
    });

    it('reports an app-token charge with the mint that settled it', async () => {
      const server = await serve([rpcResult(appTokenTx())]);

      const payment = await confirmCharge(SIGNATURE);

      expect(payment.mint).toBe(OTHER_MINT);
      expect(payment.amountCents).toBe(500);
    });

    it('refuses a transaction moving two assets at once as ambiguous', async () => {
      const server = await serve([
        rpcResult(
          paymentTx({
            pre: [
              { owner: PAYER, amount: cents(500) },
              { owner: PAYEE, amount: '0' },
              { owner: PAYER, amount: cents(500), mint: OTHER_MINT },
              { owner: PAYEE, amount: '0', mint: OTHER_MINT },
            ],
            post: [
              { owner: PAYER, amount: '0' },
              { owner: PAYEE, amount: cents(500) },
              { owner: PAYER, amount: '0', mint: OTHER_MINT },
              { owner: PAYEE, amount: cents(500), mint: OTHER_MINT },
            ],
          }),
        ),
      ]);
      await expectCode(confirmCharge(SIGNATURE), 'not_a_payment');
    });

  });

  describe('rpc failures', () => {
    it('throws rpc_error on a non-200 response once the deadline passes', async () => {
      const server = await serve([{ status: 500, body: 'oops' }]);
      await expectCode(
        confirmCharge(SIGNATURE, { timeoutMs: 0 }),
        'rpc_error',
      );
    });

    it('retries a transient failure and confirms within the deadline', async () => {
      const server = await serve([{ status: 429, body: 'rate limited' }, rpcResult(paymentTx())]);

      const payment = await confirmCharge(SIGNATURE);

      expect(payment.amountCents).toBe(500);
      expect(server.hits).toBe(2);
    });

    it('throws rpc_error on a JSON-RPC error body', async () => {
      const server = await serve([
        { body: { jsonrpc: '2.0', id: 1, error: { code: -32005, message: 'node is behind' } } },
      ]);
      const error = await expectCode(
        confirmCharge(SIGNATURE, { timeoutMs: 0 }),
        'rpc_error',
      );
      expect(error.message).toContain('node is behind');
    });

    it('throws rpc_error on an invalid JSON body', async () => {
      const server = await serve([{ rawBody: 'not json' }]);
      await expectCode(
        confirmCharge(SIGNATURE, { timeoutMs: 0 }),
        'rpc_error',
      );
    });

    it('throws rpc_error on a 200 body with neither result nor error', async () => {
      const server = await serve([{ body: { jsonrpc: '2.0', id: 1 } }]);
      await expectCode(
        confirmCharge(SIGNATURE, { timeoutMs: 0 }),
        'rpc_error',
      );
    });

    it('throws rpc_error when the endpoint is unreachable', async () => {
      process.env.SOLANA_RPC_URL = 'http://127.0.0.1:1/';
      await expectCode(confirmCharge(SIGNATURE, { timeoutMs: 0 }), 'rpc_error');
    });
  });

});


describe('checkCharge', () => {
  const PAYEE = 'uhpn1gHscLtCv1vkLSjYNNFXpZyJnGz1ynXWM9WaD7X';
  const mockCharge = (facts: Record<string, unknown>) => `mock-${Buffer.from(JSON.stringify(facts)).toString('base64url')}`;
  const expected = { payer: MOCK_WALLET, payee: PAYEE, mint: HSUSD_MINT, amountCents: 500, memo: 'entry-1' };

  beforeEach(() => {
    vi.stubEnv('BANKROLL_MOCK', '1');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('reads the charge and answers it when it matches what was sold', async () => {
    const signature = mockCharge({ amountCents: 500, payer: MOCK_WALLET, payee: PAYEE, memo: 'entry-1' });
    await expect(checkCharge(signature, expected)).resolves.toMatchObject({ signature, amountCents: 500, memo: 'entry-1' });
  });

  it.each([
    ['payee', { amountCents: 500, payer: MOCK_WALLET, payee: 'Other111', memo: 'entry-1' }],
    ['payer', { amountCents: 500, payer: 'Other111', payee: PAYEE, memo: 'entry-1' }],
    ['mint', { amountCents: 500, payer: MOCK_WALLET, payee: PAYEE, mint: 'Token111', memo: 'entry-1' }],
    ['amountCents', { amountCents: 400, payer: MOCK_WALLET, payee: PAYEE, memo: 'entry-1' }],
    ['memo', { amountCents: 500, payer: MOCK_WALLET, payee: PAYEE, memo: 'entry-2' }],
  ])('names %s as the field that differs', async (field, facts) => {
    const error = await checkCharge(mockCharge(facts), expected).catch((e) => e);
    expect(error).toBeInstanceOf(ChargeMismatchError);
    expect(error).toMatchObject({ field, charge: { signature: mockCharge(facts) } });
  });

  it('does not compare the memo when the terms leave it out, and treats null as "must carry none"', async () => {
    const withMemo = mockCharge({ amountCents: 500, payer: MOCK_WALLET, payee: PAYEE, memo: 'anything' });
    const { memo: _ignored, ...withoutMemo } = expected;
    await expect(checkCharge(withMemo, withoutMemo)).resolves.toBeTruthy();
    await expect(checkCharge(withMemo, { ...expected, memo: null })).rejects.toMatchObject({ field: 'memo' });
  });
});
