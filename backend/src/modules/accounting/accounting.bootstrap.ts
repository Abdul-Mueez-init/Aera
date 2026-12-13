/**
 * Task 1.10c — production wiring of accounting providers.
 *
 * This is the ONLY place that knows both sides: the engine's process-wide
 * registry (what `runAccountingSync` resolves clients from) and the concrete
 * provider adapters. The engine stays provider-agnostic and the adapters stay
 * engine-agnostic.
 *
 * Called once from server.ts, deliberately NOT from buildApp(): tests build
 * the app many times and register their own fake providers, and
 * `AccountingProviderRegistry.register` throws on a duplicate (a wiring bug
 * must be loud). Registering here needs no configuration — the QBO client reads
 * its QBO_* settings lazily, so a server without them still boots and a sync
 * attempt simply fails with a recorded, readable error.
 *
 * Xero joins here in 1.11 with one more line.
 */
import {
  accountingProviderRegistry,
  type AccountingProviderRegistry,
} from "./accounting-provider.registry.js";
import { registerQboProvider } from "./qbo.client.js";

export function registerAccountingProviders(
  registry: AccountingProviderRegistry = accountingProviderRegistry,
): void {
  registerQboProvider(registry);
}
