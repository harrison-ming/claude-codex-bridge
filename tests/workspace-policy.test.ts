import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import test from "node:test";

import {
  WorkspacePolicy,
  WorkspacePolicyError,
} from "../src/workspace-policy.js";

async function fixture(t: test.TestContext): Promise<{
  base: string;
  allowed: string;
  child: string;
  outside: string;
}> {
  const base = await mkdtemp(join(tmpdir(), "codex-bridge-policy-"));
  t.after(async () => {
    await rm(base, { recursive: true, force: true });
  });
  const allowed = join(base, "allowed");
  const child = join(allowed, "project");
  const outside = join(base, "outside");
  await mkdir(child, { recursive: true });
  await mkdir(outside);
  return { base, allowed, child, outside };
}

test("allows an allowlisted root and its canonical child", async (t) => {
  const { allowed, child } = await fixture(t);
  const policy = await WorkspacePolicy.create([allowed]);

  assert.equal(await policy.resolveAllowed(allowed), await realpath(allowed));
  assert.equal(await policy.resolveAllowed(child), await realpath(child));
  assert.ok(policy.roots.every(isAbsolute));
});

test("rejects a relative cwd even when it resolves inside an allowed root", async (t) => {
  const { allowed, child } = await fixture(t);
  const policy = await WorkspacePolicy.create([allowed]);
  const relativeChild = relative(process.cwd(), child);
  assert.equal(isAbsolute(relativeChild), false);

  await assert.rejects(
    policy.resolveAllowed(relativeChild),
    (error: unknown) =>
      error instanceof WorkspacePolicyError &&
      error.code === "WORKSPACE_NOT_ALLOWED",
  );
});

test("rejects a same-prefix sibling directory", async (t) => {
  const { base, allowed } = await fixture(t);
  const sibling = join(base, "allowed-other");
  await mkdir(sibling);
  const policy = await WorkspacePolicy.create([allowed]);

  await assert.rejects(
    policy.resolveAllowed(sibling),
    WorkspacePolicyError,
  );
});

test("rejects a symlink inside an allowed root when its target escapes", async (t) => {
  const { allowed, outside } = await fixture(t);
  const escapeLink = join(allowed, "escape");
  await symlink(outside, escapeLink);
  const policy = await WorkspacePolicy.create([allowed]);

  await assert.rejects(
    policy.resolveAllowed(escapeLink),
    WorkspacePolicyError,
  );
});

test("rejects files and paths that do not exist", async (t) => {
  const { allowed } = await fixture(t);
  const file = join(allowed, "file.txt");
  await writeFile(file, "not a workspace");
  const policy = await WorkspacePolicy.create([allowed]);

  await assert.rejects(policy.resolveAllowed(file), WorkspacePolicyError);
  await assert.rejects(
    policy.resolveAllowed(join(allowed, "missing")),
    WorkspacePolicyError,
  );
});

test("sibling names starting with two dots stay inside the root", async (t) => {
  const { allowed } = await fixture(t);
  const dotted = join(allowed, "..cache");
  await mkdir(dotted);
  const policy = await WorkspacePolicy.create([allowed]);
  assert.equal(await policy.resolveAllowed(dotted), await realpath(dotted));
  assert.equal(policy.contains(join(await realpath(allowed), "..", "elsewhere")), false);
});
