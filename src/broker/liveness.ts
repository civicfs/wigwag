import { checkIdentities, type ProcessProbe, sameProcess } from '../proc/identity.js';
import { isLegacySession } from '../store/compatibility.js';
import { nowIso, tx } from '../store/db.js';
import {
  getSession,
  listSessions,
  markOfflineIfCurrent,
  type SessionRow,
  setParentState,
  setState,
} from '../store/sessions.js';
import { isVerifiedCodexBinding } from './codex-push.js';
import type { Broker } from './server.js';

export type ParentVerdict = 'live' | 'gone' | 'unknown';

/**
 * W8, at MCP disconnect. Claude: the recorded agent process with the same start identity (a pid alone never counts);
 * no recorded identity is no evidence of a parent, so it is today's behavior (gone). Codex: the daemon pid says nothing
 * about one thread, so with a reachable app-server the verdict is unknown until the probe loop reads
 * thread/loaded/list (Task 11); without one there is no evidence (gone).
 */
export function parentOnDisconnect(s: SessionRow, probe: ProcessProbe, codexAvailable: boolean): ParentVerdict {
  if (s.agent === 'claude') {
    if (s.agent_pid === null || !s.agent_start) return 'gone';
    const same = sameProcess({ pid: s.agent_pid, start: s.agent_start }, probe);
    return same === null ? 'unknown' : same ? 'live' : 'gone';
  }
  return codexAvailable && s.agent_session_id ? 'unknown' : 'gone';
}

/**
 * W8, replaces markAllOffline at broker start. No connection exists yet, so every live row becomes link-disconnected.
 * Claude rows with an identity are verified with ONE probe call; gone ones go offline. Rows that cannot be verified
 * now (legacy rows without identity, a failed probe, every Codex row) keep parent_state unknown for the probe loop
 * and its grace period.
 */
export function verifyAtStart(broker: Pick<Broker, 'db' | 'processProbe' | 'log'>): {
  live: number;
  gone: number;
  unknown: number;
} {
  const db = broker.db;
  const rows = listSessions(db).filter((s) => s.state !== 'offline' && !s.retired_at);
  const claude = rows.filter(
    (s) => s.agent === 'claude' && !isLegacySession(db, s.id) && s.agent_pid !== null && s.agent_start,
  );
  const checks = checkIdentities(
    claude.map((s) => ({ pid: s.agent_pid as number, start: s.agent_start as string })),
    broker.processProbe,
  );
  const counts = { live: 0, gone: 0, unknown: 0 };
  tx(db, () => {
    const at = nowIso();
    const keep = db.prepare(
      "UPDATE sessions SET link = 'disconnected', parent_state = ?, parent_checked_at = ? WHERE id = ?",
    );
    for (const s of rows) {
      const i = claude.indexOf(s);
      const v: ParentVerdict = i < 0 || checks === null ? 'unknown' : checks[i] ? 'live' : 'gone';
      counts[v]++;
      if (v === 'gone') setState(db, s.id, 'offline');
      else keep.run(v, at, s.id);
    }
  });
  broker.log(
    `startup liveness: ${counts.live} parent(s) open, ${counts.gone} gone, ${counts.unknown} unverified (grace, then offline)`,
  );
  return counts;
}

/** Fixed internal bounds (W8), in the style of the other fixed constants; tests override them via startBroker. */
export const PARENT_PROBE_MS = 10000;
export const PARENT_DISCONNECT_RECHECK_MS = 2000;
export const PARENT_UNKNOWN_GRACE_MS = 60000;
export const PARENT_UNKNOWN_GRACE_PROBES = 3;

export interface LivenessOptions {
  intervalMs?: number;
  disconnectRecheckMs?: number;
  graceMs?: number;
  graceProbes?: number;
  codexDeadlineMs?: number;
  now?: () => number;
}
export interface Liveness {
  probeNow(): Promise<void>;
  kick(recheckAfterDisconnect?: boolean): void;
  stop(): void;
}

/**
 * W8: re-checks live sessions every intervalMs (and on kick). Claude: one process probe for disconnected
 * parents. Codex: one thread/loaded/list on the metadata-only connection. Gone → offline (announced, session.offline);
 * live → parent_state live; unknown → kept until both graceProbes consecutive unknown probes and graceMs have passed,
 * then today's behavior (offline). Connected verified Codex roots require both the grace duration and repeated
 * positive absence; uncertain metadata resets that absence grace. Every result must still own the binding after I/O.
 *
 * A Codex session with a recorded private parent (recordCodexParent) lives as long as that process while its MCP is
 * connected. The parent may outlive one thread, so once the MCP link drops it counts only for the grace period after a
 * broker restart, while the MCP reconnects.
 */
