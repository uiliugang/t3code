import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type { ReactElement, ReactNode } from "react";
import { cn } from "../../lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";

export function SidebarShortcut({
  id,
  label,
  children,
  onClick,
  onIntent,
  current,
  renderButton,
}: {
  id: string;
  label: string;
  children: ReactNode;
  onClick?: () => void;
  onIntent?: () => void;
  current?: boolean;
  renderButton?: (button: ReactElement) => ReactElement;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id });
  const button = (
    <SidebarMenuButton
      ref={setActivatorNodeRef}
      {...attributes}
      {...listeners}
      aria-label={label}
      aria-current={current ? "page" : undefined}
      isActive={current === true}
      onClick={onClick}
      onPointerEnter={onIntent}
      onFocus={onIntent}
      size="icon"
    >
      {children}
    </SidebarMenuButton>
  );
  return (
    <SidebarMenuItem
      ref={setNodeRef}
      data-shortcut={id}
      className={cn("shrink-0 touch-none select-none", isDragging && "z-10")}
      style={{ transform: CSS.Translate.toString(transform), transition }}
    >
      <div className={cn("rounded-md", isDragging && "bg-background shadow-sm")}>
        <SharedTooltipTrigger
          render={renderButton ? renderButton(button) : button}
          label={label}
          side="top"
        />
      </div>
    </SidebarMenuItem>
  );
}
