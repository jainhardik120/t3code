import type { ContainerAgentHome, ContainerAgentSpec } from "./ContainerAgentHomes.ts";
import { API_SOCKET, portSocket } from "./socketNames.ts";

export const OWNER_LABEL = "t3code.container-agents";
export const GATE_IMAGE = "t3code-agent-gate:1";
export const GATE_DOCKERFILE = `FROM alpine:3.21
RUN apk add --no-cache nftables socat
`;

const API_PROXY_PORT = 3128;
export const BROWSER_PORT = 3129;
export const BROWSER_IMAGE = "t3code-agent-browser:1";
// Pinned to the server's own playwright-core, whose types the browser code is written against.
export const BROWSER_DOCKERFILE = `FROM node:24-bookworm-slim
WORKDIR /opt/browser
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN npm install --no-audit --no-fund playwright-core@1.64.1 sharp@0.35.5 \\
 && npx playwright-core install --with-deps --no-shell chromium ffmpeg \\
 && apt-get install -y --no-install-recommends fonts-liberation fonts-noto-core fonts-noto-color-emoji fonts-noto-cjk \\
 && rm -rf /var/lib/apt/lists/* && chmod -R a+rX /ms-playwright
`;
const CLAUDE_IN_CONTAINER = "/opt/t3/claude";
const CLAUDE_HOME_IN_CONTAINER = "/t3/claude";
const HOME_IN_CONTAINER = "/t3/home";

export const agentContainer = (home: ContainerAgentHome) => `t3-agent-${home.id}`;
export const gateContainer = (home: ContainerAgentHome) => `t3-agent-${home.id}-gate`;
export const browserContainer = (home: ContainerAgentHome) => `t3-agent-${home.id}-browser`;
export const agentImage = (home: ContainerAgentHome) => `t3-agent-${home.id}`;

const PRIVATE_NETWORKS = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "224.0.0.0/3",
];

/**
 * The gate owns the network namespace the agent shares, and is the only side that may change its
 * rules. Local ports arrive as Unix sockets from the host, so no route to the host is ever open.
 */
export function gateScript(input: {
  readonly internet: boolean;
  readonly localPorts: ReadonlyArray<number>;
  /** This machine's own addresses, a public one included, whose services stay unreachable. */
  readonly hostAddresses: ReadonlyArray<string>;
}): string {
  const blocked = [...PRIVATE_NETWORKS, ...input.hostAddresses.map((address) => `${address}/32`)];
  const rules = [
    "add table inet gate",
    "add chain inet gate out { type filter hook output priority 0 ; policy drop ; }",
    'add rule inet gate out oifname "lo" accept',
    ...(input.internet
      ? [
          ...blocked.map((network) => `add rule inet gate out ip daddr ${network} reject`),
          "add rule inet gate out meta nfproto ipv4 accept",
        ]
      : []),
    // Refused at once: a page that asks for a blocked host would otherwise wait out its timeout.
    "add rule inet gate out reject with icmpx admin-prohibited",
  ];
  const listen = (port: number, socket: string) =>
    `socat TCP-LISTEN:${port},bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:/s/${socket} &`;
  return [
    "set -e",
    ...rules.map((rule) => `nft '${rule}'`),
    ...input.localPorts.map((port) => listen(port, portSocket(port))),
    ...(input.internet ? [] : [listen(API_PROXY_PORT, API_SOCKET)]),
    "touch /run/ready",
    "wait",
  ].join("\n");
}

export const buildArgs = (
  home: ContainerAgentHome,
  spec: Pick<ContainerAgentSpec, "parameters" | "context">,
  user: { readonly uid: number; readonly gid: number },
): ReadonlyArray<string> => [
  "build",
  "--progress=plain",
  "--tag",
  agentImage(home),
  "--file",
  home.dockerfile,
  "--build-arg",
  `T3_UID=${user.uid}`,
  "--build-arg",
  `T3_GID=${user.gid}`,
  ...Object.entries(spec.parameters).flatMap(([name, value]) => [
    "--build-arg",
    `${name}=${value}`,
  ]),
  spec.context,
];

export const createGateArgs = (
  home: ContainerAgentHome,
  owner: string,
  script: string,
): ReadonlyArray<string> => [
  "create",
  "--name",
  gateContainer(home),
  "--label",
  `${OWNER_LABEL}=${owner}`,
  "--init",
  "--user=0:0",
  "--cap-drop=ALL",
  "--cap-add=NET_ADMIN",
  // Reads the sockets, which belong to the server's user.
  "--cap-add=DAC_OVERRIDE",
  "--security-opt=no-new-privileges",
  "--read-only",
  "--tmpfs=/run",
  // The machine's own resolver is usually on the LAN, which the gate blocks.
  "--dns=1.1.1.1",
  "--dns=8.8.8.8",
  "--volume",
  `${home.sockets}:/s:ro`,
  GATE_IMAGE,
  "sh",
  "-c",
  script,
];

