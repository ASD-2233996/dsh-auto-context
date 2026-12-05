/**
 * context-manager — Host entry shim.
 *
 * The real implementation lives in `./impl.js`. This entry is intentionally a
 * stable identity shim:
 *
 * - `name` / `inject` are declared HERE because Cordis resolves them from the
 *   module the Loader imported; the implementation then runs on the same ctx.
 * - `apply` imports the implementation with a cache-busting query, so a later
 *   fix to `impl.js` is picked up the next time this row activates (the live
 *   profile's patch watcher can re-create the row without restarting the Host
 *   process, whose ESM module cache would otherwise keep the old code).
 *
 * Keep this file free of host behaviour: the only things that must never
 * change between activations are the plugin name and the inject list.
 * @module context-manager
 */

/** Plugin (row) name — also the row id in this bundle's cordis.patch.yml. */
export const name = 'context-manager'

/**
 * Hard dependencies:
 * - tools: the `context_recall` and `knowledge_*` model tools.
 * - sessions: live Session objects (surface append + event history).
 * - tokenMeter: exact per-surface-node pricing used for the shadow-price claim.
 * - sessionProjections: contextPressure / contextBreakdown / tokenUsage host views.
 * - llm: one-shot classification calls.
 * - systemPrompt: static guidance sections injected into the model context.
 */
export const inject = ['tools', 'sessions', 'tokenMeter', 'sessionProjections', 'llm', 'systemPrompt']

/**
 * Load and activate the implementation for this activation.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host root context.
 * @param {object} [config] - Row config from cordis.patch.yml.
 * @returns {Promise<void>}
 */
export async function apply(ctx, config) {
  const href = new URL(`./impl.js?v=${Date.now()}`, import.meta.url).href
  const impl = await import(href)
  await impl.apply(ctx, config)
}
