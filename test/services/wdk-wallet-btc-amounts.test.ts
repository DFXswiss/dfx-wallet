import { execFileSync } from 'child_process';
import path from 'path';

/**
 * Regression test for `patches/@tetherto+wdk-wallet-btc+1.0.0-beta.18.patch`.
 *
 * Unpatched, the package rounds a malformed UTXO value from the server
 * (`100000.5` becomes `100001`) and goes on to sign. The driver runs the real,
 * installed package against mocked server answers; see its header.
 */

type Operation = 'quote' | 'sign' | 'send' | 'maxSpendable' | 'balance';

interface Scenario {
  operation: Operation;
  server?: 'electrum' | 'blockbook';
  /** Raw JSON text of the server's list of unspent outputs. */
  unspent?: string;
  /** Raw JSON text of that list once a transaction was broadcast (default: empty). */
  unspentAfterBroadcast?: string;
  /** Raw JSON text of the server's balance answer. */
  balance?: string;
}

interface Outcome {
  result?: unknown;
  error?: string;
  signatures: number;
  broadcasts: number;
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

const UTXO_ERROR =
  "ProviderError: Malformed UTXO value in the bitcoin server's response: " +
  'expected a non-negative safe integer of satoshis.';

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

jest.setTimeout(60_000);

describe('@tetherto/wdk-wallet-btc patch: amounts reported by the server', () => {
  describe('malformed UTXO values from Electrum', () => {
    it.each(MALFORMED_VALUES)('rejects %s in quote and send before signing', (_name, value) => {
      for (const operation of ['quote', 'send'] as const) {
        expect(runOne({ operation, unspent: electrumUtxos(value) })).toEqual({
          error: UTXO_ERROR,
          signatures: 0,
          broadcasts: 0,
        });
      }
    });

    it.each(['quote', 'sign', 'send', 'maxSpendable'] as const)(
      'rejects the whole answer in %s when only one of several values is malformed',
      (operation) => {
        const unspent = electrumUtxos('100000', '200000.4');
        expect(runOne({ operation, unspent })).toEqual({
          error: UTXO_ERROR,
          signatures: 0,
          broadcasts: 0,
        });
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
      });
    });

    it('signs and broadcasts once', () => {
      expect(runOne({ operation: 'send', unspent })).toEqual({
        result: { hash: expect.stringMatching(/^[0-9a-f]{64}$/), fee: '282' },
        signatures: 1,
        broadcasts: 1,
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

  it('still reports a broadcast transaction when the answer after it is malformed', () => {
    const outcome = runOne({
      operation: 'send',
      unspent: electrumUtxos('100000'),
      unspentAfterBroadcast: electrumUtxos('100000.5'),
    });
    expect(outcome.error).toBeUndefined();
    expect(outcome.broadcasts).toBe(1);
  });

  describe('balances', () => {
    it.each([
      ['numbers', '{"confirmed":100000,"unconfirmed":-40000}', '60000'],
      ['integer strings', '{"confirmed":"100000","unconfirmed":"-40000"}', '60000'],
      ['no unconfirmed balance', '{"confirmed":100000}', '100000'],
    ])('accepts %s from Electrum', (_name, balance, expected) => {
      expect(runOne({ operation: 'balance', balance }).result).toBe(expected);
    });

    it.each([
      ['a fractional confirmed', '{"confirmed":100000.5,"unconfirmed":0}'],
      ['a negative confirmed', '{"confirmed":-1,"unconfirmed":0}'],
      ['a missing confirmed', '{"unconfirmed":0}'],
      ['a fractional unconfirmed', '{"confirmed":100000,"unconfirmed":"0.5"}'],
      ['two fractional, summing to an integer,', '{"confirmed":0.5,"unconfirmed":0.5}'],
    ])('rejects %s balance from Electrum', (_name, balance) => {
      expect(runOne({ operation: 'balance', balance }).error).toMatch(
        /^ProviderError: Malformed (un)?confirmed balance/,
      );
    });
  });

  describe('Blockbook', () => {
    const server = 'blockbook';

    it('accepts integer strings', () => {
      const balance = '{"balance":"100000","unconfirmedBalance":"-5"}';
      expect(runOne({ server, operation: 'balance', balance }).result).toBe('100000');
      expect(
        runOne({ server, operation: 'quote', unspent: blockbookUtxos('"100000"') }).result,
      ).toEqual({ fee: '282' });
    });

    it.each(['""', 'null', '"1e5"', '"100000.5"'])('rejects %s', (value) => {
      const balance = `{"balance":${value},"unconfirmedBalance":"0"}`;
      expect(runOne({ server, operation: 'balance', balance }).error).toMatch(
        /^ProviderError: Malformed confirmed balance/,
      );
      expect(runOne({ server, operation: 'send', unspent: blockbookUtxos(value) })).toEqual({
        error: UTXO_ERROR,
        signatures: 0,
        broadcasts: 0,
      });
    });
  });
});