export const createAgentArgs = (input: {
  readonly home: ContainerAgentHome;
  readonly owner: string;
  readonly user: { readonly uid: number; readonly gid: number };
  readonly claudeBinary: string;
  readonly agentHome: string;
}): ReadonlyArray<string> => [
  "create",
  "--name",
  agentContainer(input.home),
  "--label",
  `${OWNER_LABEL}=${input.owner}`,
  "--init",
  `--network=container:${gateContainer(input.home)}`,
  `--user=${input.user.uid}:${input.user.gid}`,
  "--cap-drop=ALL",
  "--security-opt=no-new-privileges",
  "--pids-limit=4096",
  "--env",
  `HOME=${HOME_IN_CONTAINER}`,
  "--volume",
  `${input.claudeBinary}:${CLAUDE_IN_CONTAINER}:ro`,
  "--volume",
  `${input.home.claude}:${CLAUDE_HOME_IN_CONTAINER}`,
  "--volume",
  `${input.agentHome}:${HOME_IN_CONTAINER}`,
  "--volume",
  `${input.home.out}:/out`,
  "--entrypoint=/bin/sh",
  agentImage(input.home),
  "-c",
  "while :; do sleep 3600; done",
];

export const createBrowserArgs = (input: {
  readonly home: ContainerAgentHome;
  readonly owner: string;
  readonly user: { readonly uid: number; readonly gid: number };
  readonly viewport: { readonly width: number; readonly height: number };
  readonly timezone: string;
  /** The folder with the browser's code, and its entry inside that folder. */
  readonly program: { readonly folder: string; readonly entry: string };
}): ReadonlyArray<string> => [
  "create",
  "--name",
  browserContainer(input.home),
  "--label",
  `${OWNER_LABEL}=${input.owner}`,
  "--init",
  `--network=container:${gateContainer(input.home)}`,
  `--user=${input.user.uid}:${input.user.gid}`,
  "--cap-drop=ALL",
  "--security-opt=no-new-privileges",
  "--pids-limit=4096",
  "--read-only",
  "--tmpfs=/tmp:rw,exec,mode=1777,size=2g",
  "--shm-size=1g",
  "--env=HOME=/tmp",
  "--env",
  `T3_BROWSER_CONFIG=${JSON.stringify({ port: BROWSER_PORT, viewport: input.viewport, timezone: input.timezone })}`,
  "--volume",
  `${input.program.folder}:/opt/browser/app:ro`,
  "--volume",
  `${input.home.browserState}:/t3/state`,
  "--volume",
  `${input.home.browserSecrets}:/t3/secrets.json:ro`,
  "--volume",
  `${input.home.out}:/out`,
  BROWSER_IMAGE,
  "node",
  `/opt/browser/app/${input.program.entry}`,
];

/** Taken from the docker client's own environment by name, so no value reaches a command line. */
const FORWARDED_ENVIRONMENT = [
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_AGENT_SDK_VERSION",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_RESUME_INTERRUPTED_TURN",
  "CLAUDE_CODE_RESUME_REASON",
  "CLAUDE_CODE_TASK_LIST_ID",
];

export const execClaudeArgs = (
  home: ContainerAgentHome,
  input: { readonly internet: boolean },
): ReadonlyArray<string> => {
  const proxy = `http://127.0.0.1:${API_PROXY_PORT}`;
  const environment = [
    `CLAUDE_CONFIG_DIR=${CLAUDE_HOME_IN_CONTAINER}`,
    "DISABLE_AUTOUPDATER=1",
    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1",
    "CLAUDE_CODE_DISABLE_AUTO_MEMORY=1",
    "ENABLE_CLAUDEAI_MCP_SERVERS=false",
    ...(input.internet
      ? []
      : [`HTTPS_PROXY=${proxy}`, `HTTP_PROXY=${proxy}`, "NO_PROXY=localhost,127.0.0.1"]),
    ...FORWARDED_ENVIRONMENT,
  ];
  return [
    "exec",
    "--interactive",
    ...environment.flatMap((entry) => ["--env", entry]),
    agentContainer(home),
    CLAUDE_IN_CONTAINER,
  ];
};
