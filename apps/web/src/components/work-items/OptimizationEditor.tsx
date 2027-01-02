import type { VerificationOptimizationSpec } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { WorkItemSelect } from "./WorkItemAgent";

export function OptimizationEditor({
  checks,
  value,
  disabled,
  onChange,
}: {
  checks: ReadonlyArray<{ id: string; name: string }>;
  value: VerificationOptimizationSpec | undefined;
  disabled: boolean;
  onChange: (value: VerificationOptimizationSpec | undefined) => void;
}) {
  const gt = useGT();
  const extractor = value?.extractor;
  return (
    <div className="space-y-2" data-privacy="message">
      <label className="flex items-center gap-2 font-medium">
        <Checkbox
          checked={!!value}
          disabled={disabled}
          onCheckedChange={(checked) =>
            onChange(
              checked
                ? {
                    metricCheckId: checks[0]!.id,
                    direction: "minimize",
                    extractor: { type: "json_path", path: "" },
                  }
                : undefined,
            )
          }
        />
        {gt`Optimize a metric`}
      </label>
      {value && extractor ? (
        <>
          <p className="text-muted-foreground">{gt`The host measures the baseline first. Only improvements that pass every check are kept. Other attempts are rolled back in the isolated worktree.`}</p>
          <div className="grid gap-2 sm:grid-cols-2">
            <div className="grid min-w-0 gap-1">
              {gt`Metric check`}
              <WorkItemSelect
                label={gt`Metric check`}
                disabled={disabled}
                value={value.metricCheckId}
                options={checks.map(({ id, name }) => ({ value: id, label: name || id }))}
                onChange={(metricCheckId) => onChange({ ...value, metricCheckId })}
              />
            </div>
            <div className="grid min-w-0 gap-1">
              {gt`Direction`}
              <WorkItemSelect
                label={gt`Direction`}
                disabled={disabled}
                value={value.direction}
                options={[
                  { value: "minimize", label: gt`Minimize` },
                  { value: "maximize", label: gt`Maximize` },
                ]}
                onChange={(direction) =>
                  onChange({
                    ...value,
                    direction: direction === "minimize" ? "minimize" : "maximize",
                  })
                }
              />
            </div>
            <div className="grid min-w-0 gap-1">
              {gt`Read metric from`}
              <WorkItemSelect
                label={gt`Read metric from`}
                disabled={disabled}
                value={extractor.type}
                options={[
                  { value: "json_path", label: gt`JSON path` },
                  { value: "regex", label: gt`Regular expression` },
                ]}
                onChange={(type) =>
                  onChange({
                    ...value,
                    extractor:
                      type === "regex"
                        ? { type, pattern: "", group: 1 }
                        : { type: "json_path", path: "" },
                  })
                }
              />
            </div>
            {extractor.type === "json_path" ? (
              <label className="grid gap-1">
                {gt`JSON path`}
                <Input
                  size="sm"
                  maxLength={512}
                  placeholder="metrics.p95Ms"
                  value={extractor.path}
                  onChange={(e) =>
                    onChange({ ...value, extractor: { ...extractor, path: e.target.value } })
                  }
                />
              </label>
            ) : (
              <div className="flex gap-2">
                <label className="grid min-w-0 flex-1 gap-1">
                  {gt`Pattern`}
                  <Input
                    size="sm"
                    maxLength={200}
                    value={extractor.pattern}
                    onChange={(e) =>
                      onChange({ ...value, extractor: { ...extractor, pattern: e.target.value } })
                    }
                  />
                </label>
                <label className="grid w-20 gap-1">
                  {gt`Group`}
                  <Input
                    size="sm"
                    type="number"
                    min={1}
                    max={5}
                    value={extractor.group || ""}
                    onChange={(e) =>
                      onChange({
                        ...value,
                        extractor: { ...extractor, group: Number(e.target.value) },
                      })
                    }
                  />
                </label>
              </div>
            )}
            {(["targetValue", "minImprovementDelta"] as const).map((key) => (
              <label key={key} className="grid gap-1">
                {key === "targetValue" ? gt`Target (optional)` : gt`Minimum improvement (optional)`}
                <Input
                  size="sm"
                  type="number"
                  step="any"
                  min={key === "minImprovementDelta" ? 0 : undefined}
                  value={value[key] ?? ""}
                  onChange={(e) => {
                    const next = { ...value };
                    if (e.target.value === "") delete next[key];
                    else next[key] = Number(e.target.value);
                    onChange(next);
                  }}
                />
              </label>
            ))}
          </div>
        </>
      ) : null}
    </div>
  );
}