export function installLiveness(broker: Broker, opts: LivenessOptions = {}): Liveness {
  const db = broker.db;
  const intervalMs = opts.intervalMs ?? PARENT_PROBE_MS;
  const graceMs = opts.graceMs ?? PARENT_UNKNOWN_GRACE_MS;
  const graceProbes = opts.graceProbes ?? PARENT_UNKNOWN_GRACE_PROBES;
  const now = opts.now ?? Date.now;
  type Grace = { first: number; probes: number; owner: SessionRow };
  const unknownSince = new Map<string, Grace>();
  const missingSince = new Map<string, Grace>();
  let running: Promise<void> | null = null;
  let stopped = false;
  let queuedKick: NodeJS.Immediate | null = null;
  const rechecks = new Set<NodeJS.Timeout>();
  /** Codex slots with a recorded private parent whose MCP has not reconnected since this broker started. */
  const restarting = new Set<string>();

  const connected = (s: SessionRow) => {
    if (s.link === 'connected') restarting.delete(s.id);
    if (s.link === 'connected') unknownSince.delete(s.id);
  };
  broker.bus.on('session.available', connected);

  const sameBinding = (a: SessionRow, b: SessionRow) =>
    a.agent === b.agent &&
    a.conn_generation === b.conn_generation &&
    a.agent_session_id === b.agent_session_id &&
    (a.agent !== 'codex' ||
      (a.bind_origin === b.bind_origin &&
        a.host_client_name === b.host_client_name &&
        a.host_client_version === b.host_client_version));

  const offline = (s: SessionRow, why: string) => {
    if (!markOfflineIfCurrent(db, s.id, s.conn_generation)) return;
    unknownSince.delete(s.id);
    missingSince.delete(s.id);
    if (s.agent === 'codex' && s.link === 'connected') {
      // A retained MCP cannot revive this expired thread with a late turn hook after its name is reclaimed.
      db.prepare("UPDATE sessions SET link='disconnected' WHERE id=? AND conn_generation=?").run(
        s.id,
        s.conn_generation,
      );
      const conn = broker.connectionFor(s.id);
      if (conn?.generation === s.conn_generation)
        conn.fail(null, { code: 'transport', message: 'Codex thread no longer loaded; MCP connection expired' });
    }
    broker.log(`liveness: ${s.id} (${s.name ?? 'unnamed'}) offline: ${why}`);
    broker.announce(s.id);
    broker.bus.emit('session.offline', getSession(db, s.id));
  };
  const mark = (s: SessionRow, state: 'live' | 'unknown') => {
    const changed = s.parent_state !== state;
    setParentState(db, s.id, state);
    if (changed) broker.announce(s.id);
  };

  const apply = (s: SessionRow, v: ParentVerdict) => {
    const fresh = getSession(db, s.id);
    if (
      !fresh ||
      fresh.retired_at ||
      fresh.state === 'offline' ||
      fresh.link !== 'disconnected' ||
      !sameBinding(fresh, s)
    )
      return;
    if (v === 'gone') {
      offline(fresh, s.agent === 'claude' ? 'parent process gone' : 'thread no longer loaded');
      return;
    }
    if (v === 'live') {
      unknownSince.delete(s.id);
      mark(fresh, 'live');
      return;
    }
    const u = unknownSince.get(s.id) ?? { first: now(), probes: 0, owner: s };
    u.probes++;
    unknownSince.set(s.id, u);
    if (u.probes >= graceProbes && now() - u.first >= graceMs) {
      offline(fresh, `parent unverifiable for ${u.probes} probes; falling back to offline`);
      return;
    }
    mark(fresh, 'unknown');
  };

  /** Unlisted sessions whose recorded private parent still runs, or cannot be checked now; a gone parent has no entry. */
  const privateParents = (live: SessionRow[], loaded: Set<string>): Map<string, ParentVerdict> => {
    const found = live.flatMap((row) => {
      const s = getSession(db, row.id);
      return s?.agent_session_id &&
        sameBinding(s, row) &&
        !isLegacySession(db, s.id) &&
        !loaded.has(s.agent_session_id) &&
        (s.link === 'connected' || restarting.has(s.id)) &&
        s.agent_pid !== null &&
        s.agent_pid === s.mcp_ppid &&
        s.agent_start
        ? [{ id: s.id, pid: s.agent_pid, start: s.agent_start }]
        : [];
    });
    const checks = checkIdentities(found, broker.processProbe);
    return new Map(
      found.flatMap(
        (f, i): Array<[string, ParentVerdict]> =>
          checks === null ? [[f.id, 'unknown']] : checks[i] ? [[f.id, 'live']] : [],
      ),
    );
  };

  const applyConnectedCodex = (s: SessionRow, loaded: Set<string> | null, parent?: ParentVerdict) => {
    const fresh = getSession(db, s.id);
    if (
      !fresh ||
      fresh.retired_at ||
      fresh.state === 'offline' ||
      fresh.link !== 'connected' ||
      !sameBinding(fresh, s) ||
      !isVerifiedCodexBinding(broker, fresh)
    )
      return;
    if (loaded === null || parent || (fresh.agent_session_id && loaded.has(fresh.agent_session_id))) {
      missingSince.delete(s.id);
      mark(fresh, loaded === null || parent === 'unknown' ? 'unknown' : 'live');
      return;
    }
    const grace = missingSince.get(s.id) ?? { first: now(), probes: 0, owner: s };
    grace.probes++;
    missingSince.set(s.id, grace);
    if (grace.probes >= graceProbes && now() - grace.first >= graceMs) {
      offline(fresh, `thread absent from loaded list for ${grace.probes} probes`);
      return;
    }
    mark(fresh, 'unknown');
  };

  // Every kick probes Claude synchronously, even if the coalesced Codex pass is still waiting on native I/O.
  const probeClaude = (): SessionRow[] => {
    const sessions = listSessions(db);
    const current = new Map(sessions.map((s) => [s.id, s]));
    for (const [id, grace] of unknownSince) {
      const s = current.get(id);
      if (!s || s.state === 'offline' || s.link === 'connected' || s.retired_at || !sameBinding(s, grace.owner))
        unknownSince.delete(id);
    }
    for (const [id, grace] of missingSince) {
      const s = current.get(id);
      if (!s || s.state === 'offline' || s.link !== 'connected' || s.retired_at || !sameBinding(s, grace.owner))
        missingSince.delete(id);
    }
    const rows = sessions.filter((s) => s.state !== 'offline' && s.link === 'disconnected' && !s.retired_at);
    const withId = rows.filter(
      (s) => s.agent === 'claude' && !isLegacySession(db, s.id) && s.agent_pid !== null && s.agent_start,
    );
    const checks = checkIdentities(
      withId.map((s) => ({ pid: s.agent_pid as number, start: s.agent_start as string })),
      broker.processProbe,
    );
    for (const s of rows.filter((s) => s.agent === 'claude')) {
      const i = withId.indexOf(s);
      apply(s, isLegacySession(db, s.id) || i < 0 || checks === null ? 'unknown' : checks[i] ? 'live' : 'gone');
    }
    return sessions;
  };

  const probeOnce = async (sessions: SessionRow[]) => {
    const live = sessions.filter(
      (s) => s.agent === 'codex' && s.agent_session_id && !s.retired_at && s.state !== 'offline',
    );
    const snapshot = live.some((s) => !isLegacySession(db, s.id))
      ? await broker.codexNames?.metadataSnapshot(
          opts.codexDeadlineMs ?? broker.config.questions.app_server_timeout_ms,
          live.flatMap((s) => (s.agent_session_id ? [s.agent_session_id] : [])),
        )
      : undefined;
    if (stopped) return;
    for (const s of live) {
      await broker.checkCodexPush(s, true, true, undefined, snapshot);
      if (stopped) return;
    }
    const codex = sessions.filter(
      (s) => s.agent === 'codex' && s.state !== 'offline' && s.link === 'disconnected' && !s.retired_at,
    );
    const loaded = snapshot ? (broker.codexNames?.loadedIn(snapshot) ?? null) : null;
    const own = loaded ? privateParents(live, loaded) : new Map<string, ParentVerdict>();
    for (const s of live.filter((s) => s.link === 'connected')) applyConnectedCodex(s, loaded, own.get(s.id));
    for (const s of codex)
      apply(
        s,
        isLegacySession(db, s.id)
          ? 'unknown'
          : !s.agent_session_id
            ? 'gone'
            : loaded === null
              ? 'unknown'
              : loaded.has(s.agent_session_id)
                ? 'live'
                : own.has(s.id)
                  ? 'unknown'
                  : 'gone',
      );
  };

  const probeNow = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    const sessions = probeClaude();
    running ??= probeOnce(sessions)
      .catch((e) => broker.log(`liveness probe failed: ${(e as Error).message}`))
      .finally(() => {
        running = null;
      });
    return running;
  };
  const kick = (recheckAfterDisconnect = false) => {
    if (stopped) return;
    if (recheckAfterDisconnect) {
      const recheck = setTimeout(() => {
        rechecks.delete(recheck);
        void probeNow();
      }, opts.disconnectRecheckMs ?? PARENT_DISCONNECT_RECHECK_MS);
      recheck.unref();
      rechecks.add(recheck);
    }
    if (queuedKick) return;
    queuedKick = setImmediate(() => {
      queuedKick = null;
      void probeNow();
    });
    queuedKick.unref();
  };
  const timer = setInterval(() => void probeNow(), intervalMs);
  timer.unref();
  const stop = () => {
    stopped = true;
    clearInterval(timer);
    for (const recheck of rechecks) clearTimeout(recheck);
    rechecks.clear();
    if (queuedKick) clearImmediate(queuedKick);
    queuedKick = null;
    unknownSince.clear();
    missingSince.clear();
    restarting.clear();
    broker.bus.off('session.available', connected);
  };
  broker.onStart.push(() => {
    for (const s of listSessions(db))
      if (s.agent === 'codex' && s.state !== 'offline' && !s.retired_at && s.agent_start) restarting.add(s.id);
    kick();
  });
  broker.onStop.push(stop);
  const liveness: Liveness = { probeNow, kick, stop };
  broker.liveness = liveness;
  return liveness;
}
