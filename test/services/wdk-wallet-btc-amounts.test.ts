import { execFileSync } from 'child_process';
import path from 'path';

/**
 * Regression test for `patches/@tetherto+wdk-wallet-btc+1.0.0-beta.18.patch`.
 *
 * Unpatched, the package rounds a malformed UTXO value from the server
 * (`100000.5` becomes `100001`) and goes on to sign, can miss pending debits in
 * the balance, and reports a sent transaction as failed when a later answer is
 * unusable. The driver runs the real, installed package against mocked
 * server answers; see its header.
 */

type Operation = 'quote' | 'sign' | 'send' | 'sendRaw' | 'maxSpendable' | 'balance';

/** The server answers are raw JSON text. */
interface Scenario {
  operation: Operation;
  server?: 'electrum' | 'electrum-ws' | 'blockbook';
  unspent?: string;
  /** The list of unspent outputs once a transaction was broadcast (default: empty). */
  unspentAfterBroadcast?: string;
  balance?: string;
  feeEstimate?: string;
  recommendedFees?: string;
  wrongPreviousTransaction?: boolean;
}

interface Outcome {
  result?: unknown;
  error?: string;
  signatures: number;
  broadcasts: number;
  polls: number;
}

const DRIVER = path.join(__dirname, '../helpers/wdk-wallet-btc-driver.mjs');

function runOne(scenario: Scenario): Outcome {
  const stdout = execFileSync(process.execPath, [DRIVER], {
    input: JSON.stringify([scenario]),
    encoding: 'utf8',
    timeout: 30_000,
  });
  const [outcome] = JSON.parse(stdout) as Outcome[];
  if (!outcome) throw new Error('The driver returned no outcome');
  return outcome;
}

/** An Electrum list of unspent outputs; each value is raw JSON text, null leaves the field out. */
function electrumUtxos(...values: (string | null)[]): string {
  const entries = values.map((value, index) => {
    const amount = value === null ? '' : `,"value":${value}`;
    return `{"tx_hash":"${'ab'.repeat(32)}","tx_pos":${index},"height":800000${amount}}`;
  });
  return `[${entries.join(',')}]`;
}

function blockbookUtxos(value: string): string {
  return `[{"txid":"${'ab'.repeat(32)}","vout":0,"height":800000,"value":${value}}]`;
}

/** The outcome of a call that is refused before anything is signed or sent. */
function refused(error: string): Outcome {
  return { error, signatures: 0, broadcasts: 0, polls: 0 };
}

const UTXO_ERROR =
  "ProviderError: Malformed UTXO value in the bitcoin server's response: " +
  'expected a non-negative safe integer of satoshis.';
const FEE_ERROR = "ProviderError: Malformed fee rate in the bitcoin server's response.";
const HASH_ERROR = "ProviderError: Malformed transaction hash in the bitcoin server's response.";
const SENT = { hash: expect.stringMatching(/^[0-9a-f]{64}$/), fee: '282' };

const MALFORMED_VALUES: [string, string | null][] = [
  ['a fraction', '100000.5'],
  ['a fraction as a string', '"100000.5"'],
  ['a negative number', '-100000'],
  ['a negative string', '"-100000"'],
  ['Infinity', '1e999'],
  ['Infinity as a string', '"Infinity"'],
  ['NaN as a string', '"NaN"'],
  ['a number above the safe range', '9007199254740992'],
  ['a string above the safe range', '"9007199254740993"'],
  ['exponent notation as a string', '"1e5"'],
  ['hexadecimal notation as a string', '"0x186a0"'],
  ['a padded string', '" 100000"'],
  ['an empty string', '""'],
  ['a boolean', 'true'],
  ['an array', '[100000]'],
  ['null', 'null'],
  ['a missing value', null],
];

const SERVERS = ['electrum', 'electrum-ws', 'blockbook'] as const;
const HASH = `"${'ab'.repeat(32)}"`;
const UPPER_CASE_HASH = `"${'AB'.repeat(32)}"`;
// Turning such a value into a string throws.
const OBJECT = '{"toString":1}';

/** A list of one unspent output; hash and index are raw JSON text. */
function oneUtxo(server: (typeof SERVERS)[number], hash: string, index: string): string {
  const [hashKey, indexKey] = server === 'blockbook' ? ['txid', 'vout'] : ['tx_hash', 'tx_pos'];
  return `[{"${hashKey}":${hash},"${indexKey}":${index},"value":100000}]`;
}

