// Port of the embedded Mumble server when config.mumblePort = "auto": the game port from the server's cfg
// (endpoint_add_tcp, following exec lines), else the first open port of 30120-30130 on the host.

import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { connect } from "node:net";

const FALLBACK_PORTS = Array.from({ length: 11 }, (_, i) => 30120 + i);
const PROBE_MS = 800;

/** Set when a cfg file exists but FXServer's file permissions refuse reading it (hosts that sandbox Node). */
let cfgRefused = false;

/** The cfg text, null when it is missing or can not be read. */
function readCfg(file: string): string | null {
  try {
    if (!existsSync(file)) return null;
    return readFileSync(file, "utf8");
  } catch {
    cfgRefused = true;
    return null;
  }
}

/** endpoint_add_tcp ports of a cfg file and the cfg files it execs. */
function cfgPorts(file: string, seen = new Set<string>()): number[] {
  if (seen.has(file)) return [];
  seen.add(file);
  const text = readCfg(file);
  if (text === null) return [];
  const ports: number[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$|\/\/.*$/, "").trim();
    const endpoint = line.match(/^endpoint_add_tcp\s+"?\[?[^\]"\s]*\]?:(\d+)"?/i);
    if (endpoint) ports.push(Number(endpoint[1]));
    const exec = line.match(/^exec\s+"?([^"\s]+\.cfg)"?/i);
    if (exec && !exec[1].startsWith("@")) {
      const path = isAbsolute(exec[1]) ? exec[1] : join(process.cwd(), exec[1]);
      ports.push(...cfgPorts(path, seen));
    }
  }
  return ports;
}

function isOpen(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (open: boolean) => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(PROBE_MS, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

/** The port to connect to and where it came from, null when nothing answers. */
export async function findMumblePort(host: string): Promise<{ port: number; from: string } | null> {
  const fromCfg = [...new Set(cfgPorts(join(process.cwd(), "server.cfg")))];
  for (const port of fromCfg) if (await isOpen(host, port)) return { port, from: "server.cfg" };
  for (const port of FALLBACK_PORTS) if (!fromCfg.includes(port) && (await isOpen(host, port))) return { port, from: "port scan" };
  return null;
}

/** server.cfg existed but could not be read. */
export function cfgWasRefused(): boolean {
  return cfgRefused;
}
