/** A pane id is unique only within its tmux server. Never guess among clients. */
export type RunTmux = (args: string[]) => string;

export function currentClient(source: string, run: RunTmux): string {
  const clients = run(["list-clients", "-F", "#{pane_id}|#{client_pid}|#{client_name}"])
    .trim().split("\n").filter(line => line.startsWith(source + "|"));
  if (clients.length !== 1) throw new Error("Need exactly one attached client viewing this Pi pane.");
  return clients[0]!;
}

export function verifyRoute(source: string, pane: string, client: string, run: RunTmux): void {
  if (!/^%\d+$/.test(pane) || currentClient(source, run) !== client) throw new Error("The active tmux client changed.");
  const [from, to] = [source, pane].map(id => run(["display-message", "-p", "-t", id,
    "#{session_id}|#{session_attached}|#{window_linked}|#{session_grouped}|#{pane_dead}"]).trim().split("|"));
  if (!from?.[0] || !to?.[0] || from.slice(2).join("") !== "000" || to.slice(2).join("") !== "000" || from[1] !== "1" ||
      (from[0] !== to[0] && to[1] !== "0")) throw new Error("Shared, linked or unavailable tmux workspace. Switch manually.");
}

export function focusTmuxPane(source: string, pane: string, client: string, run: RunTmux): void {
  verifyRoute(source, pane, client, run);
  // A pane target selects the session, window and pane in one tmux command.
  run(["switch-client", "-E", "-c", client.split("|").slice(2).join("|"), "-t", pane]);
}