jest.setTimeout(60_000);

describe('@tetherto/wdk-wallet-btc patch: values reported by the server', () => {
  describe('malformed UTXO values from Electrum', () => {
    it.each(MALFORMED_VALUES)('rejects %s in quote and send before signing', (_name, value) => {
      for (const operation of ['quote', 'send'] as const) {
        expect(runOne({ operation, unspent: electrumUtxos(value) })).toEqual(refused(UTXO_ERROR));
      }
    });

    it.each(['quote', 'sign', 'send', 'maxSpendable'] as const)(
      'rejects the whole answer in %s when only one of several values is malformed',
      (operation) => {
        const unspent = electrumUtxos('100000', '200000.4');
        expect(runOne({ operation, unspent })).toEqual(refused(UTXO_ERROR));
      },
    );
  });

  describe.each([
    ['numbers', '100000'],
    ['integer strings', '"100000"'],
  ])('well-formed UTXO values as %s', (_name, value) => {
    const unspent = electrumUtxos(value);

    it('quotes the fee', () => {
      expect(runOne({ operation: 'quote', unspent })).toEqual({
        result: { fee: '282' },
        signatures: 0,
        broadcasts: 0,
        polls: 0,
      });
    });

    it('signs and broadcasts once', () => {
      expect(runOne({ operation: 'send', unspent })).toEqual({
        result: SENT,
        signatures: 1,
        broadcasts: 1,
        polls: 1,
      });
    });

    it('computes the maximum spendable amount', () => {
      expect(runOne({ operation: 'maxSpendable', unspent }).result).toEqual({
        amount: '99412',
        fee: '294',
        changeValue: '294',
      });
    });
  });

  // bitcoinjs-lib cuts trailing characters off and accepts the rest.
  it.each([
    ['is too short', '"abab"'],
    ['has a trailing hexadecimal character', HASH.replace(/"$/, 'a"')],
    ['has a trailing other character', HASH.replace(/"$/, 'z"')],
    ['has a trailing line break', HASH.replace(/"$/, '\\n"')],
    ['has another character inside', HASH.replace('"ab', '"zz')],
    ['is a number', '7'],
    ['is an object', OBJECT],
    ['is null', 'null'],
  ])('signs nothing when the hash of an unspent output %s', (_name, hash) => {
    for (const server of SERVERS) {
      expect(runOne({ server, operation: 'send', unspent: oneUtxo(server, hash, '0') })).toEqual(
        refused(HASH_ERROR),
      );
    }
  });

  it('sends nothing when the index of an unspent output is malformed', () => {
    const unspent = oneUtxo('electrum', HASH, '"0"');
    const outcome = runOne({ operation: 'send', unspent });
    expect(outcome.error).toBeDefined();
    expect(outcome.broadcasts).toBe(0);
  });

  describe('answers after a successful broadcast', () => {
    it.each([
      ['electrum', electrumUtxos('100000'), electrumUtxos('100000.5')],
      ['blockbook', blockbookUtxos('"100000"'), blockbookUtxos('"100000.5"')],
    ] as const)(
      'reports the transaction as sent when a value from %s is malformed',
      (server, unspent, unspentAfterBroadcast) => {
        // The spent output is still listed, so the poll runs until its time is over.
        expect(runOne({ server, operation: 'send', unspent, unspentAfterBroadcast })).toEqual({
          result: SENT,
          signatures: 1,
          broadcasts: 1,
          polls: 2,
        });
      },
    );

    it('stops polling once the spent output is gone, whatever the other values are', () => {
      const outcome = runOne({
        server: 'blockbook',
        operation: 'send',
        unspent: blockbookUtxos('"100000"'),
        unspentAfterBroadcast: blockbookUtxos('"100000.5"').replace('"vout":0', '"vout":7'),
      });
      expect(outcome).toEqual({ result: SENT, signatures: 1, broadcasts: 1, polls: 1 });
    });

    // None of these shows that the spent output is gone, so the poll runs until its time is over.
    describe.each(SERVERS)('from %s', (server) => {
      const outpoint = (hash: string, index: string) => oneUtxo(server, hash, index);
      const unspent = outpoint(HASH, '0');

      it.each([
        ['null', 'null'],
        ['a string', '"busy"'],
        ['an object', '{"error":"busy"}'],
        ['a list of null', '[null]'],
        ['a list of strings', '["busy"]'],
        ['an object as hash', outpoint(OBJECT, '0')],
        ['an object as index', outpoint(HASH, OBJECT)],
        ['a number as hash', outpoint('7', '0')],
        ['a short hash', outpoint('"abab"', '0')],
        ['a string as index', outpoint(HASH, '"0"')],
        ['a missing index', outpoint(HASH, '0').replace(/"(vout|tx_pos)":0,/, '')],
        ['a negative index', outpoint(HASH, '-1')],
        ['an index above 0xffffffff', outpoint(HASH, '4294967296')],
      ])('reports the transaction as sent and polls on after %s', (_name, answer) => {
        expect(
          runOne({ server, operation: 'send', unspent, unspentAfterBroadcast: answer }),
        ).toEqual({ result: SENT, signatures: 1, broadcasts: 1, polls: 2 });
      });

      it.each([
        ['upper case before and lower case after', UPPER_CASE_HASH, HASH],
        ['lower case before and upper case after', HASH, UPPER_CASE_HASH],
      ])('still sees the spent output with its hash in %s', (_name, before, after) => {
        expect(
          runOne({
            server,
            operation: 'send',
            unspent: outpoint(before, '0'),
            unspentAfterBroadcast: outpoint(after, '0'),
          }),
        ).toEqual({ result: SENT, signatures: 1, broadcasts: 1, polls: 2 });
      });
    });

    it('reports the transaction as sent when Blockbook answers no JSON', () => {
      const outcome = runOne({
        server: 'blockbook',
        operation: 'send',
        unspent: blockbookUtxos('"100000"'),
        unspentAfterBroadcast: 'no JSON',
      });
      expect(outcome).toEqual({ result: SENT, signatures: 1, broadcasts: 1, polls: 2 });
    });
  });

  describe.each(['electrum', 'electrum-ws'] as const)('balances from %s', (server) => {
    const operation = 'balance';

    it.each([
      ['numbers', '{"confirmed":100000,"unconfirmed":40000}', '140000'],
      ['pending outgoing funds', '{"confirmed":100000,"unconfirmed":-40000}', '60000'],
      ['integer strings', '{"confirmed":"100000","unconfirmed":"-40000"}', '60000'],
      ['no unconfirmed balance', '{"confirmed":100000}', '100000'],
    ])('accepts %s', (_name, balance, expected) => {
      expect(runOne({ server, operation, balance }).result).toBe(expected);
    });

    it.each(['0', '-900000', '"x"', 'null'])(
      'ignores an extra unconfirmedOutgoing of %s',
      (extra) => {
        const balance = `{"confirmed":100000,"unconfirmed":-40000,"unconfirmedOutgoing":${extra}}`;
        expect(runOne({ server, operation, balance }).result).toBe('60000');
      },
    );

    it.each([
      ['a fractional confirmed', '{"confirmed":100000.5,"unconfirmed":0}'],
      ['a negative confirmed', '{"confirmed":-1,"unconfirmed":0}'],
      ['a missing confirmed', '{"unconfirmed":0}'],
      ['a fractional unconfirmed', '{"confirmed":100000,"unconfirmed":"0.5"}'],
      ['two fractional, summing to an integer,', '{"confirmed":0.5,"unconfirmed":0.5}'],
      [
        'a malformed unconfirmed, despite unconfirmedOutgoing,',
        '{"confirmed":100000,"unconfirmed":0.5,"unconfirmedOutgoing":0}',
      ],
    ])('rejects %s balance', (_name, balance) => {
      expect(runOne({ server, operation, balance }).error).toMatch(
        /^ProviderError: Malformed (un)?confirmed balance/,
      );
    });
  });

  describe('fee estimates', () => {
    const unspent = electrumUtxos('100000');

    it.each(['electrum', 'electrum-ws'] as const)('accepts a rate from %s', (server) => {
      const feeEstimate = '0.00002';
      expect(runOne({ server, operation: 'quote', unspent, feeEstimate }).result).toEqual({
        fee: '282',
      });
    });

    it.each(['true', '[0.00002]', '1e999', '-0.5', '"0x1"', '{}'])('rejects %s', (feeEstimate) => {
      for (const operation of ['quote', 'send', 'maxSpendable'] as const) {
        expect(runOne({ operation, unspent, feeEstimate })).toEqual(refused(FEE_ERROR));
      }
    });
  });

  describe('signed raw transactions', () => {
    it('sends one whose previous transaction is the one it spends', () => {
      expect(runOne({ operation: 'sendRaw' })).toMatchObject({ result: SENT, broadcasts: 1 });
    });

    it('sends nothing when the server states another previous transaction', () => {
      const outcome = runOne({ operation: 'sendRaw', wrongPreviousTransaction: true });
      expect(outcome.error).toMatch(/^AssertionError: Previous transaction id mismatch/);
      expect(outcome.broadcasts).toBe(0);
    });
  });

  describe('Blockbook', () => {
    const server = 'blockbook';
    const unspent = blockbookUtxos('"100000"');

    it('accepts integer strings', () => {
      expect(runOne({ server, operation: 'quote', unspent }).result).toEqual({ fee: '282' });
      expect(runOne({ server, operation: 'maxSpendable', unspent }).result).toMatchObject({
        amount: '99412',
      });
    });

    it.each(['""', 'null', '"1e5"', '"100000.5"'])('rejects the amount %s', (value) => {
      const balance = `{"balance":${value},"unconfirmedBalance":"0"}`;
      expect(runOne({ server, operation: 'balance', balance }).error).toMatch(
        /^ProviderError: Malformed confirmed balance/,
      );
      expect(runOne({ server, operation: 'send', unspent: blockbookUtxos(value) })).toEqual(
        refused(UTXO_ERROR),
      );
    });

    // beta.9 reports confirmed plus unconfirmed, whatever the transaction details say. beta.18
    // works out the pending debits from the details, and misses them when those are incomplete.
    describe('pending balance', () => {
      // The first account of the test mnemonic.
      const own = 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu';
      const owned = `"isAddress":true,"addresses":["${own}"]`;
      const spend = (vin: string, vout = '') =>
        `{"txid":"aa","blockHeight":-1,"vin":[${vin}],"vout":[${vout}]}`;
      const debit = `{"txid":"bb","n":0,${owned},"value":"40000"}`;

      it.each([
        ['missing details', ''],
        ['details of null', ',"transactions":null'],
        ['no pending transaction', ',"transactions":[]'],
        ['complete details', `,"transactions":[${spend(debit)}]`],
        ['an extra unconfirmedOutgoing', ',"unconfirmedOutgoing":0'],
        [
          'an invalid address list',
          `,"transactions":[${spend('{"txid":"bb","isAddress":true,"addresses":[null,7],"value":"40000"}')}]`,
        ],
        [
          'a string as block height',
          `,"transactions":[{"txid":"aa","blockHeight":"-1","vin":[${debit}],"vout":[]}]`,
        ],
        [
          // Output 0 of the first one is spent by the second one, which leaves out "vout":0.
          'chained transactions with an omitted zero index',
          `,"transactions":[${spend(debit, `{"n":0,${owned},"value":"30000"}`)},` +
            `{"txid":"cc","blockHeight":-1,"vin":[{"txid":"aa","n":0,${owned},"value":"30000"}],"vout":[]}]`,
        ],
      ])('subtracts the pending debit with %s', (_name, details) => {
        const balance = `{"balance":"100000","unconfirmedBalance":"-40000"${details}}`;
        expect(runOne({ server, operation: 'balance', balance }).result).toBe('60000');
      });

      it.each([
        ['"-5"', '99995'],
        ['"5"', '100005'],
        ['"0"', '100000'],
      ])('adds an unconfirmed balance of %s', (unconfirmed, expected) => {
        const balance = `{"balance":"100000","unconfirmedBalance":${unconfirmed}}`;
        expect(runOne({ server, operation: 'balance', balance }).result).toBe(expected);
      });

      it.each(['"-0.5"', '""', 'true', '{}'])('rejects an unconfirmed balance of %s', (value) => {
        const balance = `{"balance":"100000","unconfirmedBalance":${value}}`;
        expect(runOne({ server, operation: 'balance', balance }).error).toMatch(
          /^ProviderError: Malformed unconfirmed balance/,
        );
      });
    });

    it('takes the fallback when its fee estimate is malformed, and checks that too', () => {
      const scenario = { server, operation: 'quote', unspent, feeEstimate: 'true' } as const;
      expect(runOne({ ...scenario, recommendedFees: '{"fastestFee":2}' }).result).toEqual({
        fee: '282',
      });
      expect(runOne({ ...scenario, recommendedFees: '{"fastestFee":true}' })).toEqual(
        refused(FEE_ERROR),
      );
    });
  });
});
