import { SecretBox } from "@petri/deployment-core";

/** The tests' key: 32 bytes of 7, as in the API's tests. */
export const testSecrets = new SecretBox([Buffer.alloc(32, 7)]);
