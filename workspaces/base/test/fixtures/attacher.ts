// A stand-in for another package: its folder is registered as a package in the tests.

/** Attaches a setup from this package's own code. */
export function attachHere(setup: { attach(): unknown }): unknown {
  return setup.attach();
}

/** Runs `create` from this package's own code. */
export function createHere<T>(create: () => T): T {
  return create();
}
