import * as React from "react";
import { cn } from "@/lib/utils";

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: "primary" | "secondary" | "outline" | "ghost" | "danger";
  size?: "sm" | "md" | "lg";
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant = "primary", size = "md", ...props }, ref) => {
    const variants: Record<NonNullable<ButtonProps["variant"]>, string> = {
      primary:
        "bg-accent text-slate-950 font-semibold hover:bg-accentMuted disabled:opacity-50",
      secondary:
        "bg-panelAlt text-slate-100 border border-border hover:bg-slate-800 disabled:opacity-50",
      outline:
        "bg-transparent text-slate-200 border border-border hover:border-slate-500 hover:bg-panelAlt disabled:opacity-50",
      ghost:
        "bg-transparent text-slate-300 hover:text-white hover:bg-panelAlt disabled:opacity-50",
      danger:
        "bg-red-950/70 text-red-200 border border-red-800/70 hover:bg-red-900/70 disabled:opacity-50"
    };
    const sizes: Record<NonNullable<ButtonProps["size"]>, string> = {
      sm: "px-2.5 py-1.5 text-xs rounded",
      md: "px-3.5 py-2 text-sm rounded-md",
      lg: "px-5 py-2.5 text-sm rounded-md"
    };

    return (
      <button
        ref={ref}
        className={cn(
          "inline-flex items-center justify-center gap-2 transition-colors focus:outline-none focus:ring-2 focus:ring-accent/50",
          variants[variant],
          sizes[size],
          className
        )}
        {...props}
      />
    );
  }
);
Button.displayName = "Button";

export function Card({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        "bg-panel border border-border rounded-lg shadow-sm",
        className
      )}
      {...props}
    />
  );
}

export function Badge({
  className,
  tone = "neutral",
  ...props
}: React.HTMLAttributes<HTMLSpanElement> & {
  tone?: "neutral" | "success" | "warning" | "danger" | "accent";
}) {
  const tones = {
    neutral: "bg-slate-800/80 text-slate-300 border-slate-700",
    success: "bg-emerald-950/80 text-emerald-300 border-emerald-800/70",
    warning: "bg-amber-950/80 text-amber-300 border-amber-800/70",
    danger: "bg-red-950/80 text-red-300 border-red-800/70",
    accent: "bg-orange-950/80 text-orange-300 border-orange-700/70"
  };
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 px-2 py-0.5 text-xs font-mono border rounded",
        tones[tone],
        className
      )}
      {...props}
    />
  );
}
