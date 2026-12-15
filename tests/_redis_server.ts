import { createServer } from "node:net";
import type { Subprocess } from "bun";

export interface RedisServer {
  url: string;
  stop(): Promise<void>;
}

export interface RedisClusterServer extends RedisServer {
  nodeUrls: string[];
}

async function runDocker(
  args: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["docker", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

export async function startRedisServer(): Promise<RedisServer> {
  const run = await runDocker(["run", "--rm", "-d", "-P", "redis:alpine"]);
  if (run.code !== 0) {
    throw new Error(`docker run failed (${run.code}): ${run.stderr.trim()}`);
  }
  const containerId = run.stdout.trim().split(/\r?\n/)[0]!;
  const stop = async () => {
    await runDocker(["rm", "-f", containerId]);
  };
  try {
    const portInfo = await runDocker(["port", containerId, "6379/tcp"]);
    if (portInfo.code !== 0) {
      throw new Error(
        `docker port failed (${portInfo.code}): ${portInfo.stderr.trim()}`,
      );
    }
    const firstLine = portInfo.stdout.trim().split(/\r?\n/)[0] ?? "";
    const hostPort = firstLine.slice(firstLine.lastIndexOf(":") + 1);
    const port = Number(hostPort);
    if (!Number.isInteger(port) || port <= 0) {
      throw new Error(
        `could not parse redis port from docker output: ${JSON.stringify(portInfo.stdout)}`,
      );
    }
    return { url: `redis://127.0.0.1:${port}`, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

async function findFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port =
        typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function allocateClusterPorts(): Promise<[number, number, number]> {
  for (;;) {
    const ports = [
      await findFreePort(),
      await findFreePort(),
      await findFreePort(),
    ];
    const buses = ports.map((p) => p + 10000);
    const all = [...ports, ...buses];
    if (
      new Set(all).size === all.length &&
      all.every((p) => p > 0 && p < 65536)
    ) {
      return ports as [number, number, number];
    }
  }
}

export async function startRedisCluster(): Promise<RedisClusterServer> {
  const ports = await allocateClusterPorts();
  const portArgs = ports.flatMap((port) => ["-p", `127.0.0.1:${port}:${port}`]);
  const nodeCommands = ports
    .map(
      (port, index) =>
        `redis-server --port ${port} --cluster-enabled yes --cluster-config-file /tmp/n${index}.conf ` +
        `--cluster-node-timeout 5000 --cluster-announce-ip 127.0.0.1 --cluster-announce-port ${port} ` +
        `--cluster-announce-bus-port ${port + 10000} --cluster-bus-port-protected-mode no ` +
        `--save "" --appendonly no &`,
    )
    .join(" ");
  const run = await runDocker([
    "run",
    "--rm",
    "-d",
    ...portArgs,
    "redis:alpine",
    "sh",
    "-c",
    `${nodeCommands} wait`,
  ]);
  if (run.code !== 0) {
    throw new Error(
      `docker run cluster failed (${run.code}): ${run.stderr.trim()}`,
    );
  }
  const containerId = run.stdout.trim().split(/\r?\n/)[0]!;
  const stop = async () => {
    await runDocker(["rm", "-f", containerId]);
  };
  try {
    const deadline = Date.now() + 10000;
    for (;;) {
      const ping = await runDocker([
        "exec",
        containerId,
        "redis-cli",
        "-p",
        String(ports[0]),
        "ping",
      ]);
      if (ping.code === 0 && ping.stdout.trim() === "PONG") break;
      if (Date.now() > deadline) {
        throw new Error(`cluster nodes did not start: ${ping.stderr.trim()}`);
      }
      await Bun.sleep(100);
    }
    const nodeAddresses = ports.map((port) => `127.0.0.1:${port}`);
    const create = await runDocker([
      "exec",
      containerId,
      "redis-cli",
      "--cluster",
      "create",
      ...nodeAddresses,
      "--cluster-replicas",
      "0",
      "--cluster-yes",
    ]);
    if (create.code !== 0) {
      throw new Error(
        `cluster create failed (${create.code}): ${create.stdout}\n${create.stderr}`,
      );
    }
    const readyDeadline = Date.now() + 10000;
    for (;;) {
      let allOk = true;
      for (const port of ports) {
        const info = await runDocker([
          "exec",
          containerId,
          "redis-cli",
          "-p",
          String(port),
          "cluster",
          "info",
        ]);
        if (info.code !== 0 || !info.stdout.includes("cluster_state:ok")) {
          allOk = false;
          break;
        }
      }
      if (allOk) break;
      if (Date.now() > readyDeadline) {
        throw new Error("cluster did not reach cluster_state:ok on all nodes");
      }
      await Bun.sleep(100);
    }
    const nodeUrls = ports.map((port) => `redis://127.0.0.1:${port}`);
    return { url: nodeUrls[0]!, nodeUrls, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
