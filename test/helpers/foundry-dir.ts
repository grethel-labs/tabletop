import { resolve } from "node:path";

export const FAKE_FOUNDRY = resolve(import.meta.dirname, "../fixtures/fake-foundry");

// The Foundry install tests run against: $TABLETOP_TEST_FOUNDRY (the real one) if set, else the fake.
export function foundryDir(): string {
  return process.env.TABLETOP_TEST_FOUNDRY || FAKE_FOUNDRY;
}

export function usingFake(): boolean {
  return foundryDir() === FAKE_FOUNDRY;
}
