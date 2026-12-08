import type { ReactNode } from "react";
import { Link, type LinkOptions } from "@tanstack/react-router";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { ArrowUpRight, CheckCircle2, Info, type LucideIcon } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";

// ---------- Attention Queue ----------

export type AttentionItem = {
  id: string;
  severity: "critical" | "warning" | "info";
  icon: LucideIcon;
  title: string;
  meta: string;
  actionLabel: string;
  actionTo: string;
};

const stripeBySeverity: Record<AttentionItem["severity"], string> = {
  critical: "bg-destructive",
  warning: "bg-warning",
  info: "bg-primary",
};

const iconBadgeBySeverity: Record<AttentionItem["severity"], string> = {
  critical: "bg-destructive/10 text-destructive",
  warning: "bg-warning/15 text-warning",
  info: "bg-primary/10 text-primary",
};

export function AttentionQueue({ items }: { items: AttentionItem[] }) {
  if (items.length === 0) {
    return (
      <Card className="flex items-center gap-3 rounded-xl p-4 shadow-sm text-muted-foreground">
        <CheckCircle2 className="h-5 w-5" />
        <span className="text-sm">Nothing needs attention right now.</span>
      </Card>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      {items.map((item) => {
        const Icon = item.icon;
        return (
          <Card
            key={item.id}
            // overflow-hidden keeps the left accent stripe flush with the rounded corners
            className="flex items-start gap-3 overflow-hidden rounded-xl p-0 shadow-sm sm:items-center"
          >
            <span className={cn("h-full w-1 self-stretch", stripeBySeverity[item.severity])} />
            <span
              className={cn(
                "flex h-8 w-8 shrink-0 items-center justify-center rounded-md",
                iconBadgeBySeverity[item.severity],
              )}
            >
              <Icon className="h-4 w-4" />
            </span>
            <span className="min-w-0 flex-1 py-2.5">
              <span className="block text-sm font-medium sm:truncate">{item.title}</span>
              <span className="block text-xs text-muted-foreground sm:truncate">{item.meta}</span>
            </span>
            <span className="shrink-0 pr-3">
              <Button
                asChild
                size="sm"
                variant={item.severity === "critical" ? "destructive" : "outline"}
                className="rounded-full"
              >
                <Link to={item.actionTo}>{item.actionLabel}</Link>
              </Button>
            </span>
          </Card>
        );
      })}
    </div>
  );
}

// ---------- Pulse Strip ----------

export type PulseMetric = {
  label: string;
  value: string;
  onClick?: () => void;
  link?: Pick<LinkOptions, "to" | "params" | "search" | "hash">;
  deltaDirection?: "up" | "down" | "flat";
  deltaText?: string;
  note?: string;
};

const deltaColorByDirection: Record<NonNullable<PulseMetric["deltaDirection"]>, string> = {
  up: "text-success",
  down: "text-destructive",
  flat: "text-muted-foreground",
};

const deltaArrowByDirection: Record<NonNullable<PulseMetric["deltaDirection"]>, string> = {
  up: "↑",
  down: "↓",
  flat: "–",
};

export function DashboardInfo({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={label}
          className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Info className="h-4 w-4" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        className="max-w-[calc(100vw-2rem)] text-xs leading-relaxed"
        side="bottom"
        align="end"
      >
        {children}
      </PopoverContent>
    </Popover>
  );
}

export function PulseStrip({
  metrics,
  compact = false,
}: {
  metrics: PulseMetric[];
  compact?: boolean;
}) {
  const desktopColumns =
    metrics.length === 7
      ? "xl:grid-cols-7"
      : metrics.length >= 8
        ? "xl:grid-cols-4"
        : metrics.length === 4
          ? "xl:grid-cols-4"
          : "xl:grid-cols-3";

  return (
    <div className={cn("grid grid-cols-2 gap-3 sm:gap-4", desktopColumns)}>
      {metrics.map((metric, index) => {
        const content = (
          <>
            <div className="flex items-center justify-between gap-1">
              <p className="text-xs font-medium text-muted-foreground">{metric.label}</p>
              {!metric.onClick && !metric.link && compact && metric.note ? (
                <DashboardInfo label={`About ${metric.label}`}>{metric.note}</DashboardInfo>
              ) : null}
            </div>
            <div className="mt-1 flex items-baseline gap-1.5">
              <span className="text-2xl font-semibold tracking-tight tabular-nums">
                {metric.value}
              </span>
              {metric.deltaDirection ? (
                <span
                  className={cn(
                    "text-xs font-medium",
                    deltaColorByDirection[metric.deltaDirection],
                  )}
                >
                  {deltaArrowByDirection[metric.deltaDirection]} {metric.deltaText}
                </span>
              ) : null}
            </div>
            {metric.note && !compact ? (
              <p className="mt-2 text-xs leading-relaxed text-muted-foreground">{metric.note}</p>
            ) : null}
            {metric.onClick && (
              <span className="mt-3 inline-flex items-center gap-1 text-xs font-semibold text-primary">
                {metric.label === "Pending across company" ? "View request groups" : "View people"}
                <ArrowUpRight className="size-3.5" aria-hidden="true" />
              </span>
            )}
          </>
        );
        if (metric.link) {
          return (
            <div
              key={metric.label}
              className={cn(
                "via-metric-card group relative isolate rounded-xl border border-border/70 bg-card p-5 text-left transition-[border-color,box-shadow] hover:border-primary hover:shadow-md has-[a:focus-visible]:ring-2 has-[a:focus-visible]:ring-primary sm:p-6",
                index % 2 === 0 ? "via-metric-card-blue" : "via-metric-card-green",
              )}
            >
              <div className={compact && metric.note ? "pr-8" : undefined}>{content}</div>
              <Link
                {...metric.link}
                className="absolute inset-0 rounded-xl focus-visible:outline-none"
                aria-label={`View ${metric.label.toLowerCase()}: ${metric.value}`}
              >
                <ArrowUpRight
                  className="absolute bottom-4 right-5 size-4 text-primary sm:right-6"
                  aria-hidden="true"
                />
              </Link>
              {compact && metric.note && (
                <div className="absolute right-4 top-3 sm:right-5 sm:top-4">
                  <DashboardInfo label={`About ${metric.label}`}>{metric.note}</DashboardInfo>
                </div>
              )}
            </div>
          );
        }
        return metric.onClick ? (
          <button
            key={index}
            type="button"
            onClick={metric.onClick}
            aria-label={`View ${metric.label.toLowerCase()}: ${metric.value}`}
            title={metric.note}
            className={cn(
              "via-metric-card relative overflow-hidden rounded-xl border border-border/70 bg-card p-5 text-left transition-[border-color,transform,box-shadow] hover:-translate-y-0.5 hover:border-primary hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary sm:p-6",
              index % 2 === 0 ? "via-metric-card-blue" : "via-metric-card-green",
            )}
          >
            {content}
          </button>
        ) : (
          <div
            key={index}
            className={cn(
              "via-metric-card relative overflow-hidden rounded-xl border border-border/70 bg-card p-5 sm:p-6",
              index % 2 === 0 ? "via-metric-card-blue" : "via-metric-card-green",
            )}
          >
            {content}
          </div>
        );
      })}
    </div>
  );
}

// ---------- Dashboard Panel ----------

export function DashboardPanel({
  title,
  description,
  viewAllLabel,
  viewAllTo,
  className,
  children,
}: {
  title: string;
  description?: string;
  viewAllLabel?: string;
  viewAllTo?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Card className={cn("rounded-xl p-4 shadow-sm", className)}>
      <div className="flex items-start justify-between gap-4">
        <div>
          <h3 className="text-sm font-bold">{title}</h3>
          {description ? (
            <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>
          ) : null}
        </div>
        {viewAllLabel && viewAllTo ? (
          <Link to={viewAllTo} className="text-xs font-medium text-primary hover:underline">
            {viewAllLabel}
          </Link>
        ) : null}
      </div>
      <div className="mt-3">{children}</div>
    </Card>
  );
}

// ---------- Compact distribution bars ----------

export type BreakdownItem = {
  label: string;
  value: number;
  detail?: string;
};

export function BreakdownBars({
  items,
  emptyMessage = "No data available yet.",
}: {
  items: BreakdownItem[];
  emptyMessage?: string;
}) {
  if (items.length === 0) {
    return <p className="py-5 text-center text-sm text-muted-foreground">{emptyMessage}</p>;
  }

  const maximum = Math.max(...items.map((item) => item.value), 1);
  return (
    <div className="space-y-3">
      {items.map((item) => (
        <div key={item.label}>
          <div className="mb-1.5 flex items-center justify-between gap-3 text-xs">
            <span className="truncate font-medium">{item.label}</span>
            <span className="shrink-0 tabular-nums text-muted-foreground">
              {item.value}
              {item.detail ? ` · ${item.detail}` : ""}
            </span>
          </div>
          <div className="h-2 overflow-hidden rounded-full bg-muted">
            <div
              className="h-full min-w-1 rounded-full bg-primary transition-[width]"
              style={{ width: `${Math.max((item.value / maximum) * 100, 3)}%` }}
            />
          </div>
        </div>
      ))}
    </div>
  );
}

export function ProgressRing({ value, label }: { value: number; label: string }) {
  const safeValue = Math.max(0, Math.min(100, value));
  return (
    <div className="flex items-center gap-3">
      <div
        className="grid h-14 w-14 shrink-0 place-items-center rounded-full"
        style={{
          background: `conic-gradient(var(--primary) ${safeValue * 3.6}deg, var(--muted) 0deg)`,
        }}
      >
        <div className="grid h-10 w-10 place-items-center rounded-full bg-card text-xs font-bold tabular-nums">
          {Math.round(safeValue)}%
        </div>
      </div>
      <div>
        <p className="text-sm font-semibold">{label}</p>
        <p className="text-xs text-muted-foreground">Overall completion</p>
      </div>
    </div>
  );
}
