/**
 * ULP Lite — thin licensing client for Node.js 18+ (single file, no dependencies).
 * Protocol: sdks/lite/PROTOCOL.md. The server decides the lock state and the popup
 * texts and signs them into every lease (`ulp_state`); this client only activates,
 * heartbeats (HMAC), verifies Ed25519 signatures and caches the newest valid token.
 *
 *   const ulp = new ULPClient({ endpoint, vendorId, productCode, licenseKey, trustedPublicKeyPem });
 *   await ulp.ensureActivated(process.env.ULP_ACTIVATION_TOKEN);
 *   app.use(async (req, res, next) => {
 *     const state = await ulp.state();          // heartbeats when due, never throws
 *     if (state.locked) return res.status(state.httpStatus()).json(state);
 *     res.locals.licenseNotices = state.notices; // show as popups / banners
 *     next();
 *   });
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const ISSUER = 'urn:invoicespider:laas';
const SKEW = 300;
const NEGATIVE = ['REVOKED', 'SUSPENDED', 'EXPIRED'];

export interface ULPClientConfig {
  endpoint: string; // e.g. https://licensing.example.com (no /api)
  vendorId: string; productCode: string; licenseKey: string;
  trustedPublicKeyPem: string; // one or more `-----BEGIN PUBLIC KEY-----` blocks (Ed25519 SPKI)
  stateFile?: string; // default ./.ulp/lite-state.json
  machineFingerprint?: string | (() => string); // fixed id (Docker/Render): 64 lowercase hex as-is, else SHA-256. Default: hostname
  heartbeatIntervalMs?: number; // default 6 hours
  /** Saved state JSON to start from instead of stateFile (e.g. read from a database on hosts with ephemeral disks). */
  initialState?: string;
  /** Called with the state JSON on every save, so it can be persisted somewhere durable. Must not throw. */
  onSave?: (stateJson: string) => void;
}

export interface Notice { key: string; level: 'info' | 'warning' | 'danger'; title: string; message: string }

/** Same keys as the full SDKs' state JSON; times are unix seconds. */
export type LicenseStateJSON = Pick<LicenseState, 'locked' | 'status' | 'lockCode' | 'lockTitle' | 'lockMessage' |
  'periodEnd' | 'leaseExpiresAt' | 'lastHeartbeatAt' | 'lastError' | 'notices'>;

/** Result of a license check: locked (show a lock screen) or usable with zero or more notices. */
export class LicenseState {
  locked = false;
  status: string | null = null;
  lockCode: string | null = null;
  lockTitle: string | null = null;
  lockMessage: string | null = null;
  periodEnd: number | null = null;
  leaseExpiresAt: number | null = null;
  lastHeartbeatAt: number | null = null;
  lastError: string | null = null;
  notices: Notice[] = [];
  features: string[] = []; // from the token's `features` claim (not part of toJSON)

  constructor(init: Partial<LicenseState>) { Object.assign(this, init); }

  /** 402 for commercial / lease expiry, 403 otherwise (only meaningful when locked). */
  httpStatus(): number {
    return ['EXPIRED', 'LEASE_EXPIRED', 'NO_LEASE'].includes(this.lockCode as string) ? 402 : 403;
  }

  hasFeature(name: string): boolean { return this.features.includes(name); }

  toJSON(): LicenseStateJSON {
    const { locked, status, lockCode, lockTitle, lockMessage, periodEnd, leaseExpiresAt, lastHeartbeatAt, lastError } = this;
    const notices = this.notices.map(({ key, level, title, message }) => ({ key, level, title, message }));
    return { locked, status, lockCode, lockTitle, lockMessage, periodEnd, leaseExpiresAt, lastHeartbeatAt, lastError, notices };
  }
}

interface Jws { header: any; payload: any; input: string; sig: Buffer }

