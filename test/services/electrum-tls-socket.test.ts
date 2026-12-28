import { getWdkConfigs } from '../../src/config/chains';

/**
 * Bitcoin talks to Electrum over TLS. In the Bare worklet the client's `tls` is
 * the pinned `bare-tls`, and the client configures its socket while connecting.
 * `bare-tls` 3.1.4 has none of the methods it calls, so every connection threw.
 *
 * This runs the real client against the real JavaScript of `bare-tls`. Only its
 * native addon and the TCP socket below it are replaced; there is no network.
 */
type TcpSocketMock = {
  setKeepAlive: jest.Mock;
  setNoDelay: jest.Mock;
  setTimeout: jest.Mock;
};

const mockTcpSockets: TcpSocketMock[] = [];

jest.mock('tls', () => jest.requireActual('bare-tls'));

jest.mock('../../node_modules/bare-tls/binding', () => ({
  context: () => ({}),
  init: () => ({}),
  handshake: () => true,
  destroy: () => undefined,
}));

jest.mock('bare-net', () => {
  const { EventEmitter } = jest.requireActual<typeof import('events')>('events');
  return {
    createConnection: () => {
      const socket = Object.assign(new EventEmitter(), {
        destroy: jest.fn(),
        setKeepAlive: jest.fn(),
        setNoDelay: jest.fn(),
        setTimeout: jest.fn(),
      });
      mockTcpSockets.push(socket);
      return socket;
    },
  };
});

type ElectrumClient = { connect: () => Promise<void> };
type ElectrumClientClass = new (port: number, host: string, protocol: string) => ElectrumClient;

const ElectrumClientImpl = jest.requireActual<ElectrumClientClass>('@mempool/electrum-client');

describe('Electrum client over the pinned bare-tls', () => {
  it('connects with the configured protocol and sets up the TCP socket below it', async () => {
    const bitcoin = getWdkConfigs().networks['bitcoin'] as unknown as {
      config: { client: { clientConfig: { host: string; port: number; protocol: string } } };
    };
    const { host, port, protocol } = bitcoin.config.client.clientConfig;
    const client = new ElectrumClientImpl(port, host, protocol);

    await expect(client.connect()).resolves.toBeUndefined();

    expect(mockTcpSockets).toHaveLength(1);
    const [socket] = mockTcpSockets;
    expect(socket?.setTimeout).toHaveBeenNthCalledWith(1, 60_000);
    expect(socket?.setKeepAlive).toHaveBeenCalledWith(true, 0);
    expect(socket?.setNoDelay).toHaveBeenCalledWith(true);
  });
});
