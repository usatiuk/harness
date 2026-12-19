import type {
  ConnectionCommand,
  ConnectionCommandResult,
  RemoteHost,
  ServerIdentity,
} from "./contracts.ts";
export { connectionCommandSchema, preparedRuntimeSchema } from "./contracts.ts";
export type { ConnectionCommand } from "./contracts.ts";
import { stopConnection } from "./control.ts";
import { readClientConfig, removeHost, saveHost, updateClientConfig } from "./registry.ts";
import { stopServer } from "./connect.ts";
import {
  connectRemote,
  discoverWsl,
  prepareRemoteRuntime,
  type PreparedRuntime,
  type RemoteOptions,
} from "./remote.ts";

/** Native and terminal clients use this same validated registry/provisioning boundary. */
export function runConnectionCommand<C extends ConnectionCommand>(
  value: C,
  payload: string,
  options?: RemoteOptions,
): Promise<ConnectionCommandResult<C>>;
export async function runConnectionCommand(
  command: ConnectionCommand,
  payload: string,
  options: RemoteOptions = {},
): Promise<ConnectionCommandResult<ConnectionCommand>> {
  switch (command.type) {
    case "config.read":
      return readClientConfig();
    case "host.save":
      return saveHost(command.host);
    case "host.remove":
      return removeHost(command.id);
    case "host.select":
      return updateClientConfig((config) => ({ ...config, selectedHostId: command.id }));
    case "wsl.list":
      return discoverWsl(options.signal);
    case "runtime.prepare": {
      return prepareRemoteRuntime(command.host, payload, options);
    }
    case "server.stop": {
      if (command.runtime === null) await stopServer(command.identity, options.signal);
      else await stopRemoteServer(command.host, command.runtime, command.identity, options);
      return null;
    }
  }
}

export async function stopRemoteServer(
  host: RemoteHost,
  runtime: PreparedRuntime,
  expected: ServerIdentity,
  options: RemoteOptions = {},
): Promise<void> {
  const transport = await connectRemote(host, runtime, options, false);
  try {
    await stopConnection(transport.connection, expected, options.signal);
  } finally {
    await transport.close();
  }
}