function decode(token: unknown): Jws | null {
  const parts = typeof token === 'string' ? token.trim().split('.') : [];
  if (parts.length !== 3) return null;
  try {
    const json = (s: string) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));
    const [header, payload] = [json(parts[0]), json(parts[1])];
    if (!header || !payload || typeof payload !== 'object') return null;
    return { header, payload, input: `${parts[0]}.${parts[1]}`, sig: Buffer.from(parts[2], 'base64url') };
  } catch { return null; }
}

function verify(j: Jws, pem: string | undefined): boolean {
  if (!pem || j.header.alg !== 'EdDSA') return false;
  try { return crypto.verify(null, Buffer.from(j.input, 'ascii'), pem, j.sig); } catch { return false; }
}

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const isNegative = (p: any) => !!p && !!p.reason && NEGATIVE.includes(p.status);
const unwrap = (b: any) => (b && b.success && b.data && typeof b.data === 'object' ? b.data : b);
const nowSec = () => Math.floor(Date.now() / 1000);

function errorText(b: any, status: number): string {
  let m = b?.error?.message ?? b?.message;
  if (Array.isArray(m)) m = m.join(', ');
  return m ? String(m) : `HTTP ${status}`;
}

export class ULPClient {
  /** Pinned keys; each is bound to the first kid it verifies (persisted as anchorKids). */
  private readonly pinned: Array<{ pem: string; fp: string; kid?: string }>;
  private bindingsChanged = false;
  private readonly file: string;
  private readonly intervalMs: number;
  /** kid -> PEM of every key endorsed through the chain (revoked ones only vouch for known endorsements). */
  private readonly chainKeys = new Map<string, string>();
  private revoked = new Set<string>();
  private endorsements: string[] = [];
  private deploymentId?: string;
  private deploymentSecret?: string;
  private token?: string;
  private claims?: any; // payload of `token`
  private highWater = 0; // largest `now` seen (clock rollback guard)
  private savedHighWater = 0;
  private lastAttemptAt = 0;
  private lastHeartbeatAt: number | null = null;
  private lastError: string | null = null;
  private timer?: NodeJS.Timeout;

  constructor(private readonly config: ULPClientConfig) {
    const pems = (config.trustedPublicKeyPem || '').match(/-----BEGIN PUBLIC KEY-----[\s\S]+?-----END PUBLIC KEY-----/g) || [];
    this.pinned = pems.map((pem) => ({ pem: pem.trim(), fp: sha256(pem.trim()) }));
    if (!this.pinned.length) throw new Error('[ULP] trustedPublicKeyPem is required (Ed25519 SPKI PEM)');
    this.file = config.stateFile || path.join(process.cwd(), '.ulp', 'lite-state.json');
    this.intervalMs = config.heartbeatIntervalMs || 6 * 3600 * 1000;
    this.load();
  }

  machineFingerprint(): string {
    const v = typeof this.config.machineFingerprint === 'function' ? this.config.machineFingerprint() : this.config.machineFingerprint;
    return !v ? sha256(os.hostname()) : /^[0-9a-f]{64}$/.test(v) ? v : sha256(v);
  }

  isActivated(): boolean { return !!this.deploymentId; }

  /** True if activated already / now; false without a token. Activation errors propagate. */
  async ensureActivated(token?: string, nodeName?: string): Promise<boolean> {
    if (this.isActivated()) return true;
    if (!(token || '').trim()) return false;
    const { res, data } = await this.post('activate', JSON.stringify({
      licenseKey: this.config.licenseKey,
      oneTimeActivationToken: (token as string).trim(),
      machineIdHash: this.machineFingerprint(),
      clientMetadata: { nodeName: nodeName || os.hostname(), runtime: 'node lite' },
    }));
    if (!res.ok) throw new Error(`[ULP] Activation failed: ${errorText(data, res.status)}`);
    if (typeof data?.deploymentId !== 'string' || typeof data.deploymentSecret !== 'string') {
      throw new Error('[ULP] Activation response has no deployment credentials');
    }
    this.ingest(data.keyChain, false);
    if (!this.accept(data.initialSignedLease, data.deploymentId, false)) {
      throw new Error('[ULP] Activation lease failed signature verification');
    }
    [this.deploymentId, this.deploymentSecret] = [data.deploymentId, data.deploymentSecret];
    this.lastHeartbeatAt = this.lastAttemptAt = nowSec();
    this.lastError = null; this.save();
    return true;
  }

