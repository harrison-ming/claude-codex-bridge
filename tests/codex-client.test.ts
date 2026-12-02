import assert from "node:assert/strict";
import test from "node:test";

import { buildLocalLoginEnvironment } from "../src/codex-client.js";

test("the Codex child inherits local-login context but no API credential variables", () => {
  const accessedKeys: string[] = [];
  const environment = new Proxy(
    {
      PATH: "/usr/bin:/bin",
      CODEX_HOME: "/tmp/example-codex-home",
      OPENAI_API_KEY: "must-never-be-read",
      OPENAI_BASE_URL: "https://example.invalid",
      OPENAI_ORGANIZATION: "org-secret",
      OPENAI_ORG_ID: "org-secret",
      OPENAI_PROJECT_ID: "project-secret",
      CODEX_API_KEY: "must-never-be-read",
    },
    {
      get(target, property, receiver) {
        if (typeof property === "string") {
          accessedKeys.push(property);
        }
        return Reflect.get(target, property, receiver);
      },
    },
  );

  const child = buildLocalLoginEnvironment(environment);

  assert.deepEqual(child, {
    PATH: "/usr/bin:/bin",
    CODEX_HOME: "/tmp/example-codex-home",
  });
  for (const blockedKey of [
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "OPENAI_ORGANIZATION",
    "OPENAI_ORG_ID",
    "OPENAI_PROJECT_ID",
    "CODEX_API_KEY",
  ]) {
    assert.equal(
      accessedKeys.includes(blockedKey),
      false,
      `${blockedKey} must be filtered by name before its value is read`,
    );
  }
});
