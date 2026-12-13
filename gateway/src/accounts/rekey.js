// `gateway-admin rekey`: re-encrypts every connected-account token and pending code verifier under the
// active key of GATEWAY_TOKEN_KEYS. Each batch is one transaction, so an interrupted run leaves every
// row readable under some key in the ring. Rows already under the active key are skipped, so the
// command can be run again safely. See docs/mcp-gateway-plan.md section 7 and gateway/README.md.
import { withTransaction } from '../db/transaction.js';
import { createAccountStore, createOAuthStateStore } from '../db/stores.js';
import { kidOf } from './crypto.js';

const BATCH_SIZE = 100;
const accounts = createAccountStore();
const pending = createOAuthStateStore();

/**
 * @param {{ pool: import('pg').Pool, cipher: import('./crypto.js').TokenCipher, batchSize?: number }} options
 * @returns {Promise<{ accounts: number, pendingStates: number }>} rows re-encrypted by this run
 */
export async function rekeyAll({ pool, cipher, batchSize = BATCH_SIZE }) {
  const activeKid = cipher.activeKid;
  let rekeyedAccounts = 0;
  for (;;) {
    const moved = await withTransaction(pool, async (client) => {
      const rows = await accounts.staleBatch(client, activeKid, batchSize);
      for (const row of rows) {
        const aad = `${row.user_sub}|${row.provider_id}|${row.id}`;
        const plaintext = cipher.decrypt(row.token_ciphertext, aad);
        await accounts.replaceCiphertext(client, row.id, cipher.encrypt(plaintext, aad), activeKid);
      }
      return rows.length;
    });
    if (moved === 0) break;
    rekeyedAccounts += moved;
  }

  let rekeyedPending = 0;
  await withTransaction(pool, async (client) => {
    for (const row of await pending.pendingVerifiers(client)) {
      if (kidOf(row.code_verifier) === activeKid) continue;
      const aad = `${row.user_sub}|${row.provider_id}|oauth-state:${row.state}`;
      const plaintext = cipher.decrypt(row.code_verifier, aad);
      await pending.replaceVerifier(client, row.state, cipher.encrypt(plaintext, aad));
      rekeyedPending += 1;
    }
  });
  return { accounts: rekeyedAccounts, pendingStates: rekeyedPending };
}