  startHeartbeat(): void {
    this.stopHeartbeat();
    this.timer = setInterval(() => void this.sendHeartbeat().catch(() => undefined), this.intervalMs);
    this.timer.unref?.();
  }

  stopHeartbeat(): void { clearInterval(this.timer); this.timer = undefined; }

  async sendHeartbeat(): Promise<boolean> {
    const timestamp = String((this.lastAttemptAt = nowSec()));
    if (!this.deploymentId || !this.deploymentSecret) return this.fail('Not activated: run activation first');
    const body = JSON.stringify({ machineFingerprint: this.machineFingerprint() });
    const nonce = crypto.randomBytes(16).toString('hex');
    const signature = crypto.createHmac('sha256', this.deploymentSecret)
      .update(`${this.deploymentId}\n${timestamp}\n${nonce}\n${body}`).digest('hex');
    let reply: { res: Response; data: any };
    try {
      reply = await this.post('validate', body, {
        'X-ULP-Deployment-Id': this.deploymentId,
        'X-ULP-Timestamp': timestamp,
        'X-ULP-Nonce': nonce,
        'X-ULP-Signature': signature,
        'X-ULP-Auth-Method': 'HMAC_SECRET',
      });
    } catch (err: any) {
      return this.fail(`Licensing server unreachable: ${err?.cause?.message || err?.message || err}`);
    }
    const { res, data } = reply;
    if (res.status !== 200) return this.fail(`Heartbeat refused: ${errorText(data, res.status)}`);
    this.ingest(data?.keyChain, false);
    if (!this.accept(data?.signedToken, this.deploymentId, true)) {
      return this.fail('Heartbeat response failed verification (signature, binding or freshness)');
    }
    this.lastHeartbeatAt = nowSec();
    this.lastError = null; this.save();
    return true;
  }

  /** Heartbeats first when forced or due (errors land in lastError), then evaluates. Never throws. */
  async state(force = false): Promise<LicenseState> {
    const due = force || nowSec() - this.lastAttemptAt >= Math.max(30, Math.floor(this.intervalMs / 1000));
    if (due && this.isActivated()) {
      try { await this.sendHeartbeat(); } catch (err: any) { this.fail(`Heartbeat failed: ${err?.message || err}`); }
    }
    return this.verifyLocal();
  }

  /** State from the cached token only: no network, never throws. */
  verifyLocal(): LicenseState {
    const base = { lastHeartbeatAt: this.lastHeartbeatAt, lastError: this.lastError };
    try {
      return this.evaluate(nowSec(), base);
    } catch (err: any) {
      return lock('NO_LEASE', 'License not active', `This installation has no valid license. ${err?.message || err}`, base);
    }
  }

  private evaluate(now: number, base: Partial<LicenseState>): LicenseState {
    const c = this.claims;
    if (!this.token || !c) {
      const why = this.lastError ?? 'Activate it with your license key.';
      return lock('NO_LEASE', 'License not active', `This installation has no valid license. ${why}`, base);
    }
    const us = c.ulp_state && typeof c.ulp_state === 'object' ? c.ulp_state : null;
    const pe = us?.periodEnd ?? c.period_end;
    Object.assign(base, {
      status: String(c.status),
      leaseExpiresAt: Math.trunc(Number(c.lease_exp) || 0),
      periodEnd: pe === undefined || pe === null ? null : Math.trunc(Number(pe) || 0),
      features: Array.isArray(c.features) ? c.features.map(String) : [],
    });
    if (now < Math.max(this.highWater, c.iat) - SKEW) {
      const msg = 'The system clock is behind the last verified license time. Correct the date and time to continue.';
      return lock('CLOCK_TAMPER', 'System clock problem', msg, { ...base, status: 'CLOCK_TAMPER' });
    }
    if (now > this.highWater) {
      this.highWater = now; // persisted at most once a minute
      if (now - this.savedHighWater >= 60) this.save();
    }
    if (isNegative(c)) {
      if (!us) return lock(c.status, 'License not active', `License status: ${c.status}.`, base);
      return lock(String(us.lockCode ?? c.status), us.lockTitle ?? null, us.lockMessage ?? null, { ...base, status: us.status ?? c.status });
    }
    if (now > Number(c.lease_exp)) {
      const msg = 'The licensing server could not be reached for 72 hours. Restore the connection to continue.';
      return lock('LEASE_EXPIRED', 'License check overdue', msg, base);
    }
    const notices: Notice[] = (Array.isArray(us?.notices) ? us.notices : []).map((n: any) => ({
      key: String(n.key), level: n.level, title: String(n.title), message: String(n.message),
    }));
    return new LicenseState({ ...base, status: String(us?.status ?? c.status), notices });
  }

