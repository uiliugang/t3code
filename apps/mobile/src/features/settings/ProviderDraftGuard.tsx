import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import * as Dialog from "../../components/ui/Dialog";
import { useUiTranslation } from "../../lib/useUiTranslation";

type Entry = { dirty: boolean; pending: boolean; discard: () => void };
type Guard = {
  register: (key: string, entry: Entry) => () => void;
  update: (key: string, entry: Entry) => void;
  run: (action: () => void, environmentId?: string, instanceId?: string) => void;
  protected: boolean;
};
const Context = createContext<Guard | null>(null);
const keyFor = (environmentId: string, instanceId: string) =>
  JSON.stringify([environmentId, instanceId]);

export function ProviderDraftGuard({ children }: { children: ReactNode }) {
  const t = useUiTranslation();
  const entries = useRef(new Map<string, Entry>());
  const confirming = useRef(false);
  const [protectedDraft, setProtectedDraft] = useState(false);
  const refresh = useCallback(
    () =>
      setProtectedDraft(
        [...entries.current.values()].some((entry) => entry.dirty || entry.pending),
      ),
    [],
  );
  const register = useCallback(
    (key: string, entry: Entry) => {
      entries.current.set(key, entry);
      refresh();
      return () => {
        entries.current.delete(key);
        refresh();
      };
    },
    [refresh],
  );
  const update = useCallback(
    (key: string, entry: Entry) => {
      entries.current.set(key, entry);
      refresh();
    },
    [refresh],
  );
  const run = (action: () => void, environmentId?: string, instanceId?: string) => {
    const selected = [...entries.current.entries()]
      .filter(([key]) => {
        const [env, instance] = JSON.parse(key) as [string, string];
        return (
          (!environmentId || env === environmentId) && (!instanceId || instance === instanceId)
        );
      })
      .map(([, entry]) => entry);
    if (confirming.current || selected.some((entry) => entry.pending)) return;
    const dirty = selected.filter((entry) => entry.dirty);
    if (!dirty.length) {
      action();
      return;
    }
    confirming.current = true;
    Dialog.confirm({
      title: t("Discard unsaved changes?"),
      cancelText: t("Keep editing"),
      confirmText: t("Discard changes"),
      destructive: true,
      onCancel: () => {
        if (!confirming.current) return;
        confirming.current = false;
      },
      onConfirm: () => {
        if (!confirming.current) return;
        confirming.current = false;
        const current = [...entries.current.entries()]
          .filter(([key]) => {
            const [env, instance] = JSON.parse(key) as [string, string];
            return (
              (!environmentId || env === environmentId) && (!instanceId || instance === instanceId)
            );
          })
          .map(([, entry]) => entry);
        if (current.some((entry) => entry.pending)) return;
        current.filter((entry) => entry.dirty).forEach((entry) => entry.discard());
        action();
      },
    });
  };
  return (
    <Context.Provider value={{ register, update, run, protected: protectedDraft }}>
      {children}
    </Context.Provider>
  );
}

export function useProviderDraftGuard() {
  return useContext(Context);
}
export function useRegisterProviderDraft(environmentId: string, instanceId: string, entry: Entry) {
  const guard = useContext(Context);
  const register = guard?.register;
  const update = guard?.update;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep the page registry in sync with this mounted editor.
  useEffect(
    () =>
      register?.(keyFor(environmentId, instanceId), {
        dirty: false,
        pending: false,
        discard: () => {},
      }),
    [register, environmentId, instanceId],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Publish current editor state and its latest discard callback.
  useEffect(() => {
    update?.(keyFor(environmentId, instanceId), entry);
  }, [update, environmentId, instanceId, entry]);
}
