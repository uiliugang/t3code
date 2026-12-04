import {
  scopedProjectKey,
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { translateUi } from "@t3tools/shared/uiLocale";

import { getClientSettings } from "../hooks/useSettings";
import { useUiTranslation } from "../hooks/useUiTranslation";
import { privacyAliasCode } from "./privacyAliases";
import { usePrivacyModeEnabled } from "./privacyMode";

export type PrivacyTranslator = (
  message: string,
  values?: Readonly<Record<string, string | number>>,
) => string;

/** Only reached outside React; components pass the language-reactive `t` from `useUiTranslation`. */
const translate: PrivacyTranslator = (message, values) =>
  translateUi(getClientSettings().uiLanguage, message, values);

/** A thread summary or a `ScopedThreadRef`; both identify the same thread. */
export type ThreadIdentity =
  | { readonly environmentId: EnvironmentId; readonly id: ThreadId }
  | { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

export interface ProjectIdentity {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}

function threadIdOf(thread: ThreadIdentity): ThreadId {
  return "id" in thread ? thread.id : thread.threadId;
}

function privacyThreadKey(thread: ThreadIdentity): string {
  return scopedThreadKey(scopeThreadRef(thread.environmentId, threadIdOf(thread)));
}

function privacyProjectKey(project: ProjectIdentity): string {
  return scopedProjectKey(scopeProjectRef(project.environmentId, project.projectId));
}

/** A stable, opaque display name for a thread, derived from its id so it never carries the title. */
export function privacyThreadAlias(
  thread: ThreadIdentity,
  t: PrivacyTranslator = translate,
): string {
  return t("Session {code}", { code: privacyAliasCode(privacyThreadKey(thread)) });
}

/** A stable, opaque display name for a project group, derived from its scoped key. */
function privacyProjectAlias(project: ProjectIdentity, t: PrivacyTranslator = translate): string {
  return privacyProjectAliasByKey(privacyProjectKey(project), t);
}

function privacyProjectAliasByKey(projectKey: string, t: PrivacyTranslator = translate): string {
  return t("Project {code}", { code: privacyAliasCode(projectKey) });
}

/**
 * Display-only redaction for the privacy window. It never mutates thread or project data,
 * search indexes or settings; callers keep using the real values and only swap what renders.
 */
export function usePrivacyDisplay() {
  const enabled = usePrivacyModeEnabled();
  const t = useUiTranslation();
  const hidden = t("Hidden in privacy mode");
  return {
    enabled,
    hidden,
    threadTitle: (thread: ThreadIdentity, title: string) =>
      enabled ? privacyThreadAlias(thread, t) : title,
    projectName: (project: ProjectIdentity, name: string) =>
      enabled ? privacyProjectAlias(project, t) : name,
    projectNameByKey: (projectKey: string, name: string) =>
      enabled ? privacyProjectAliasByKey(projectKey, t) : name,
    text: (text: string) => (enabled ? hidden : text),
  };
}
