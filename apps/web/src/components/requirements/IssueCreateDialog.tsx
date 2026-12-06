import { useAtomValue } from "@effect/atom-react";
import { dedupeIssueSources, isMeituanServiceEnabled, issueSourceKey } from "@t3tools/contracts";
import type {
  EnvironmentId,
  Issue,
  IssueProvider,
  IssueMetadataInput,
  IssueSource,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { useEffect, useRef, useState } from "react";
import { readMeituanCodeMis } from "@t3tools/client-runtime/source-control-clients";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { useAtomCommand } from "../../state/use-atom-command";
import { translateUi } from "@t3tools/shared/uiLocale";
import { useUiLanguage, useUiTranslation } from "../../hooks/useUiTranslation";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useStableCallback } from "~/hooks/useStableCallback";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { Label } from "../ui/label";
import {
  Dialog,
  DialogPopup,
  DialogTitle,
  DialogFooter,
  DialogHeader,
  DialogPanel,
} from "../ui/dialog";
import { IssueSelect } from "./IssueSelect";
import { Checkbox } from "../ui/checkbox";
import { SearchIcon } from "lucide-react";
import { DraftFillButton } from "./DraftFillButton";
import {
  defaultMeituanDevEndDate,
  formatWorkItemDraftBody,
  MEITUAN_DEV_END_DATE_FIELD,
  requirementTrackerLabel,
  type TrackerCreateTarget,
} from "@t3tools/client-runtime/work-item";
import { issueEnvironment } from "../../state/issues";

