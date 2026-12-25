// The sources use .js specifiers; these Node fixtures run without Pi's loader or Vitest.
export function resolveTypeScriptImports(specifier, context, next) {
  if (!specifier.startsWith(".") || !context.parentURL?.endsWith(".ts")) return next(specifier, context);
  return next(specifier.replace(/\.js$/, ".ts"), context);
}
