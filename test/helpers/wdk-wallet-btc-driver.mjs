/**
 * Runs the installed (patched) `@tetherto/wdk-wallet-btc` against mocked server
 * answers, in a plain Node process. The package is ESM and Jest would need its
 * whole dependency tree transformed, so the test starts this file instead.
 *
 * Electrum answers come from a loopback TCP server or a replaced `WebSocket`
 * through the package's own clients, Blockbook answers from a replaced `fetch`.
 * Nothing leaves the machine.
 *
 * stdin: a JSON array of scenarios, stdout: a JSON array of outcomes.
 * Server answers are raw JSON text, so that a number arrives as a server sends it.
 */
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import process from 'node:process';

import {
  BlockbookClient,
  ElectrumTcp,
  ElectrumWs,
  WalletAccountBtc,
} from '@tetherto/wdk-wallet-btc';
import { address as btcAddress, Psbt, Transaction } from 'bitcoinjs-lib';

// Public BIP-39 test vector, never a funded wallet.
const TEST_MNEMONIC = `${'abandon '.repeat(11)}about`;
const RECIPIENT = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq';
// Two polls of the unspent outputs after the broadcast.
const POLL_TIMEOUT_MS = 600;

let scenario = {};
let signatures = 0;
let broadcasts = 0;
let polls = 0;

const signInputHD = Psbt.prototype.signInputHD;
Psbt.prototype.signInputHD = function (...args) {
  signatures += 1;
  return signInputHD.apply(this, args);
};

function unspentAnswer() {
  if (broadcasts === 0) return scenario.unspent;
  polls += 1;
  return scenario.unspentAfterBroadcast ?? '[]';
}

function electrumAnswer(method) {
  switch (method) {
    case 'server.version':
      return '["mock", "1.4"]';
    case 'blockchain.scripthash.listunspent':
      return unspentAnswer();
    case 'blockchain.scripthash.get_balance':
      return scenario.balance;
    case 'blockchain.estimatefee':
      return scenario.feeEstimate;
    case 'blockchain.transaction.get':
      return scenario.previousTransaction;
    case 'blockchain.transaction.broadcast':
      broadcasts += 1;
      return '"accepted"';
    default:
      throw new Error(`Unexpected Electrum method: ${method}`);
  }
}

function electrumResponse(request) {
  const { id, method } = JSON.parse(request);
  return `{"jsonrpc":"2.0","id":${id},"result":${electrumAnswer(method)}}`;
}

const server = createServer((socket) => {
  let buffer = '';
  socket.setEncoding('utf8');
  socket.on('error', () => {});
  socket.on('data', (chunk) => {
    const lines = (buffer + chunk).split('\n');
    buffer = lines.pop();
    for (const line of lines) socket.write(`${electrumResponse(line)}\n`);
  });
});

globalThis.WebSocket = class {
  readyState = 1;

  constructor() {
    queueMicrotask(() => this.onopen());
  }

  send(request) {
    queueMicrotask(() => this.onmessage({ data: electrumResponse(request) }));
  }

  close() {
    this.onclose?.();
  }
};

function blockbookAnswer(url) {
  if (url.includes('/v2/utxo/')) return unspentAnswer();
  if (url.includes('/v2/address/')) return scenario.balance;
  if (url.includes('/v1/estimatefee/')) return scenario.feeEstimate;
  if (url.includes('/fees/recommended')) return scenario.recommendedFees;
  if (url.includes('/v2/sendtx/')) {
    broadcasts += 1;
    return '{"result":"accepted"}';
  }
  throw new Error(`Unexpected URL: ${url}`);
}

globalThis.fetch = async (url) => new Response(blockbookAnswer(String(url)), { status: 200 });

function createClient(port) {
  switch (scenario.server) {
    case 'blockbook':
      return new BlockbookClient({ url: 'http://blockbook.invalid/api' });
    case 'electrum-ws':
      return new ElectrumWs({ url: 'ws://electrum.invalid' });
    default:
      return new ElectrumTcp({ host: '127.0.0.1', port });
  }
}

/** Sends a signed raw transaction whose previous transaction the server states rightly or wrongly. */
async function sendRaw(account) {
  const previous = (value) => {
    const tx = new Transaction();
    tx.addInput(new Uint8Array(32).fill(1), 0);
    tx.addOutput(btcAddress.toOutputScript(RECIPIENT), 1n);
    tx.addOutput(btcAddress.toOutputScript(account._address), value);
    return tx;
  };
  const txid = previous(100_000n).getId();
  scenario.unspent = `[{"tx_hash":"${txid}","tx_pos":1,"height":1,"value":100000}]`;
  const raw = await account.signTransaction({ to: RECIPIENT, value: 50_000, feeRate: 2 });
  const stated = previous(scenario.wrongPreviousTransaction ? 900_000n : 100_000n);
  scenario.previousTransaction = `"${stated.toHex()}"`;
  return account.sendTransaction(raw, POLL_TIMEOUT_MS);
}

function run(account) {
  // Without a fee estimate in the scenario, the caller sets the fee rate.
  const fee = scenario.feeEstimate === undefined ? { feeRate: 2 } : {};
  const tx = { to: RECIPIENT, value: 50_000, ...fee };
  switch (scenario.operation) {
    case 'quote':
      return account.quoteSendTransaction(tx);
    case 'sign':
      return account.signTransaction(tx);
    case 'send':
      return account.sendTransaction(tx, POLL_TIMEOUT_MS);
    case 'sendRaw':
      return sendRaw(account);
    case 'maxSpendable':
      return account.getMaxSpendable(fee);
    case 'balance':
      return account.getBalance();
    default:
      throw new Error(`Unknown operation: ${scenario.operation}`);
  }
}

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();

const outcomes = [];
for (const next of JSON.parse(readFileSync(0, 'utf8'))) {
  scenario = next;
  signatures = 0;
  broadcasts = 0;
  polls = 0;

  const client = createClient(port);
  const account = new WalletAccountBtc(TEST_MNEMONIC, "0'/0/0", { network: 'bitcoin', client });

  let outcome;
  try {
    outcome = { result: await run(account) };
  } catch (error) {
    outcome = { error: `${error.name}: ${error.message}` };
  }
  outcomes.push({ ...outcome, signatures, broadcasts, polls });
  await client.close();
}

server.close();
process.stdout.write(
  JSON.stringify(outcomes, (_key, value) => (typeof value === 'bigint' ? `${value}` : value)),
);