  /** Verifies a lease or signed negative decision and makes it current (protocol §3). */
  private accept(token: unknown, deploymentId: string | undefined, fresh: boolean, onLoad = false): boolean {
    // A rejected token must not bind a pinned key to its kid: undo any binding made while verifying.
    const anchors = this.pinned.map((a) => a.kid);
    const ok = this.acceptChecked(token, deploymentId, fresh, onLoad);
    if (!ok) this.pinned.forEach((a, i) => { a.kid = anchors[i]; });
    return ok;
  }

  private acceptChecked(token: unknown, deploymentId: string | undefined, fresh: boolean, onLoad: boolean): boolean {
    const j = decode(token);
    if (!j || typeof j.header.kid !== 'string' || !this.verifyWith(j, this.tokenKeys(j.header.kid), j.header.kid)) return false;
    const p = j.payload;
    const now = nowSec();
    const aud = Array.isArray(p.aud) ? p.aud : [p.aud];
    if (p.iss !== ISSUER || !aud.includes(this.config.productCode) || p.vendor_id !== this.config.vendorId) return false;
    if (!deploymentId || p.deployment_id !== deploymentId || typeof p.iat !== 'number' || p.iat > now + SKEW) return false;
    const negative = isNegative(p);
    if (fresh && this.claims) {
      // Older than what we hold is a replay; on a tie a negative decision wins.
      const held = Number(this.claims.iat) || 0;
      if (p.iat < held || (p.iat === held && isNegative(this.claims) && !negative)) return false;
    }
    if (!negative && !onLoad && !(Number(p.lease_exp) > now)) return false;
    this.token = token as string; this.claims = p;
    if (!negative && Array.isArray(p.revoked_kids)) {
      for (const kid of p.revoked_kids) if (typeof kid === 'string') this.revoked.add(kid);
    }
    return true;
  }

  /** Keys allowed to sign a token naming `kid`: its learned key, then pinned keys bound to it (or unbound). */
  private tokenKeys(kid: string): Array<string | undefined> {
    if (this.revoked.has(kid)) return [];
    return [this.chainKeys.get(kid), ...this.pinned.filter((a) => !a.kid || a.kid === kid).map((a) => a.pem)];
  }

  /** Verifies with any of `keys`; an unbound pinned key that verifies gets bound to `kid`. */
  private verifyWith(j: Jws, keys: Array<string | undefined>, kid: string): boolean {
    const pem = keys.find((k) => verify(j, k));
    const anchor = pem && this.pinned.find((a) => a.pem === pem && !a.kid);
    if (anchor) [anchor.kid, this.bindingsChanged] = [kid, true];
    return !!pem;
  }

