import { createMcpStore, type McpSignIn, type McpStore, type SecretCipher } from './mcp-servers'

const PREFIX = 'locked:'

/** Stands in for the keychain. What it writes does not contain the text. */
export const TEST_CIPHER: SecretCipher = {
  available: () => true,
  encrypt: (text) => Buffer.from(PREFIX + Buffer.from(text).toString('hex')),
  decrypt: (data) => Buffer.from(data.toString().slice(PREFIX.length), 'hex').toString()
}

const NO_SIGN_IN: McpSignIn = {
  open: async () => {
    throw new Error('This test signs in nowhere.')
  },
  renew: async (_url, login) => login
}

export function testStore(
  dir: string,
  { cipher = TEST_CIPHER, signIn = NO_SIGN_IN, renewWaitMs = 10_000 } = {}
): McpStore {
  return createMcpStore(dir, cipher, signIn, renewWaitMs)
}
