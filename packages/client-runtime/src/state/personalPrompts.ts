import {
  type AuthSessionId,
  type EnvironmentId,
  EnvironmentAuthorizationError,
  EnvironmentAuthInvalidError,
  EnvironmentOperationForbiddenError,
  EnvironmentScopeRequiredError,
  type PersonalPromptResult,
  type PersonalPromptRow,
  type PersonalPromptWrite,
  type ProjectId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
} from "@t3tools/contracts";
import { Atom, type AtomRegistry } from "effect/reactivity";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import type { createEnvironmentPresentationAtoms } from "./presentation.ts";
import type { createOrchestrationEnvironmentAtoms } from "./orchestration.ts";
import type { createEnvironmentSessionAtoms } from "./session.ts";
import type { EnvironmentShellState } from "./shell.ts";
import { managedRelaySessionAtom } from "../relay/managedRelayState.ts";
import { runAtomCommand, squashAtomCommandFailure } from "./runtime.ts";

const denied = Schema.is(
  Schema.Union([
    EnvironmentAuthorizationError,
    EnvironmentAuthInvalidError,
    EnvironmentScopeRequiredError,
    EnvironmentOperationForbiddenError,
  ]),
);

type Scope = "project" | "all" | "favorites";
type Target = {
  environmentId: EnvironmentId;
  sessionId: AuthSessionId;
  label: string;
  writable: boolean;
};
type Row = PersonalPromptRow & { target: Target };
type Change = PersonalPromptWrite["change"];
type State = {
  scope: Scope;
  query: string;
  rows: readonly Row[];
  selected: number;
  body: string | null;
  status: "loading" | "ready" | "partial" | "failed" | "expired";
  issue: "preview" | "save" | "draft" | "length" | null;
  more: boolean;
  busy: boolean;
  editing: { name: string; body: string } | null;
  conflict: NonNullable<PersonalPromptResult["conflict"]> | null;
};
const initial: State = {
  scope: "project",
  query: "",
  rows: [],
  selected: 0,
  body: null,
  status: "loading",
  issue: null,
  more: false,
  busy: false,
  editing: null,
  conflict: null,
};

