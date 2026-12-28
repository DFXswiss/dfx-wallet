const mockResolveIncomingPath = jest.fn();

jest.mock('@/config/deep-links', () => ({
  resolveIncomingPath: (path: string, initial: boolean) => mockResolveIncomingPath(path, initial),
}));

// eslint-disable-next-line import/first
import { redirectSystemPath } from '../../app/+native-intent';

describe('redirectSystemPath', () => {
  beforeEach(() => {
    mockResolveIncomingPath.mockReset();
    mockResolveIncomingPath.mockReturnValue('/');
  });

  it('delegates incoming paths to the pure resolver', () => {
    mockResolveIncomingPath.mockReturnValue('/buy');
    expect(redirectSystemPath({ path: 'dfxwallet://buy', initial: true })).toBe('/buy');
    expect(mockResolveIncomingPath).toHaveBeenCalledWith('dfxwallet://buy', true);
  });

  it.each([
    [true, '/'],
    [false, ''],
  ])('never exposes a broken path to the router (initial: %s)', (initial, expected) => {
    mockResolveIncomingPath.mockImplementationOnce(() => {
      throw new Error('malformed native intent');
    });

    expect(redirectSystemPath({ path: 'broken', initial })).toBe(expected);
  });
});
