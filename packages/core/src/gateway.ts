import type { ProviderAdapter } from '@fluxgate/protocol';
import { Db } from './db.js';
import { Stores } from './stores.js';
import { AuthService } from './auth.js';
import { RunEventBus } from './eventBus.js';
import { ApprovalManager } from './approvals.js';
import { ToolPipeline, ToolRegistry } from './toolPipeline.js';
import { RunEngine, type EngineConfig } from './runEngine.js';
import { TokenSigner } from './crypto.js';

export interface GatewayOptions {
  dbPath: string; // ':memory:' for tests
  env: 'dev' | 'test' | 'prod';
  adapters: ProviderAdapter[];
  maxGlobalConcurrent?: number;
  queueLimit?: number;
  availabilityTtlMs?: number;
  log?: (level: string, msg: string, fields?: Record<string, unknown>) => void;
}

/**
 * Composition root. Owns the database and wires stores, auth, event bus,
 * approvals, tool pipeline and the run engine. Transports (HTTP/WS/relay)
 * and UI live in @fluxgate/server and only talk to this object — the core
 * has no knowledge of localhost vs relay vs hosted deployment (spec 二).
 */
export class Gateway {
  readonly db: Db;
  readonly stores: Stores;
  readonly auth: AuthService;
  readonly bus: RunEventBus;
  readonly approvals: ApprovalManager;
  readonly registry: ToolRegistry;
  readonly pipeline: ToolPipeline;
  readonly engine: RunEngine;
  readonly adapters: Map<string, ProviderAdapter>;
  readonly env: 'dev' | 'test' | 'prod';

  constructor(opts: GatewayOptions) {
    this.env = opts.env;
    this.db = new Db(opts.dbPath);
    this.stores = new Stores(this.db);

    let hmacKey = this.stores.settings.get<string>('auth.hmacKey');
    if (!hmacKey) {
      hmacKey = TokenSigner.generateKey();
      this.stores.settings.set('auth.hmacKey', hmacKey);
    }
    const signer = new TokenSigner(hmacKey);

    this.auth = new AuthService(this.stores, signer, opts.env);
    this.bus = new RunEventBus(this.stores);
    this.approvals = new ApprovalManager(this.stores, this.bus);
    this.registry = new ToolRegistry();
    this.pipeline = new ToolPipeline(this.stores, this.bus, this.approvals, this.registry);
    this.adapters = new Map(opts.adapters.map((a) => [a.info.providerId, a]));

    const engineConfig: EngineConfig = {
      env: opts.env,
      maxGlobalConcurrent: opts.maxGlobalConcurrent ?? 4,
      queueLimit: opts.queueLimit ?? 32,
      availabilityTtlMs: opts.availabilityTtlMs ?? 60_000
    };
    this.engine = new RunEngine(
      this.stores,
      this.bus,
      this.approvals,
      this.pipeline,
      this.registry,
      this.auth,
      this.adapters,
      engineConfig,
      opts.log
    );

    const recovered = this.engine.recoverInterrupted();
    if (recovered > 0) opts.log?.('warn', `marked ${recovered} interrupted run(s) as failed after restart`);
  }

  /** Provider + profile status board for the admin UI. */
  async providerStatus(force = false) {
    const profiles = this.stores.profiles.list();
    const result = [];
    for (const profile of profiles) {
      const adapter = this.adapters.get(profile.providerId);
      result.push({
        profile,
        provider: adapter?.info ?? null,
        capabilities: adapter ? adapter.capabilities(profile) : null,
        availability: adapter
          ? await this.engine.checkAvailability(profile, force)
          : { available: false, enabled: false, detail: 'adapter missing', checkedAt: new Date().toISOString() }
      });
    }
    return result;
  }

  close(): void {
    this.db.close();
  }
}
