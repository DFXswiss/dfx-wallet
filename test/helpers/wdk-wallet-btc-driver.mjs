/**
 * Runs the installed (patched) `@tetherto/wdk-wallet-btc` against mocked server
 * answers, in a plain Node process. The package is ESM and Jest would need its
 * whole dependency tree transformed, so the test starts this file instead.
 *
 * Electrum answers come from a loopback TCP server through the package's own
 * Electrum client, Blockbook answers from a replaced `fetch`. Nothing leaves
 * the machine.
 *
 * stdin: a JSON array of scenarios, stdout: a JSON array of outcomes.
 * Server answers are raw JSON text, so that a number arrives as a server sends it.
 */
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import process from 'node:process';

import { BlockbookClient, ElectrumTcp, WalletAccountBtc } from '@tetherto/wdk-wallet-btc';
import { Psbt } from 'bitcoinjs-lib';

// Public BIP-39 test vector, never a funded wallet.
const TEST_MNEMONIC = `${'abandon '.repeat(11)}about`;
const RECIPIENT = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq';
const TX = { to: RECIPIENT, value: 50_000, feeRate: 2 };
// One poll of the unspent outputs after the broadcast.
const POLL_TIMEOUT_MS = 300;

let scenario = {};
let signatures = 0;
let broadcasts = 0;

const signInputHD = Psbt.prototype.signInputHD;
Psbt.prototype.signInputHD = function (...args) {
  signatures += 1;
  return signInputHD.apply(this, args);
};

function electrumAnswer(method) {
  switch (method) {
    case 'server.version':
      return '["mock", "1.4"]';
    case 'blockchain.scripthash.listunspent':
      return broadcasts > 0 ? (scenario.unspentAfterBroadcast ?? '[]') : scenario.unspent;
    case 'blockchain.scripthash.get_balance':
      return scenario.balance;
    case 'blockchain.transaction.broadcast':
      broadcasts += 1;
      return '"accepted"';
    default:
      throw new Error(`Unexpected Electrum method: ${method}`);
  }
}

const server = createServer((socket) => {
  let buffer = '';
  socket.setEncoding('utf8');
  socket.on('error', () => {});
  socket.on('data', (chunk) => {
    const lines = (buffer + chunk).split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      const { id, method } = JSON.parse(line);
      socket.write(`{"jsonrpc":"2.0","id":${id},"result":${electrumAnswer(method)}}\n`);
    }
  });
});

globalThis.fetch = async (url) => {
  const body = String(url).includes('/v2/utxo/') ? scenario.unspent : scenario.balance;
  return new Response(body, { status: 200 });
};

function run(account, operation) {
  switch (operation) {
    case 'quote':
      return account.quoteSendTransaction(TX);
    case 'sign':
      return account.signTransaction(TX);
    case 'send':
      return account.sendTransaction(TX, POLL_TIMEOUT_MS);
    case 'maxSpendable':
      return account.getMaxSpendable({ feeRate: 2 });
    case 'balance':
      return account.getBalance();
    default:
      throw new Error(`Unknown operation: ${operation}`);
  }
}

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();

const outcomes = [];
for (const next of JSON.parse(readFileSync(0, 'utf8'))) {
  scenario = next;
  signatures = 0;
  broadcasts = 0;

  const client =
    scenario.server === 'blockbook'
      ? new BlockbookClient({ url: 'http://blockbook.invalid/api' })
      : new ElectrumTcp({ host: '127.0.0.1', port });
  const account = new WalletAccountBtc(TEST_MNEMONIC, "0'/0/0", { network: 'bitcoin', client });

  let outcome;
  try {
    outcome = { result: await run(account, scenario.operation) };
  } catch (error) {
    outcome = { error: `${error.name}: ${error.message}` };
  }
  outcomes.push({ ...outcome, signatures, broadcasts });
  await client.close();
}

server.close();
process.stdout.write(
  JSON.stringify(outcomes, (_key, value) => (typeof value === 'bigint' ? `${value}` : value)),
);
