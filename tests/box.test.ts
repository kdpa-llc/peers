/** The container box (ADR 0004, ADR 0008): isolation (#10), runtime selection, status parsing, and sign-in relay. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultRuntime, inferRuntime, parseContainerStatus, runArgs, startupAddress, type ContainerRuntime } from "../src/vault/box.ts";
import { parseLoginOutput } from "../src/vault/signin.ts";

function checkCommonIsolation(args: string[], vault: string, state: string, port: number): void {
  const volumes = args.flatMap((a, i) => (args[i - 1] === "--volume" ? [a] : []));
  assert.deepEqual(volumes, [`${vault}:/vault`, `${state}:/state`]);
  const published = args.flatMap((a, i) => (args[i - 1] === "--publish" ? [a] : []));
  assert.deepEqual(published, [`127.0.0.1:${port}:${port}`]);
  for (const forbidden of ["--privileged", "--network", "--ssh", "--virtualization", "--publish-socket"]) {
    assert.ok(!args.includes(forbidden), `must not pass ${forbidden}`);
  }
  assert.ok(!args.some((a) => a.includes("seccomp=unconfined")), "must keep default seccomp profile");
}

test("the box sees only the vault and its state, and listens on loopback only across all runtimes (#10)", () => {
  const runtimes: ContainerRuntime[] = ["apple", "podman", "docker"];
  for (const runtime of runtimes) {
    const args = runArgs({
      name: "peers-vault", image: "peers-vault:0.1.0", vault: "/home/me/Vault", state: "/home/me/state", port: 4777,
      runtime, platform: "darwin", hostUser: { uid: 501, gid: 20 },
    });
    checkCommonIsolation(args, "/home/me/Vault", "/home/me/state", 4777);
    if (runtime !== "apple") {
      const sec = args.flatMap((a, i) => (args[i - 1] === "--security-opt" ? [a] : []));
      assert.ok(sec.includes("no-new-privileges:true"), `${runtime} sets no-new-privileges`);
    }
    assert.ok(!args.includes("--user") && !args.some((a) => a.startsWith("--userns=")), `${runtime} on darwin omits Linux UID mapping`);
  }

  const withOrigin = runArgs({ name: "n", image: "i", vault: "/v", state: "/s", port: 5000, origin: "https://mac.ts.net", scripted: true });
  assert.deepEqual(withOrigin.slice(-7), ["--host", "0.0.0.0", "--port", "5000", "--origin", "https://mac.ts.net", "--scripted"]);
  assert.ok(withOrigin.includes("127.0.0.1:5000:5000"), "same port inside and out: the server checks the Host port");
});

test("runArgs publishes the T3 port on loopback only when --t3-port is set, and leaves defaults untouched without it (#10)", () => {
  const without = runArgs({
    name: "peers-vault", image: "peers-vault:0.1.0", vault: "/v", state: "/s", port: 4777,
    origin: "https://mac.ts.net", runtime: "apple", platform: "darwin",
  });
  checkCommonIsolation(without, "/v", "/s", 4777);
  assert.ok(!without.includes("--t3-port") && !without.includes("--t3-origin"), "no T3 flags without opt-in");

  const withT3 = runArgs({
    name: "peers-vault", image: "peers-vault:0.1.0", vault: "/v", state: "/s", port: 4777,
    origin: "https://mac.ts.net", t3Port: 4778, t3Origin: "https://mac.ts.net:8443",
    runtime: "apple", platform: "darwin",
  });
  const volumes = withT3.flatMap((a, i) => (withT3[i - 1] === "--volume" ? [a] : []));
  assert.deepEqual(volumes, ["/v:/vault", "/s:/state"]);
  const published = withT3.flatMap((a, i) => (withT3[i - 1] === "--publish" ? [a] : []));
  assert.deepEqual(published, ["127.0.0.1:4777:4777", "127.0.0.1:4778:4778"]);
  assert.deepEqual(withT3.slice(-10), [
    "--host", "0.0.0.0", "--port", "4777",
    "--origin", "https://mac.ts.net",
    "--t3-port", "4778",
    "--t3-origin", "https://mac.ts.net:8443",
  ]);
  for (const forbidden of ["--privileged", "--network", "--ssh", "--virtualization", "--publish-socket"]) {
    assert.ok(!withT3.includes(forbidden), `must not pass ${forbidden}`);
  }

  const portOnly = runArgs({
    name: "peers-vault", image: "peers-vault:0.1.0", vault: "/v", state: "/s", port: 4777,
    t3Port: 4778, runtime: "apple", platform: "darwin",
  });
  const publishedOnly = portOnly.flatMap((a, i) => (portOnly[i - 1] === "--publish" ? [a] : []));
  assert.deepEqual(publishedOnly, ["127.0.0.1:4777:4777", "127.0.0.1:4778:4778"]);
  assert.ok(portOnly.includes("--t3-port") && !portOnly.includes("--t3-origin"));
});

test("Linux non-root UID mapping keeps host ownership without running as root (#10)", () => {
  const podman = runArgs({
    name: "p", image: "i", vault: "/v", state: "/s", port: 4777,
    runtime: "podman", platform: "linux", hostUser: { uid: 1001, gid: 1001 },
  });
  checkCommonIsolation(podman, "/v", "/s", 4777);
  assert.ok(podman.includes("--userns=keep-id:uid=1000,gid=1000"));
  assert.ok(podman.includes("no-new-privileges:true"));

  const docker = runArgs({
    name: "d", image: "i", vault: "/v", state: "/s", port: 4777,
    runtime: "docker", platform: "linux", hostUser: { uid: 1001, gid: 1001 },
  });
  checkCommonIsolation(docker, "/v", "/s", 4777);
  const userIdx = docker.indexOf("--user");
  assert.equal(docker[userIdx + 1], "1001:1001");
  assert.equal(docker[docker.indexOf("--env") + 1], "HOME=/state/home");
  assert.ok(docker.includes("no-new-privileges:true"));

  // Root (uid 0) on Linux does not inject keep-id or --user.
  const rootPodman = runArgs({ name: "rp", image: "i", vault: "/v", state: "/s", port: 4777, runtime: "podman", platform: "linux", hostUser: { uid: 0, gid: 0 } });
  assert.ok(!rootPodman.some((a) => a.startsWith("--userns=")));
  const rootDocker = runArgs({ name: "rd", image: "i", vault: "/v", state: "/s", port: 4777, runtime: "docker", platform: "linux", hostUser: { uid: 0, gid: 0 } });
  assert.ok(!rootDocker.includes("--user"));
});

test("runtime inference, platform auto-detection, and inspect JSON parsing across runtimes", () => {
  assert.equal(inferRuntime("container"), "apple");
  assert.equal(inferRuntime("/opt/homebrew/bin/container"), "apple");
  assert.equal(inferRuntime("podman"), "podman");
  assert.equal(inferRuntime("/usr/bin/podman"), "podman");
  assert.equal(inferRuntime("podman.exe"), "podman");
  assert.equal(inferRuntime("docker"), "docker");
  assert.equal(inferRuntime("/usr/local/bin/Docker.EXE"), "docker");

  assert.deepEqual(defaultRuntime({ platform: "darwin", has: (b) => b === "container" || b === "docker" }), { runtime: "apple", bin: "container" });
  assert.deepEqual(defaultRuntime({ platform: "darwin", has: (b) => b === "podman" || b === "docker" }), { runtime: "podman", bin: "podman" });
  assert.deepEqual(defaultRuntime({ platform: "darwin", has: (b) => b === "docker" }), { runtime: "docker", bin: "docker" });
  assert.deepEqual(defaultRuntime({ platform: "darwin", has: () => false }), { runtime: "apple", bin: "container" });

  assert.deepEqual(defaultRuntime({ platform: "linux", has: (b) => b === "container" || b === "docker" }), { runtime: "docker", bin: "docker" });
  assert.deepEqual(defaultRuntime({ platform: "linux", has: (b) => b === "podman" || b === "docker" }), { runtime: "podman", bin: "podman" });
  assert.deepEqual(defaultRuntime({ platform: "linux", has: () => false }), { runtime: "podman", bin: "podman" });

  assert.equal(parseContainerStatus('[{"status":{"state":"running"}}]'), "running");
  assert.equal(parseContainerStatus('[{"status":"stopped"}]'), "stopped");
  assert.equal(parseContainerStatus('[{"State":{"Status":"running","Running":true}}]'), "running");
  assert.equal(parseContainerStatus('[{"State":{"Status":"exited","Running":false}}]'), "exited");
  assert.equal(parseContainerStatus('[{"State":{"Running":true}}]'), "running");
  assert.equal(parseContainerStatus('[{"State":{"Running":false}}]'), "stopped");
  assert.equal(parseContainerStatus("[]"), undefined);
  assert.equal(parseContainerStatus("status: running"), "running");
  assert.equal(parseContainerStatus("status: dead"), "stopped");
});

test("sign-in links and device codes are found in the CLIs' output", () => {
  const claude = "\x1b[2mOpening browser to sign in…\x1b[0m\nBrowser didn't open? Use the url below to sign in (c to copy)\n\n" +
    "https://claude.ai/oauth/authorize?code=true&client_id=abc&state=xyz\n\nPaste code here if prompted > ";
  assert.deepEqual(parseLoginOutput("claude", claude), { url: "https://claude.ai/oauth/authorize?code=true&client_id=abc&state=xyz" });
  const codex = "Welcome to Codex\n1. Open this link in your browser and sign in to your account\n   \x1b[94mhttps://auth.openai.com/codex/device\x1b[0m\n\n" +
    "2. Enter this one-time code (expires in 15 minutes)\n   \x1b[94mABCD-12EF5\x1b[0m\n";
  assert.deepEqual(parseLoginOutput("codex", codex), { url: "https://auth.openai.com/codex/device", code: "ABCD-12EF5" });
  assert.deepEqual(parseLoginOutput("codex", "starting…"), {});
});

test("the box passes only known Rooms opt-outs, with no extra privilege or mount (#10)", () => {
  for (const runtime of ["apple", "podman", "docker"] as const) {
    const base = { name: "n", image: "i", vault: "/v", state: "/s", port: 4777, runtime, platform: "darwin" };
    const args = runArgs({ ...base, roomsDisable: " EVIDENCE, capture, test=ignore, --mount, capture" });
    checkCommonIsolation(args, "/v", "/s", 4777);
    assert.deepEqual(args.filter((_, i) => args[i - 1] === "--env"), ["PEERS_ROOMS_DISABLE=evidence,capture"]);
    assert.ok(args.indexOf("--env") < args.indexOf("i"));
    assert.ok(runArgs({ ...base, roomsDisable: "all" }).includes("PEERS_ROOMS_DISABLE=all"));
    assert.deepEqual(runArgs({ ...base, roomsDisable: "unrelated" }), runArgs(base));
    for (const value of ["0", "1"]) {
      const defaults = runArgs({ ...base, roomsDefault: value });
      checkCommonIsolation(defaults, "/v", "/s", 4777);
      assert.deepEqual(defaults.filter((_, i) => defaults[i - 1] === "--env"), ["PEERS_ROOMS_DEFAULT=" + value]);
    }
    assert.deepEqual(runArgs({ ...base, roomsDefault: "1 --mount" }), runArgs(base));
  }
});

test("#36 container readiness accepts both onboarding and paired starts on the expected port only", () => {
  const local = "http://127.0.0.1:4777/";
  const onboarding = local + "?pair=ABC123";
  assert.equal(startupAddress("First use\nOpen:   " + onboarding + "\n", 4777), onboarding);
  assert.equal(startupAddress("Open: " + onboarding + "\nOpen:   " + local + "\r\n", 4777), local);
  assert.equal(startupAddress("Open: " + local, 4778), undefined);
  for (const value of ["https://example.test/", local + "?pair=ABC", onboarding + "&extra=data", local + "other"]) {
    assert.equal(startupAddress("Open: " + value + "\n", 4777), undefined);
  }
});
