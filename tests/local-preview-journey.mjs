// Run only in a fresh checkout: never reuse or erase a user's local preview.
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const directory = path.join(root, ".local-preview");
const base = "http://127.0.0.1:5173";
const execute = promisify(execFile);
let child,
  state,
  created = false;
let step = "fresh-checkout guard";
const request = (route, options = {}) =>
  fetch(`${base}${route}`, {
    ...options,
    signal: globalThis.AbortSignal.timeout(5000),
  });
const post = (route, body, headers = {}) =>
  request(route, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
async function start() {
  child = spawn(process.execPath, ["scripts/local-preview.mjs"], {
    cwd: root,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.resume();
  child.stderr.resume();
  child.on("error", () => {});
  for (let i = 0; i < 200; i++) {
    if (child.exitCode !== null || child.signalCode !== null)
      throw new Error("Preview launcher exited before readiness");
    try {
      if ((await request("/login")).status === 200) return;
    } catch {}
    await delay(200);
  }
  throw new Error("Local preview readiness timed out");
}
async function stop() {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  const timeout = setTimeout(() => child.kill("SIGKILL"), 15000);
  try {
    const [code] = await exited;
    assert.equal(code, 0, "Preview must stop gracefully");
  } finally {
    clearTimeout(timeout);
  }
}
async function login(account) {
  const response = await post("/v1/auth/sign-in", {
    email: account.email,
    password: account.password,
  });
  assert.equal(response.status, 200);
  return {
    cookie: response.headers.get("set-cookie").split(";")[0],
    "x-csrf-token": (await response.json()).csrfToken,
  };
}
try {
  // An existing folder may contain the user's only encryption key. Do not touch it.
  await assert.rejects(
    fs.stat(directory),
    (error) => error.code === "ENOENT",
    "Use a fresh checkout; existing preview data must be preserved",
  );
  created = true;
  step = "startup";
  await start();
  state = JSON.parse(
    await fs.readFile(path.join(directory, "state.json"), "utf8"),
  );
  assert.equal(state.accounts.length, 3);
  step = "registration and secret-file denial";
  for (const route of [
    "/.local-preview/state.json",
    "/.local-preview/TEST-ACCOUNTS.txt",
    "/.local-preview/postgres.env",
    `/@fs/${directory}/state.json`,
  ])
    assert.equal((await request(route)).status, 403);
  assert.equal((await post("/v1/auth/register", {})).status, 503);
  const patient = await login(state.accounts.find((a) => a.role === "patient"));
  const survivor = await login(
    state.accounts.find((a) => a.role === "survivor"),
  );
  const other = await login(state.accounts.find((a) => a.role === "caregiver"));
  const s = await (await request("/v1/auth/me", { headers: survivor })).json();
  step = "publish, request and accept";
  assert.equal(
    (
      await post(
        "/v1/peers/card",
        {
          alias: "Synthetic local survivor",
          introduction: "",
          availability: "",
          published: true,
          consent: true,
          version: "synthetic-discovery-v1",
        },
        survivor,
      )
    ).status,
    200,
  );
  const requested = await post(
    "/v1/peers/requests",
    {
      survivorId: s.user.id,
      alias: "Synthetic local patient",
      consent: true,
      version: "synthetic-match-request-v1",
    },
    patient,
  );
  assert.equal(requested.status, 200);
  const { id } = await requested.json();
  assert.equal(
    (
      await post(
        "/v1/peers/respond",
        { requestId: id, action: "accepted" },
        survivor,
      )
    ).status,
    200,
  );
  const route = `/v1/peer-messages/${id}`;
  step = "two-way persisted messages and isolation";
  for (const [headers, body] of [
    [patient, "Synthetic local first message"],
    [survivor, "Synthetic local reply"],
  ])
    assert.equal(
      (await post(route, { body, clientId: randomUUID() }, headers)).status,
      200,
    );
  const before = await (await request(route, { headers: patient })).json();
  assert.equal(before.messages.length, 2);
  assert.equal((await request(route, { headers: other })).status, 404);
  assert.equal(
    (
      await post(
        route,
        { body: "Synthetic missing CSRF", clientId: randomUUID() },
        { cookie: patient.cookie },
      )
    ).status,
    403,
  );
  step = "shutdown and restart";
  await stop();
  await assert.rejects(
    fs.stat(path.join(directory, "running.lock")),
    (error) => error.code === "ENOENT",
  );
  const stopped = await execute("docker", [
    "inspect",
    "--format",
    "{{.State.Running}}",
    state.container,
  ]);
  assert.equal(stopped.stdout.trim(), "false");
  await start();
  const afterState = JSON.parse(
    await fs.readFile(path.join(directory, "state.json"), "utf8"),
  );
  assert.equal(afterState.key, state.key);
  assert.equal(afterState.container, state.container);
  const after = await request(route, { headers: patient });
  assert.equal(after.status, 200);
  assert.deepEqual((await after.json()).messages, before.messages);
  console.log(
    "Local preview PASS: fresh startup, three synthetic accounts, registration/secret denial, connection acceptance, two-way history, CSRF/isolation, graceful shutdown and restart persistence",
  );
} catch (error) {
  console.error(
    `Local preview FAIL at ${step} (${error.name}); private credentials and message data withheld`,
  );
  process.exitCode = 1;
} finally {
  try {
    await stop();
    if (created) {
      if (!state) {
        try {
          state = JSON.parse(
            await fs.readFile(path.join(directory, "state.json"), "utf8"),
          );
        } catch {}
      }
      if (
        state &&
        /^mona-local-[a-f0-9]{12}$/.test(state.container) &&
        state.volume === `${state.container}-data`
      ) {
        const label = await execute("docker", [
          "inspect",
          "--format",
          '{{index .Config.Labels "com.monas-heart.synthetic-preview"}}',
          state.container,
        ]);
        assert.equal(label.stdout.trim(), "true");
        await execute("docker", ["rm", state.container]);
        await execute("docker", ["volume", "rm", state.volume]);
      }
      await fs.rm(directory, { recursive: true, force: true });
    }
  } catch {
    console.error(
      "Preview test cleanup failed; generated local state was preserved for recovery",
    );
    process.exitCode = 1;
  }
}
