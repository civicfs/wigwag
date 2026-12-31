import { captureIdentity } from '../proc/identity.js';
import { trustedCodexHost } from '../protocol/codex-hook.js';
import { isLegacySession } from '../store/compatibility.js';
import type { HoldReason } from '../store/messages.js';
import type { CodexPushReason, SessionRow } from '../store/sessions.js';
import { getSession, listSessions, setAgentIdentity } from '../store/sessions.js';
import type { Broker } from './server.js';

export type CodexPushBlockReason = CodexPushReason | 'mcp-disconnected' | 'offline';
export const codexPushBlock = (
  s: Pick<SessionRow, 'state' | 'link' | 'codex_push_reason'> & Partial<Pick<SessionRow, 'bind_origin'>>,
): CodexPushBlockReason | null =>
  s.state === 'offline'
    ? 'offline'
    : s.link === 'disconnected'
      ? 'mcp-disconnected'
      : s.bind_origin === 'unverified'
        ? 'unverified-bind'
        : s.codex_push_reason;
export const codexPushHold = (reason: string): HoldReason =>
  reason === 'mcp-disconnected' ? 'disconnected' : reason === 'offline' ? 'offline' : 'codex-untrusted';
export const codexPushLabel = (reason: string): string =>
  reason === 'mcp-disconnected'
    ? 'Codex push held: MCP disconnected'
    : reason === 'offline'
      ? 'Codex push held: session offline'
      : reason === 'unverified-bind'
        ? 'Codex push held: reload the Wigwag plugin / restart this Codex session to enable push; inbox delivery works (unverified-bind)'
        : `Codex push held: thread identity unverified (${reason})`;

export const isVerifiedCodexBinding = (broker: Broker, slot: SessionRow): boolean =>
  !isLegacySession(broker.db, slot.id) &&
  slot.bind_origin === 'hook-verified' &&
  trustedCodexHost(
    slot.host_client_name && slot.host_client_version
      ? { name: slot.host_client_name, version: slot.host_client_version }
      : null,
    broker.config.codex.trusted_host_versions,
  );

/**
 * `codex exec` and private app-servers never appear in the shared daemon's list, so absence there says nothing about
 * them. Such a verified session records its MCP parent (agent_pid/agent_start) as its liveness evidence. A thread the
 * daemon has listed, or one whose parent also runs a listed thread, belongs to the daemon and never keeps one.
 */
function recordCodexParent(broker: Broker, s: SessionRow, listed: boolean): void {
  const { db, codexListed } = broker;
  const daemonOwned =
    listed ||
    codexListed.get(s.id) === s.agent_session_id ||
    listSessions(db).some(
      (x) =>
        x.id !== s.id &&
        x.agent === 'codex' &&
        x.state !== 'offline' &&
        x.link === 'connected' &&
        x.agent_session_id !== null &&
        codexListed.get(x.id) === x.agent_session_id &&
        x.mcp_ppid === s.mcp_ppid &&
        !isLegacySession(db, x.id),
    );
  if (listed && s.agent_session_id) codexListed.set(s.id, s.agent_session_id);
  if (daemonOwned) {
    if (s.agent_pid !== null) setAgentIdentity(db, s.id, null, null);
    return;
  }
  if (s.link !== 'connected' || s.state === 'offline' || s.mcp_ppid === null) return;
  if (s.agent_pid === s.mcp_ppid && s.agent_start) return;
  const parent = captureIdentity(s.mcp_ppid, broker.processProbe);
  if (parent) setAgentIdentity(db, s.id, parent.pid, parent.start);
}

/** Revalidate slot ownership after metadata I/O; never apply evidence to a different binding or a closed DB. */
export function installCodexPushTrust(broker: Broker, now: () => number = Date.now): void {
  let stopped = false;
  broker.onStart.push(() => {
    // Trust recorded by the previous broker is positive evidence that the shared daemon listed the thread.
    for (const s of listSessions(broker.db))
      if (
        s.agent === 'codex' &&
        s.state !== 'offline' &&
        s.agent_session_id &&
        s.agent_pid === null &&
        s.codex_push_reason === null &&
        isVerifiedCodexBinding(broker, s)
      )
        broker.codexListed.set(s.id, s.agent_session_id);
  });
  broker.onStop.push(() => {
    stopped = true;
    broker.codexListed.clear();
  });
  broker.checkCodexPush = async (s, fresh = false, announce = true, proof, snapshot) => {
    if (stopped) return 'app-server-unavailable';
    const matches = (current: SessionRow | undefined): current is SessionRow =>
      !!current &&
      !current.retired_at &&
      current.agent_session_id === s.agent_session_id &&
      current.conn_generation === s.conn_generation &&
      current.bind_origin === s.bind_origin &&
      current.host_client_name === s.host_client_name &&
      current.host_client_version === s.host_client_version;
    const before = getSession(broker.db, s.id);
    if (!matches(before)) return 'app-server-unavailable';
    const verified = isVerifiedCodexBinding(broker, before);
    const duplicated = () =>
      !!(
        s.agent_session_id &&
        broker.db
          .prepare(`SELECT 1 FROM sessions
      WHERE agent='codex' AND agent_session_id=? AND id<>? AND retired_at IS NULL AND state<>'offline' LIMIT 1`)
          .get(s.agent_session_id, s.id)
      );
    const age = proof ? now() - proof.checkedAt : Infinity;
    const reuse =
      !!proof &&
      age >= 0 &&
      age < 1000 &&
      proof.sessionId === s.id &&
      proof.nativeId === s.agent_session_id &&
      proof.generation === s.conn_generation &&
      before.codex_push_reason === null &&
      verified;
    let asked = false;
    const ask = (thread: string) => {
      asked = true;
      return broker.codexNames?.pushTrust(thread, fresh, snapshot, true);
    };
    const trust = !verified
      ? { trusted: false, reason: 'unverified-bind' as const }
      : duplicated()
        ? { trusted: false, reason: 'shared-root' as const }
        : reuse
          ? { trusted: true, reason: null }
          : s.agent_session_id
            ? await ask(s.agent_session_id)
            : undefined;
    if (stopped) return 'app-server-unavailable';
    const current = getSession(broker.db, s.id);
    if (!matches(current)) return 'app-server-unavailable';
    const stillVerified = isVerifiedCodexBinding(broker, current);
    const reason = !stillVerified
      ? 'unverified-bind'
      : duplicated()
        ? 'shared-root'
        : (trust?.reason ?? (trust?.trusted ? null : 'app-server-unavailable'));
    broker.db
      .prepare(
        "UPDATE sessions SET codex_push_reason=?,bind_origin=CASE WHEN ? THEN bind_origin ELSE 'unverified' END WHERE id=?",
      )
      .run(reason, stillVerified ? 1 : 0, s.id);
    if (asked && trust && stillVerified && trust.reason !== 'app-server-unavailable')
      recordCodexParent(broker, current, trust.reason !== 'root-not-loaded');
    if (announce && current.codex_push_reason !== reason) {
      // Announce through the usual path so restored trust can release held deliveries.
      broker.announce(s.id);
    }
    return codexPushBlock({ ...current, codex_push_reason: reason });
  };
}
