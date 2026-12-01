import { useUiTranslation } from "~/hooks/useUiTranslation";
import {
  isSecretReference,
  ProviderInstanceId,
  type EnvironmentId,
  type HttpUsageLimitSourceFormat,
  type SecretReference,
  type UnifiedSettings,
  type UsageLimitSourceConfig,
  type UsageLimitSourceId,
} from "@t3tools/contracts";
import { useId, useState } from "react";

import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import {
  DEFAULT_OPENAI_COSTS_URL,
  DEFAULT_OPENAI_MONTHLY_BUDGET_USD,
  parseCookieDomainsInput,
  parseMonthlyBudgetInput,
  sourceIdFromUrl,
} from "./AddUsageLimitSourceDialog.logic";
import { SecretSourceInput, useSecretSources } from "./SecretSourceInput";

const NO_PROVIDER_INSTANCE = "__none__";
/** Mirrors the server's SECRET_REDACTED marker for saved secrets sent to older clients. */
const REDACTED_SECRET_MARKER = "••••••";

/** Send the management key once to server secret storage; settings retain only a redaction marker. */
export function AddUsageLimitSourceDialog({
  open,
  onOpenChange,
  environmentId,
  environmentLabel,
  sources,
  kind = "cliproxy",
  editing,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly kind?: "cliproxy" | "http";
  readonly sources: UnifiedSettings["usageLimitSources"];
  readonly editing?: {
    readonly id: UsageLimitSourceId;
    readonly source: UsageLimitSourceConfig;
  };
}) {
  const t = useUiTranslation();
  const formId = useId();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const providerInstances = useEnvironmentSettings(
    environmentId,
    (settings) => settings?.providerInstances,
  );
  const effectiveKind = editing?.source.kind ?? kind;
  const http = effectiveKind === "http";
  const [format, setFormat] = useState<HttpUsageLimitSourceFormat>(
    editing?.source.format ?? "quota",
  );
  const [label, setLabel] = useState(editing?.source.label ?? "");
  const [url, setUrl] = useState(editing?.source.url ?? "");
  const [cookieDomainsText, setCookieDomainsText] = useState(
    editing?.source.cookieDomains?.join(", ") ?? "",
  );
  const [budgetText, setBudgetText] = useState(
    editing?.source.monthlyBudgetUsd !== undefined
      ? String(editing.source.monthlyBudgetUsd)
      : DEFAULT_OPENAI_MONTHLY_BUDGET_USD,
  );
  const [providerInstanceId, setProviderInstanceId] = useState<string>(
    editing?.source.providerInstanceId ?? NO_PROVIDER_INSTANCE,
  );
  const secretSources = useSecretSources(environmentId);
  const savedManagementKey = editing?.source.managementKey;
  const savedKeyIsReference =
    savedManagementKey !== undefined && isSecretReference(savedManagementKey);
  const savedKeyIsRedacted =
    typeof savedManagementKey === "string" && savedManagementKey === REDACTED_SECRET_MARKER;
  const savedKey = savedManagementKey !== undefined && (savedKeyIsReference || savedKeyIsRedacted);
  const initialKeyDraft: string | SecretReference = savedKeyIsReference ? savedManagementKey : "";
  const [keyDraft, setKeyDraft] = useState<string | SecretReference>(initialKeyDraft);
  const [keyValid, setKeyValid] = useState(true);
  const draftKey = typeof keyDraft === "string" ? keyDraft.trim() : keyDraft;
  // An untouched saved key keeps its reference or redaction marker, so saving never persists bullets.
  const managementKey: string | SecretReference =
    draftKey === "" && savedKey ? (savedManagementKey ?? "") : draftKey;
  const trimmedUrl = url.trim();
  const endpoint = URL.parse(trimmedUrl);
  const openAiCosts = http && format === "openaiCosts";
  const parsedBudget = parseMonthlyBudgetInput(budgetText);
  const httpEndpointValid =
    endpoint !== null &&
    /^https?:$/.test(endpoint.protocol) &&
    !endpoint.username &&
    !endpoint.password;
  const canSave =
    keyValid &&
    (openAiCosts
      ? httpEndpointValid && managementKey !== "" && parsedBudget !== null
      : http
        ? httpEndpointValid
        : trimmedUrl.length > 0 && managementKey !== "");

  const instanceOptions = Object.entries(providerInstances ?? {}).map(([id, config]) => ({
    id,
    label: config.displayName?.trim() || id,
  }));

  const reset = () => {
    setFormat(editing?.source.format ?? "quota");
    setLabel(editing?.source.label ?? "");
    setUrl(editing?.source.url ?? "");
    setCookieDomainsText(editing?.source.cookieDomains?.join(", ") ?? "");
    setBudgetText(
      editing?.source.monthlyBudgetUsd !== undefined
        ? String(editing.source.monthlyBudgetUsd)
        : DEFAULT_OPENAI_MONTHLY_BUDGET_USD,
    );
    setProviderInstanceId(editing?.source.providerInstanceId ?? NO_PROVIDER_INSTANCE);
    setKeyDraft(initialKeyDraft);
    setKeyValid(true);
  };

  const handleFormatChange = (next: HttpUsageLimitSourceFormat) => {
    setFormat(next);
    if (next === "openaiCosts") {
      if (!url.trim()) setUrl(DEFAULT_OPENAI_COSTS_URL);
      if (!budgetText.trim()) setBudgetText(DEFAULT_OPENAI_MONTHLY_BUDGET_USD);
    } else if (url.trim() === DEFAULT_OPENAI_COSTS_URL) {
      setUrl("");
    }
  };

  const save = () => {
    if (!canSave) return;
    const id = editing?.id ?? sourceIdFromUrl(trimmedUrl, sources, effectiveKind);
    const cookieDomains = parseCookieDomainsInput(cookieDomainsText);
    const nextConfig: UsageLimitSourceConfig = {
      kind: effectiveKind,
      ...(http && format === "openaiCosts" ? { format } : {}),
      ...(label.trim() ? { label: label.trim() } : {}),
      url: trimmedUrl,
      managementKey,
      ...(http && format === "quota" && cookieDomains.length > 0 ? { cookieDomains } : {}),
      ...(openAiCosts && parsedBudget !== null ? { monthlyBudgetUsd: parsedBudget } : {}),
      ...(openAiCosts && providerInstanceId !== NO_PROVIDER_INSTANCE
        ? { providerInstanceId: ProviderInstanceId.make(providerInstanceId) }
        : {}),
      enabled: editing?.source.enabled ?? true,
    };
    updateSettings({
      usageLimitSources: {
        [id]: nextConfig,
      },
    });
    reset();
    onOpenChange(false);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) reset();
        onOpenChange(next);
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {editing
              ? http
                ? t("Edit HTTP quota source")
                : t("Edit CLIProxyAPI hub")
              : http
                ? t("Add an HTTP quota source")
                : t("Add a CLIProxyAPI hub")}
          </DialogTitle>
          <DialogDescription>
            {http
              ? t("Read quotas from an endpoint on {environment}.", {
                  environment: environmentLabel,
                })
              : t(
                  "Show the quota of every Codex, Claude, and Grok account the hub pools, next to the providers on {environment}. The key stays on that server.",
                  { environment: environmentLabel },
                )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              save();
            }}
          >
            {http ? (
              <div className="grid gap-1.5">
                <Label htmlFor="usage-source-format">{t("Source type")}</Label>
                <Select
                  value={format}
                  modal={false}
                  onValueChange={(value) => {
                    if (value === "quota" || value === "openaiCosts") {
                      handleFormatChange(value);
                    }
                  }}
                >
                  <SelectTrigger id="usage-source-format" aria-label={t("Source type")}>
                    <SelectValue>
                      {format === "openaiCosts"
                        ? t("OpenAI Costs (Codex API)")
                        : t("HTTP quota endpoint")}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="quota">{t("HTTP quota endpoint")}</SelectItem>
                    <SelectItem value="openaiCosts">{t("OpenAI Costs (Codex API)")}</SelectItem>
                  </SelectPopup>
                </Select>
              </div>
            ) : null}
            <div className="grid gap-1.5">
              <Label htmlFor="usage-source-url">{http ? t("Endpoint URL") : t("Hub URL")}</Label>
              <Input
                id="usage-source-url"
                placeholder={
                  openAiCosts
                    ? DEFAULT_OPENAI_COSTS_URL
                    : http
                      ? "http://127.0.0.1:8082/v1/usage"
                      : "https://hub.example.ts.net:8318"
                }
                value={url}
                onChange={(event) => setUrl(event.target.value)}
                autoFocus
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="usage-source-key">
                {openAiCosts
                  ? t("Admin API key")
                  : http
                    ? t("Bearer token (optional)")
                    : t("Management key")}
              </Label>
              <SecretSourceInput
                id="usage-source-key"
                aria-label={
                  openAiCosts
                    ? t("Admin API key")
                    : http
                      ? t("Bearer token (optional)")
                      : t("Management key")
                }
                placeholder={openAiCosts ? "sk-admin-..." : undefined}
                configured={savedKey && keyDraft === ""}
                value={keyDraft}
                sources={secretSources}
                environmentId={environmentId}
                onChange={(event) => setKeyDraft(event.target.value)}
                onSecretChange={(secret) => setKeyDraft(secret ?? "")}
                onValidityChange={setKeyValid}
              />
            </div>
            {openAiCosts ? (
              <>
                <div className="grid gap-1.5">
                  <Label htmlFor="usage-source-budget">{t("Monthly budget (USD)")}</Label>
                  <Input
                    id="usage-source-budget"
                    type="number"
                    min="0"
                    step="any"
                    placeholder={DEFAULT_OPENAI_MONTHLY_BUDGET_USD}
                    value={budgetText}
                    onChange={(event) => setBudgetText(event.target.value)}
                  />
                </div>
                {instanceOptions.length > 0 ? (
                  <div className="grid gap-1.5">
                    <Label htmlFor="usage-source-instance">
                      {t("Provider instance (optional)")}
                    </Label>
                    <Select
                      value={providerInstanceId}
                      modal={false}
                      onValueChange={(value) => {
                        setProviderInstanceId(value ?? NO_PROVIDER_INSTANCE);
                      }}
                    >
                      <SelectTrigger
                        id="usage-source-instance"
                        aria-label={t("Provider instance (optional)")}
                      >
                        <SelectValue>
                          {providerInstanceId === NO_PROVIDER_INSTANCE
                            ? t("None")
                            : (instanceOptions.find((item) => item.id === providerInstanceId)
                                ?.label ?? providerInstanceId)}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        <SelectItem value={NO_PROVIDER_INSTANCE}>{t("None")}</SelectItem>
                        {instanceOptions.map((item) => (
                          <SelectItem key={item.id} value={item.id}>
                            {item.label}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </div>
                ) : null}
              </>
            ) : null}
            {http && format === "quota" ? (
              <div className="grid gap-1.5">
                <Label htmlFor="usage-source-cookie-domains">
                  {t("Browser cookie domains (optional)")}
                </Label>
                <Input
                  id="usage-source-cookie-domains"
                  placeholder={t("console.catpaw.sankuai.com, friday.sankuai.com")}
                  value={cookieDomainsText}
                  onChange={(event) => setCookieDomainsText(event.target.value)}
                />
                <p className="text-xs text-muted-foreground">
                  {t(
                    "Read matching cookies from T3's built-in browser on each request and pass them in X-Usage-Browser-Cookies.",
                  )}
                </p>
              </div>
            ) : null}
            <div className="grid gap-1.5">
              <Label htmlFor="usage-source-label">{t("Label (optional)")}</Label>
              <Input
                id="usage-source-label"
                placeholder={openAiCosts ? t("Codex API") : t("Defaults to the hub's host name")}
                value={label}
                onChange={(event) => setLabel(event.target.value)}
              />
            </div>
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button
            variant="outline"
            onClick={() => {
              reset();
              onOpenChange(false);
            }}
          >
            {t("Cancel")}
          </Button>
          <Button type="submit" form={formId} disabled={!canSave}>
            {editing ? t("Save") : http ? t("Add source") : t("Add hub")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
