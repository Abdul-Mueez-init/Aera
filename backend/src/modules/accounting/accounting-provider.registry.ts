import type {
  AccountingConnection,
  AccountingProvider,
} from "../../generated/prisma/index.js";
import type { AccountingProviderClient } from "./accounting-provider.port.js";
import { AccountingProviderNotRegisteredError } from "./accounting-sync.errors.js";

/**
 * Builds a client for one connection. It receives the full connection row
 * (including the ENCRYPTED token columns) so the real adapters in 1.10/1.11
 * can decrypt with `common/crypto/token-cipher.ts` and refresh as needed. The
 * engine never reads, logs or forwards those columns itself.
 */
export type AccountingProviderClientFactory = (
  connection: AccountingConnection,
) => AccountingProviderClient | Promise<AccountingProviderClient>;

/**
 * Maps a provider enum value to the factory that supplies its client. An
 * instance (not module state) so tests and the engine can use isolated
 * registries; production wiring registers into `accountingProviderRegistry`.
 */
export class AccountingProviderRegistry {
  private readonly factories = new Map<
    AccountingProvider,
    AccountingProviderClientFactory
  >();

  /** Registering a provider twice is a wiring bug, so it throws instead of replacing. */
  register(
    provider: AccountingProvider,
    factory: AccountingProviderClientFactory,
  ): void {
    if (this.factories.has(provider)) {
      throw new Error(
        `An accounting provider client is already registered for ${provider}`,
      );
    }
    this.factories.set(provider, factory);
  }

  async resolve(
    connection: AccountingConnection,
  ): Promise<AccountingProviderClient> {
    const factory = this.factories.get(connection.provider);
    if (!factory) {
      throw new AccountingProviderNotRegisteredError(connection.provider);
    }
    return factory(connection);
  }
}

/** Process-wide registry. Empty until 1.10/1.11 register their adapters. */
export const accountingProviderRegistry = new AccountingProviderRegistry();