export function TrackerCreateDialog({
  environmentId,
  target,
  close,
  created,
}: {
  environmentId: EnvironmentId;
  target: TrackerCreateTarget;
  close: () => void;
  created: (key: string, title: string, url: string) => void;
}) {
  const t = useUiTranslation();
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const allowed = useAtomValue(issueEnvironment.create.permissionAtom(environmentId));
  const create = useAtomCommand(issueEnvironment.create);
  async function submit() {
    if (busy || !allowed || !title.trim()) return;
    setBusy(true);
    const { provider: _provider, ...scope } = target;
    const result = await create({
      environmentId,
      input: { ...scope, title: title.trim(), body, labels: [], assignees: [] },
    });
    setBusy(false);
    if (result._tag === "Success") created(result.value.key, title.trim(), result.value.url);
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogPopup>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {t("New issue")} · {requirementTrackerLabel[target.provider]} · {target.scope}
            </DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <Label>
              {t("Title")}
              <Input
                value={title}
                maxLength={1024}
                required
                onChange={(event) => setTitle(event.target.value)}
              />
            </Label>
            <Label>
              {t("Description")}
              <Textarea
                value={body}
                maxLength={65536}
                onChange={(event) => setBody(event.target.value)}
              />
            </Label>
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={close}>
              {t("Cancel")}
            </Button>
            <Button type="submit" disabled={!allowed || busy || !title.trim()}>
              {t(busy ? "Creating..." : "Create issue")}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

export function IssueCreateDialog({
  environmentId,
  provider: initialProvider,
  projects,
  initialProjectId,
  threadId,
  autoFillFromThread = false,
  lockProject = false,
  close,
  created,
}: {
  environmentId: EnvironmentId;
  provider: IssueProvider;
  projects: ReadonlyArray<{ id: ProjectId; title: string }>;
  initialProjectId?: ProjectId;
  threadId?: ThreadId;
  autoFillFromThread?: boolean;
  lockProject?: boolean;
  close: () => void;
  created: (issue: Issue, target: IssueSource & { readonly projectId: ProjectId }) => void;
}) {
  const t = useUiTranslation();
  const uiLanguage = useUiLanguage();
  const [projectId, setProjectId] = useState(initialProjectId ?? projects[0]?.id);
  const [selectedSourceKey, setSelectedSourceKey] = useState("");
  const sourceQuery = useEnvironmentQuery(
    projectId
      ? sourceControlEnvironment.issueSources({ environmentId, input: { projectIds: [projectId] } })
      : null,
  );
  const [selectedProvider, setProvider] = useState<IssueProvider | null>(null);
  const meituanEnabled = useEnvironmentSettings(environmentId, (settings) =>
    isMeituanServiceEnabled(settings, "requirements"),
  );
  const meituanHostSettings = useEnvironmentSettings(
    environmentId,
    (settings) => settings.sourceControlHosts.meituan,
  );
  const savedMis =
    meituanHostSettings && typeof meituanHostSettings === "object"
      ? readMeituanCodeMis(meituanHostSettings)
      : "";
  const defaultDevEndDate = defaultMeituanDevEndDate();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canGenerateDraft = useAtomValue(
    serverEnvironment.generateWorkItemDraft.permissionAtom(environmentId),
  );
  const generateDraft = useAtomCommand(serverEnvironment.generateWorkItemDraft, {
    reportFailure: false,
  });
  const sources =
    sourceQuery.data?.[0]?.sources.filter(
      (source) => source.provider !== "meituan" || meituanEnabled,
    ) ?? [];
  const availableProviders = [...new Set(sources.map((source) => source.provider))];
  const platformSelected =
    availableProviders.length === 1 ||
    (selectedProvider !== null && availableProviders.includes(selectedProvider));
  const provider =
    availableProviders.length === 1
      ? availableProviders[0]!
      : (selectedProvider ?? initialProvider);
  const destinations = dedupeIssueSources(sources.filter((source) => source.provider === provider));
  const destination = selectedSourceKey
    ? destinations.find((source) => issueSourceKey(source) === selectedSourceKey)
    : destinations.length === 1
      ? destinations[0]
      : undefined;
  const destinationLabel = provider === "github" ? t("GitHub repository") : t("MEP space ID");
  const [type, setType] = useState<(typeof IssueMetadataInput.Type)["type"]>("REQUIREMENT");
  const [subtype, setSubtype] = useState("");
  const [subtypeTouched, setSubtypeTouched] = useState(false);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [assignee, setAssignee] = useState("");
  const [assigneeTouched, setAssigneeTouched] = useState(false);
  const [personSearch, setPersonSearch] = useState("");
  const [personQuery, setPersonQuery] = useState("");
  const [fields, setFields] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [settledAutoFillKey, setSettledAutoFillKey] = useState<string | null>(null);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<
    ReadonlyArray<{ variable: string; message: string }>
  >([]);
  const [uncertain, setUncertain] = useState(false);
  const userEditedRef = useRef(false);
  const canCreate = useAtomValue(
    sourceControlEnvironment.createIssue.permissionAtom(environmentId),
  );
  const command = useAtomCommand(sourceControlEnvironment.createIssue, { reportFailure: false });
  const baseMetadata = useEnvironmentQuery(
    projectId && destination && platformSelected
      ? sourceControlEnvironment.issueMetadata({
          environmentId,
          input: { projectId, ...destination, type, subtype, query: personQuery },
        })
      : null,
  );
  const effectiveSubtype =
    subtypeTouched || subtype
      ? subtype
      : baseMetadata.data?.subtypes.length === 1
        ? baseMetadata.data.subtypes[0]!.value
        : "";
  const autoSubtypeMetadata = useEnvironmentQuery(
    projectId && destination && platformSelected && effectiveSubtype && effectiveSubtype !== subtype
      ? sourceControlEnvironment.issueMetadata({
          environmentId,
          input: { projectId, ...destination, type, subtype: effectiveSubtype, query: personQuery },
        })
      : null,
  );
  const metadata =
    effectiveSubtype && effectiveSubtype !== subtype ? autoSubtypeMetadata : baseMetadata;
  const subtypes = baseMetadata.data?.subtypes ?? [];
  const effectiveAssignee =
    assigneeTouched || assignee ? assignee : provider === "meituan" && savedMis ? savedMis : "";
  const fieldValue = (variable: string) =>
    variable in fields
      ? (fields[variable] ?? "")
      : provider === "meituan" && variable === MEITUAN_DEV_END_DATE_FIELD
        ? (defaultDevEndDate ?? "")
        : "";
  const people = useEnvironmentQuery(
    projectId && destination && platformSelected
      ? sourceControlEnvironment.issuePeople({
          environmentId,
          input: { projectId, ...destination, query: personQuery },
        })
      : null,
  );
  const peopleOptions =
    effectiveAssignee && !(people.data ?? []).some((option) => option.value === effectiveAssignee)
      ? [{ value: effectiveAssignee, label: effectiveAssignee }, ...(people.data ?? [])]
      : (people.data ?? []);
  const autoFillKey =
    autoFillFromThread &&
    threadId !== undefined &&
    projectId !== undefined &&
    config?.workItemDraftGeneration === true &&
    canGenerateDraft
      ? `${environmentId}:${projectId}:${threadId}`
      : null;
  const isGenerating = generating || (autoFillKey !== null && settledAutoFillKey !== autoFillKey);
  const runAutoFill = useStableCallback((isCancelled: () => boolean) => {
    if (!autoFillKey || !threadId || !projectId) return;
    void generateDraft({ environmentId, input: { projectId, threadId } }).then((result) => {
      if (isCancelled()) return;
      setSettledAutoFillKey(autoFillKey);
      const translate = translateUi.bind(null, uiLanguage);
      if (result._tag === "Success") {
        setDraftError(null);
        if (!userEditedRef.current) {
          setTitle(result.value.title);
          setBody(formatWorkItemDraftBody(result.value, translate));
        }
      } else {
        const failure = squashAtomCommandFailure(result);
        setDraftError(
          failure instanceof Error
            ? translate(failure.message)
            : translate("Could not generate a draft. Try again or fill in the fields manually."),
        );
      }
    });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches the initial AI draft from the server when opening from a thread
  useEffect(() => {
    if (!autoFillKey || !threadId || !projectId) return;
    let cancelled = false;
    runAutoFill(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [autoFillKey, projectId, runAutoFill, threadId]);
  const submit = async () => {
    if (!projectId || !destination || !title.trim() || !platformSelected) return;
    setBusy(true);
    setError(null);
    setFieldErrors([]);
    const resolvedFields: Record<string, string> = { ...fields };
    if (
      provider === "meituan" &&
      !(MEITUAN_DEV_END_DATE_FIELD in resolvedFields) &&
      defaultDevEndDate &&
      metadata.data?.fields.some((field) => field.variable === MEITUAN_DEV_END_DATE_FIELD)
    ) {
      resolvedFields[MEITUAN_DEV_END_DATE_FIELD] = defaultDevEndDate;
    }
    const result = await command({
      environmentId,
      input: {
        projectId,
        ...destination,
        type,
        subtype: effectiveSubtype,
        title,
        body,
        assignees: effectiveAssignee ? [effectiveAssignee] : [],
        fields: resolvedFields,
      },
    });
    setBusy(false);
    if (result._tag === "Success") created(result.value, { projectId, ...destination });
    else {
      const failure = squashAtomCommandFailure(result);
      setError(failure instanceof Error ? t(failure.message) : t("Could not create issue."));
      if (
        failure &&
        typeof failure === "object" &&
        "_tag" in failure &&
        failure._tag === "IssueError" &&
        "fields" in failure &&
        Array.isArray(failure.fields)
      )
        setFieldErrors(failure.fields);
      if (
        failure &&
        typeof failure === "object" &&
        "reason" in failure &&
        failure.reason === "outcome-unknown"
      )
        setUncertain(true);
    }
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogPopup>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
          className="flex max-h-[calc(100dvh-6rem)] min-h-0 flex-col"
        >
          <DialogHeader>
            <DialogTitle>{t("New issue")}</DialogTitle>
            <div className="text-xs text-muted-foreground">
              {provider === "meituan" ? t("MEP ONES") : t("GitHub Issues")}
            </div>
          </DialogHeader>
          <DialogPanel>
            <div className="flex items-center justify-between gap-2">
              {isGenerating ? (
                <p role="status" className="text-xs text-muted-foreground">
                  {t("Generating draft...")}
                </p>
              ) : draftError ? (
                <p role="status" className="text-xs text-muted-foreground">
                  {draftError}
                </p>
              ) : (
                <span />
              )}
              <DraftFillButton
                environmentId={environmentId}
                projectId={projectId}
                threadId={threadId}
                disabled={busy || uncertain || isGenerating}
                context={[title, body].filter(Boolean).join("\n\n")}
                onBusyChange={setGenerating}
                onError={setDraftError}
                onDraft={(draft) => {
                  userEditedRef.current = true;
                  setDraftError(null);
                  setTitle(draft.title);
                  setBody(formatWorkItemDraftBody(draft, t));
                }}
              />
            </div>
            <fieldset disabled={busy} className="contents">
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                {!(lockProject && projects.length <= 1) ? (
                  <div className="space-y-1.5">
                    <Label>{t("Project")}</Label>
                    <IssueSelect
                      label={t("Project")}
                      value={projectId ?? ""}
                      options={projects.map((project) => ({
                        value: project.id,
                        label: project.title,
                      }))}
                      onChange={(value) => {
                        setProjectId(value as ProjectId);
                        setProvider(null);
                        setSelectedSourceKey("");
                        setAssignee("");
                        setAssigneeTouched(false);
                        setPersonSearch("");
                        setPersonQuery("");
                        setSubtype("");
                        setSubtypeTouched(false);
                        setFields({});
                      }}
                      disabled={busy || lockProject}
                    />
                  </div>
                ) : null}
                {availableProviders.length > 1 ? (
                  <div className="space-y-1.5">
                    <Label>{t("Issue source")}</Label>
                    <IssueSelect
                      label={t("Issue source")}
                      value={selectedProvider ?? ""}
                      options={[
                        { value: "", label: t("Choose platform") },
                        ...availableProviders.map((value) => ({
                          value,
                          label: value === "github" ? t("GitHub Issues") : t("MEP ONES"),
                        })),
                      ]}
                      onChange={(value) => {
                        setProvider(value === "github" || value === "meituan" ? value : null);
                        setAssignee("");
                        setAssigneeTouched(false);
                        setPersonSearch("");
                        setPersonQuery("");
                        setSelectedSourceKey("");
                        setSubtype("");
                        setSubtypeTouched(false);
                        setFields({});
                      }}
                      disabled={busy}
                    />
                  </div>
                ) : null}
                {destinations.length > 1 || (destinations.length === 1 && !destination) ? (
                  <div className="space-y-1.5">
                    <Label>{destinationLabel}</Label>
                    <IssueSelect
                      label={destinationLabel}
                      value={destination ? issueSourceKey(destination) : ""}
                      options={destinations.map((source) => ({
                        value: issueSourceKey(source),
                        label:
                          source.provider === "github"
                            ? `${source.host}/${source.scope}`
                            : source.scope,
                      }))}
                      onChange={(value) => {
                        setSelectedSourceKey(value);
                        setAssignee("");
                        setAssigneeTouched(false);
                        setPersonSearch("");
                        setPersonQuery("");
                        setSubtype("");
                        setSubtypeTouched(false);
                        setFields({});
                      }}
                      disabled={busy}
                    />
                  </div>
                ) : null}
                {provider === "meituan" ? (
                  <div className="space-y-1.5">
                    <Label>{t("Work item type")}</Label>
                    <IssueSelect
                      label={t("Work item type")}
                      value={type}
                      options={[
                        { value: "REQUIREMENT", label: t("Requirement") },
                        { value: "DEVTASK", label: t("Task") },
                        { value: "DEFECT", label: t("Defect") },
                      ]}
                      onChange={(value) => {
                        setType(value as typeof type);
                        setSubtype("");
                        setSubtypeTouched(false);
                        setFields({});
                      }}
                      disabled={busy}
                    />
                  </div>
                ) : null}
              </div>
              {provider === "meituan" ? (
                <IssueSelect
                  label={t("Subtype")}
                  value={effectiveSubtype}
                  options={[{ value: "", label: t("Select subtype") }, ...subtypes]}
                  onChange={(value) => {
                    setSubtype(value);
                    setSubtypeTouched(true);
                    setFields({});
                  }}
                  disabled={busy}
                />
              ) : null}
              <div className="space-y-1.5">
                <Label htmlFor="issue-title">{t("Title")} *</Label>
                <Input
                  id="issue-title"
                  value={title}
                  onChange={(event) => {
                    userEditedRef.current = true;
                    setTitle(event.target.value);
                  }}
                  required
                  maxLength={256}
                  disabled={busy}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="issue-body">{t("Description")}</Label>
                <Textarea
                  id="issue-body"
                  value={body}
                  onChange={(event) => {
                    userEditedRef.current = true;
                    setBody(event.target.value);
                  }}
                  rows={5}
                  disabled={busy}
                />
              </div>
              <div className="flex items-center gap-2">
                <Input
                  aria-label={t("Search people")}
                  placeholder={t("Search people")}
                  value={personSearch}
                  onChange={(event) => setPersonSearch(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      setPersonQuery(personSearch);
                    }
                  }}
                  disabled={busy}
                />
                <Button
                  type="button"
                  size="icon-sm"
                  variant="outline"
                  aria-label={t("Search people")}
                  onClick={() => setPersonQuery(personSearch)}
                  disabled={busy}
                >
                  <SearchIcon />
                </Button>
              </div>
              {!metadata.data?.fields.some((field) => field.variable === "assigned") ? (
                <IssueSelect
                  label={t("Assignee")}
                  value={effectiveAssignee}
                  options={[{ value: "", label: t("Unassigned") }, ...peopleOptions]}
                  onChange={(value) => {
                    setAssignee(value);
                    setAssigneeTouched(true);
                  }}
                  disabled={busy}
                />
              ) : null}
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                {metadata.data?.fields.map((field) => {
                  const value = fieldValue(field.variable);
                  return (
                    <div key={field.variable} className="space-y-1.5">
                      <Label htmlFor={`issue-field-${field.variable}`}>
                        {field.label}
                        {field.required ? " *" : ""}
                      </Label>
                      {field.options.length ? (
                        field.multiple ? (
                          <div className="max-h-36 space-y-2 overflow-auto">
                            {field.options.map((option) => (
                              <label key={option.value} className="flex items-center gap-2 text-sm">
                                <Checkbox
                                  disabled={busy}
                                  checked={value.split(",").includes(option.value)}
                                  onCheckedChange={(checked) => {
                                    const selected = value
                                      .split(",")
                                      .filter(Boolean)
                                      .filter((entry) => entry !== option.value);
                                    setFields({
                                      ...fields,
                                      [field.variable]: [
                                        ...selected,
                                        ...(checked ? [option.value] : []),
                                      ].join(","),
                                    });
                                  }}
                                />
                                {option.label}
                              </label>
                            ))}
                          </div>
                        ) : (
                          <IssueSelect
                            label={field.label}
                            value={value}
                            options={[{ value: "", label: t("Select...") }, ...field.options]}
                            onChange={(nextValue) =>
                              setFields({ ...fields, [field.variable]: nextValue })
                            }
                            disabled={busy}
                          />
                        )
                      ) : (
                        <Input
                          id={`issue-field-${field.variable}`}
                          value={value}
                          onChange={(event) =>
                            setFields({ ...fields, [field.variable]: event.target.value })
                          }
                          type={field.type === "date" ? "date" : "text"}
                          required={field.required}
                          placeholder={field.type === "person" ? t("MIS ID") : undefined}
                          disabled={busy}
                        />
                      )}
                    </div>
                  );
                })}
              </div>
              {metadata.error || error ? (
                <p role="alert" className="text-sm text-destructive">
                  {error ?? metadata.error}
                </p>
              ) : null}
              {fieldErrors.length ? (
                <ul className="text-sm text-destructive">
                  {fieldErrors.map((field) => (
                    <li key={field.variable}>{field.message}</li>
                  ))}
                </ul>
              ) : null}
            </fieldset>
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={close} disabled={busy}>
              {t("Cancel")}
            </Button>
            <Button
              type="submit"
              disabled={
                !canCreate ||
                !platformSelected ||
                busy ||
                uncertain ||
                !title.trim() ||
                !projectId ||
                !destination ||
                metadata.isPending ||
                Boolean(metadata.error) ||
                metadata.data?.fields.some(
                  (field) => field.required && !fieldValue(field.variable).trim(),
                ) ||
                (provider === "meituan" && !effectiveSubtype)
              }
            >
              {t(busy ? "Creating..." : "Create issue")}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
