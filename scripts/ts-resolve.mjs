/**
 * Node ESM loader hook: resolve `./foo.js` specifiers to `./foo.ts` files.
 * Used by `pnpm e2e` so the CLI can run directly from TypeScript sources
 * without a build step. Registered via `--import` + `module.register`.
 */
export async function resolve(specifier, context, next) {
  if (specifier.endsWith(".js")) {
    try {
      return await next(specifier.slice(0, -3) + ".ts", context);
    } catch {
      // fall through to normal resolution
    }
  }
  return next(specifier, context);
}