// Private results belong only to one open picker, never a persistent query or shell cache.
export function createPersonalPromptBrowser(options: {
  registry: AtomRegistry.AtomRegistry;
  presentations: Pick<ReturnType<typeof createEnvironmentPresentationAtoms>, "presentationsAtom">;
  sessions: Pick<ReturnType<typeof createEnvironmentSessionAtoms>, "sessionStateAtom">;
  commands: Pick<
    ReturnType<typeof createOrchestrationEnvironmentAtoms>,
    "readPersonalPrompts" | "writePersonalPrompt"
  >;
  shell: (id: EnvironmentId) => Atom.Atom<EnvironmentShellState>;
  enabled: () => boolean;
  subscribeSettings: (listener: () => void) => () => void;
  environmentId: EnvironmentId;
  projectId: ProjectId;
  sessionId: string;
  draft: string;
}) {
  const { registry, commands, environmentId } = options;
  const access = Atom.make((get) => {
    const targets: Target[] = [];
    let missing = 0;
    const removals = [];
    for (const [id, env] of get(options.presentations.presentationsAtom)) {
      if (!env.entry.enabled) continue;
      const auth =
        env.connection.phase === "connected" ? get(options.sessions.sessionStateAtom(id)) : null;
      const session = auth?._tag === "Success" && !auth.waiting ? auth.value : null;
      if (
        !session?.authenticated ||
        !session.sessionId ||
        !env.serverConfig?.environment.capabilities.personalPrompts ||
        !get(commands.readPersonalPrompts.permissionAtom(id))
      ) {
        missing++;
        continue;
      }
      const shell = get(options.shell(id));
      removals.push(
        shell.removedAt,
        shell.generation,
        shell.snapshot._tag === "Some" ? shell.snapshot.value.projects : null,
      );
      targets.push({
        environmentId: id,
        sessionId: session.sessionId,
        label: env.entry.target.label,
        writable: get(commands.writePersonalPrompt.permissionAtom(id)),
      });
    }
    const account = get(managedRelaySessionAtom)?.accountId;
    return {
      targets,
      account,
      missing,
      removals,
      key: JSON.stringify([targets, account, missing]),
    };
  });
  let state = initial;
  let notify: (() => void) | undefined;
  let accessState: Atom.Type<typeof access> | undefined;
  let pending = new AbortController();
  let pages = new Map<EnvironmentId, number>();
  let refreshAfterEdit = false;
  const update = (patch: Partial<State>) => {
    state = { ...state, ...patch };
    notify?.();
  };
  const cancel = () => {
    pending.abort();
    pending = new AbortController();
    return pending.signal;
  };
  const dismiss = () => {
    notify = undefined;
    cancel();
    accessState = undefined;
  };
  const live = (signal: AbortSignal) =>
    !!notify &&
    !signal.aborted &&
    options.enabled() &&
    state.status !== "expired" &&
    registry.get(access).key === accessState?.key;
  const expire = () => {
    cancel();
    update({ ...initial, status: "expired" });
  };
  const invalidate = () =>
    update({ ...initial, query: state.query, scope: state.scope, status: "failed" });

  const showConflict = (row: Row, latest: NonNullable<State["conflict"]>) => {
    update({
      rows: state.rows.map((item) =>
        item === row
          ? {
              ...item,
              name: latest.name,
              revision: latest.revision,
              snippet: latest.body.slice(0, 180),
            }
          : item,
      ),
      body: latest.body,
      conflict: latest,
      busy: false,
    });
  };

  const loadPreview = async (row: Row, signal: AbortSignal) => {
    const { target, projectId, messageId, digest, revision } = row;
    const result = await runAtomCommand(
      registry,
      commands.readPersonalPrompts,
      {
        environmentId: target.environmentId,
        input: {
          sessionId: target.sessionId,
          request: { type: "preview", projectId, messageId, digest, revision },
        },
      },
      { signal, reportFailure: false },
    );
    if (!live(signal)) return;
    if (result._tag === "Failure") {
      if (denied(squashAtomCommandFailure(result))) invalidate();
      else update({ issue: "preview" });
    } else if (result.value.conflict) {
      if (state.editing) showConflict(row, result.value.conflict);
      else invalidate();
    } else if (result.value.unavailable || (state.editing && result.value.body !== state.body)) {
      invalidate();
    } else if (!state.editing) update({ body: result.value.body });
  };

  const preview = async (index: number) => {
    const row = state.rows[index];
    if (!row || state.busy || state.editing || !live(pending.signal)) return;
    const signal = cancel();
    update({ selected: index, body: null, issue: null });
    await loadPreview(row, signal);
  };

  const search = (query: string, scope: Scope, more = false) => {
    if (!accessState || !live(pending.signal)) return;
    const signal = cancel();
    if (!more) {
      refreshAfterEdit = false;
      pages = new Map();
      update({ ...initial, query, scope });
    } else update({ busy: true });
    const { targets, missing } = accessState;
    const sources = targets.filter(
      (target) => scope !== "project" || target.environmentId === environmentId,
    );
    void Effect.runPromiseExit(Effect.sleep(query && !more ? 180 : 0), { signal }).then(
      async (exit) => {
        if (Exit.isFailure(exit) || !live(signal)) return;
        const next = new Map<EnvironmentId, number>();
        const rows = new Map(state.rows.map((row) => [row.digest, row]));
        // A failed environment has no next cursor. Only a fresh search can clear its gap.
        let partial = (more && state.status === "partial") || (scope !== "project" && missing > 0);
        const results = await Promise.all(
          sources.map(async (target) => {
            const offset = pages.get(target.environmentId);
            if (more && offset === undefined) return null;
            const result = await runAtomCommand(
              registry,
              commands.readPersonalPrompts,
              {
                environmentId: target.environmentId,
                input: {
                  sessionId: target.sessionId,
                  request: {
                    type: "search",
                    query,
                    projectId: scope === "project" ? options.projectId : null,
                    favorites: scope === "favorites",
                    offset: offset ?? 0,
                  },
                },
              },
              { signal, reportFailure: false },
            );
            if (result._tag === "Failure" || result.value.unavailable) {
              if (more) {
                for (const [key, row] of rows) {
                  if (row.target.environmentId === target.environmentId) rows.delete(key);
                }
              }
              partial = true;
              return null;
            }
            if (result.value.more)
              next.set(target.environmentId, (offset ?? 0) + result.value.rows.length);
            return { target, rows: result.value.rows };
          }),
        );
        if (!live(signal)) return;
        for (const result of results) {
          if (!result) continue;
          for (const item of result.rows) {
            const previous = rows.get(item.digest);
            const row = { ...item, target: result.target };
            const newest = !previous || item.time > previous.time ? row : previous;
            rows.set(item.digest, { ...newest, favorite: item.favorite || !!previous?.favorite });
          }
        }
        pages = next;
        const sorted = [...rows.values()].sort((a, b) => b.time.localeCompare(a.time));
        const selected = more
          ? Math.max(
              0,
              sorted.findIndex((r) => r.digest === state.rows[state.selected]?.digest),
            )
          : 0;
        update({
          rows: sorted,
          more: next.size > 0,
          busy: false,
          selected,
          status: !more && !results.some(Boolean) ? "failed" : partial ? "partial" : "ready",
        });
        if (sorted.length) void preview(selected);
      },
    );
  };

  const onAccess = () => {
    if (!notify || state.status === "expired") return;
    if (!options.enabled()) return expire();
    const next = registry.get(access);
    const previous = accessState;
    if (
      previous?.key === next.key &&
      previous.removals.every((value, i) => next.removals[i] === value)
    )
      return;
    accessState = next;
    if (
      next.targets.find((t) => t.environmentId === environmentId)?.sessionId !==
        options.sessionId ||
      (previous && previous.account !== next.account) ||
      previous?.targets.some((before) =>
        next.targets.some(
          (after) =>
            before.environmentId === after.environmentId && before.sessionId !== after.sessionId,
        ),
      )
    ) {
      return expire();
    }
    const row = state.rows[state.selected];
    if (previous && state.editing && row) {
      const source = next.targets.find((t) => t.environmentId === row.target.environmentId);
      if (source?.writable && source.sessionId === row.target.sessionId) {
        // A fresh search can omit a later page or pick another environment's copy of this digest.
        refreshAfterEdit = true;
        update({
          rows: [row],
          selected: 0,
          more: false,
          status: next.missing ? "partial" : state.status,
        });
        if (!state.busy) void loadPreview(row, cancel());
        return;
      }
    }
    search(state.query, state.scope);
  };
  const retry = () => search(state.query, state.scope);
  return {
    subscribe: (listener: () => void) => {
      notify = listener;
      const unsubscribe = registry.subscribe(access, onAccess);
      // Latch a disable even if React batches off and on into one render.
      const unsubscribeSettings = options.subscribeSettings(() => {
        if (!options.enabled()) expire();
      });
      onAccess();
      return () => {
        unsubscribeSettings();
        unsubscribe();
        dismiss();
      };
    },
    snapshot: () => state,
    dismiss,
    search,
    preview,
    retry,
    more: () => search(state.query, state.scope, true),
    edit: (editing: State["editing"]) => {
      if (!live(pending.signal) || state.busy) return;
      if (!editing && (state.conflict || refreshAfterEdit)) return retry();
      update({ editing, issue: null });
    },
    reloadFavorite: () => {
      const latest = state.conflict;
      if (!latest || state.busy || !live(pending.signal)) return;
      update({
        editing: { name: latest.name, body: latest.body },
        conflict: null,
        issue: null,
      });
    },
    apply: async (
      change: Change,
      draftValid: () => boolean,
      insert?: (text: string) => boolean,
    ) => {
      const row = state.rows[state.selected];
      if (!row || !row.target.writable || state.busy || !state.body || !live(pending.signal))
        return;
      if (!draftValid()) return update({ issue: "draft" });
      if (
        change.type === "insert" &&
        options.draft.length + state.body.length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS
      ) {
        return update({ issue: "length" });
      }
      const { target, projectId, messageId, digest, revision } = row;
      const signal = cancel();
      const accessAtSave = accessState;
      update({ busy: true, issue: null });
      if (!live(signal)) return;
      const result = await runAtomCommand(
        registry,
        commands.writePersonalPrompt,
        {
          environmentId: target.environmentId,
          input: { sessionId: target.sessionId, projectId, messageId, digest, revision, change },
        },
        { signal, reportFailure: false },
      );
      if (!live(signal)) return;
      const recheckSource = state.editing && accessAtSave !== accessState;
      if (result._tag === "Failure") {
        if (denied(squashAtomCommandFailure(result))) return invalidate();
        update({ busy: false, issue: change.type === "insert" ? "preview" : "save" });
        if (recheckSource) await loadPreview(row, signal);
      } else if (result.value.unavailable) {
        invalidate();
      } else if (result.value.conflict) {
        if (recheckSource) {
          update({ busy: false });
          await loadPreview(row, signal);
        } else showConflict(row, result.value.conflict);
      } else if (change.type === "insert") {
        if (result.value.body !== state.body || !draftValid() || !insert?.(state.body)) {
          update({ busy: false, issue: "draft" });
        }
      } else retry();
    },
  };
}
