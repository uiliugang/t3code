import { useNowMinute } from "../../hooks/useNowMinute";
import type { UsageSummaryInput } from "@t3tools/contracts";
import { customUsageWindow, makeWindow } from "@t3tools/shared/usageFormat";
import { useGT } from "gt-react";
import { CalendarDaysIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";

export function UsageDateRange({
  window,
  active,
  disabled,
  onApply,
}: {
  readonly window: UsageSummaryInput;
  readonly active: boolean;
  readonly disabled: boolean;
  readonly onApply: (window: UsageSummaryInput) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [start, setStart] = useState<string>(window.sinceDay);
  const [end, setEnd] = useState<string>(window.untilDay);
  const today = makeWindow(1, new Date(`${useNowMinute()}:00Z`)).untilDay;
  const range = customUsageWindow(start, end, today);
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) {
          setStart(window.sinceDay);
          setEnd(window.untilDay);
        }
        setOpen(next);
      }}
    >
      <PopoverTrigger
        render={<Button size="icon-sm" variant={active ? "secondary" : "ghost"} />}
        disabled={disabled}
        aria-label={gt`Custom date range`}
        title={gt`Custom date range`}
      >
        <CalendarDaysIcon aria-hidden />
      </PopoverTrigger>
      <PopoverPopup align="end" width="sm">
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (!range) return;
            onApply(range);
            setOpen(false);
          }}
        >
          <label className="grid gap-1 text-sm">
            {gt`Start date`}
            <Input
              nativeInput
              type="date"
              required
              max={today}
              value={start}
              onChange={(event) => setStart(event.target.value)}
            />
          </label>
          <label className="grid gap-1 text-sm">
            {gt`End date`}
            <Input
              nativeInput
              type="date"
              required
              min={start}
              max={today}
              value={end}
              onChange={(event) => setEnd(event.target.value)}
            />
          </label>
          <p
            className={range ? "text-xs text-muted-foreground" : "text-xs text-destructive"}
          >{gt`Select 1–90 days ending today or earlier.`}</p>
          <Button type="submit" disabled={!range || disabled}>{gt`Apply`}</Button>
        </form>
      </PopoverPopup>
    </Popover>
  );
}
