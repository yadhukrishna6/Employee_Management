import { prisma } from '../config/database';
import { ULPClient } from './ulp-lite';

/**
 * License state (deployment credentials, cached lease) lives in Postgres, not on disk:
 * Render's filesystem is wiped on every deploy/restart, and the activation token works
 * only once, so a lost state file means the app can never re-activate.
 */
const STATE_ID = 'default';
let writes: Promise<void> = Promise.resolve();

async function loadState(): Promise<string | undefined> {
  await prisma.$executeRawUnsafe(
    'CREATE TABLE IF NOT EXISTS ulp_state (id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())',
  );
  const rows = await prisma.$queryRaw<{ data: string }[]>`SELECT data FROM ulp_state WHERE id = ${STATE_ID}`;
  return rows[0]?.data;
}

/** Writes are chained so they land in order; failures are logged, never thrown. */
function saveState(json: string): void {
  writes = writes
    .then(() => prisma.$executeRaw`
      INSERT INTO ulp_state (id, data, updated_at) VALUES (${STATE_ID}, ${json}, now())
      ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`)
    .then(() => undefined)
    .catch((err) => console.warn(`[ULP] Could not save license state: ${err?.message || err}`));
}

export async function createLicenseClient(): Promise<ULPClient> {
  const ulp = new ULPClient({
    endpoint: 'https://invoice-test-api.blueleaftechit.com',
    vendorId: 'f8c19636-f75b-4aff-aad1-15ac8a1032d5',
    productCode: 'EMP-MGT',
    // Vendor Ed25519 public key (kid k-f8c19636-mx5wgnqf-bee6bc). Public, safe to commit; ULP_PUBLIC_KEY overrides it.
    trustedPublicKeyPem: process.env.ULP_PUBLIC_KEY || `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAjPcl83T6RDugQNK+7zVoKyE8BEEBmfqpJXevssoseyo=
-----END PUBLIC KEY-----`,
    licenseKey: process.env.ULP_LICENSE_KEY!,
    machineFingerprint: process.env.ULP_MACHINE_ID || undefined,
    initialState: await loadState(),
    onSave: saveState,
  });
  ulp.ensureActivated(process.env.ULP_ACTIVATION_TOKEN) // first start only; skipped once the state is saved
    .then(() => ulp.startHeartbeat())
    .catch((e) => console.error('License activation failed:', e.message));
  return ulp;
}