  /**
   * Learns keys from endorsements signed by an already trusted key, in order. A revoked
   * key is never newly trusted, but endorsements accepted before its revocation stay
   * valid, so the key it endorsed survives restarts.
   */
  private ingest(chain: unknown, fromDisk: boolean): void {
    if (!Array.isArray(chain)) return;
    for (const t of chain.slice(-16)) {
      const j = decode(t);
      const p = j?.payload;
      if (!j || j.header.typ !== 'ulp-key-endorsement+jwt' || p.typ !== 'ULP_KEY_ENDORSEMENT' || p.iss !== ISSUER) continue;
      if (p.vendor_id !== this.config.vendorId || typeof p.kid !== 'string') continue;
      if (typeof p.public_key_pem !== 'string' || !p.public_key_pem.includes('BEGIN PUBLIC KEY')) continue;
      const known = fromDisk || this.endorsements.includes(t);
      if (this.revoked.has(p.kid) && !known) continue;
      const signer = String(j.header.kid);
      const bound = this.pinned.filter((a) => a.kid === signer).map((a) => a.pem);
      const keys = !this.revoked.has(signer) ? this.tokenKeys(signer) : known ? [this.chainKeys.get(signer), ...bound] : [];
      if (!this.verifyWith(j, keys, signer)) continue;
      this.chainKeys.set(p.kid, p.public_key_pem.trim());
      if (!this.endorsements.includes(t)) this.endorsements.push(t);
    }
  }

  private load(): void {
    let d: any;
    try { d = JSON.parse(this.config.initialState ?? fs.readFileSync(this.file, 'utf8')); } catch { return; } // missing or corrupt: start empty
    if (!d || typeof d !== 'object') return;
    const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
    this.deploymentId = str(d.deploymentId);
    this.deploymentSecret = str(d.deploymentSecret);
    this.revoked = new Set(Array.isArray(d.revokedKids) ? d.revokedKids : []);
    this.highWater = this.savedHighWater = Number(d.highWater) || 0;
    this.lastAttemptAt = Number(d.lastAttemptAt) || 0;
    this.lastHeartbeatAt = Number(d.lastHeartbeatAt) || null;
    this.lastError = str(d.lastError) ?? null;
    for (const a of this.pinned) if (typeof d.anchorKids?.[a.fp] === 'string') a.kid = d.anchorKids[a.fp];
    // Endorsements and the token are re-verified from the pinned keys; tampered ones are dropped.
    this.ingest(d.endorsements, true);
    this.accept(d.token, this.deploymentId, false, true);
    if (this.bindingsChanged) this.save();
  }

  private save(): void {
    const { deploymentId, deploymentSecret, token, endorsements, highWater, lastAttemptAt, lastHeartbeatAt, lastError } = this;
    const anchorKids = Object.fromEntries(this.pinned.filter((a) => a.kid).map((a) => [a.fp, a.kid]));
    const data = { version: 1, deploymentId, deploymentSecret, token, endorsements, revokedKids: [...this.revoked], anchorKids,
      highWater, lastAttemptAt, lastHeartbeatAt, lastError };
    if (this.config.onSave) {
      try { this.config.onSave(JSON.stringify(data)); } catch (err: any) { console.warn(`[ULP] onSave failed: ${err?.message || err}`); }
      [this.savedHighWater, this.bindingsChanged] = [highWater, false];
    }
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
      fs.renameSync(tmp, this.file); // atomic replace
      [this.savedHighWater, this.bindingsChanged] = [highWater, false];
    } catch (err: any) {
      console.warn(`[ULP] Could not write ${this.file}: ${err?.message || err}`);
    }
  }

  private fail(message: string): false { this.lastError = message; this.save(); return false; }

  private async post(route: string, body: string, headers: Record<string, string> = {}) {
    const res = await fetch(`${this.config.endpoint.replace(/\/+$/, '')}/api/v1/licenses/${route}`, {
      method: 'POST', body, signal: AbortSignal.timeout(10_000), headers: { 'Content-Type': 'application/json', ...headers },
    });
    return { res, data: unwrap(await res.json().catch(() => ({}))) };
  }
}

function lock(code: string, title: string | null, message: string | null, base: Partial<LicenseState>): LicenseState {
  return new LicenseState({ status: code, ...base, locked: true, lockCode: code, lockTitle: title, lockMessage: message, notices: [] });
}
