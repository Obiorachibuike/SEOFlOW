"use client";

/**
 * Shared, accessible error presentation for every authentication surface.
 *
 * Renders the structured error produced by `describeAuthError()`:
 * title, explanation, suggested next action, machine-readable code and the
 * reference ID that matches the server log entry.
 *
 * Never renders SQL, stack traces, connection strings or other internals —
 * sanitisation happens in `@/lib/client-errors` before this component runs.
 */

import { AlertCircle, AlertTriangle, Info, LifeBuoy } from "lucide-react";
import type { ClientAuthError } from "@/lib/client-errors";

export type AuthErrorBannerProps = {
  error: ClientAuthError;
  /** Compact mode hides the action line (used inside dense forms). */
  compact?: boolean;
  className?: string;
};

const CATEGORY_LABEL: Record<string, string> = {
  database: "Database problem",
  orm: "Data layer problem",
  authentication: "Sign-in problem",
  configuration: "Server configuration problem",
  email: "Email delivery problem",
  oauth: "Google sign-in problem",
  validation: "Check the form",
  rate_limit: "Too many attempts",
  internal: "Unexpected error"
};

function iconFor(error: ClientAuthError) {
  if (error.tone === "info") return Info;
  if (error.retryable === false) return AlertTriangle;
  return AlertCircle;
}

export function AuthErrorBanner({ error, compact = false, className = "" }: AuthErrorBannerProps) {
  const Icon = iconFor(error);
  const title = error.title ?? "Something went wrong";
  const showAction = !compact && Boolean(error.action);

  return (
    <div
      role="alert"
      aria-live="assertive"
      data-error-code={error.code}
      data-error-category={error.category}
      className={`rounded-lg border border-red-500/25 bg-red-500/10 px-3.5 py-3 text-xs leading-5 text-red-200 ${className}`}
    >
      <div className="flex items-start gap-2.5">
        <Icon size={15} className="mt-0.5 shrink-0 text-red-300" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p className="text-[13px] font-semibold text-red-200">{title}</p>
          <p className="mt-1 text-red-200/90">{error.message}</p>

          {showAction && (
            <p className="mt-2 flex items-start gap-1.5 text-[11px] leading-4 text-red-100/85">
              <LifeBuoy size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
              <span>{error.action}</span>
            </p>
          )}

          {(error.code || error.referenceId) && (
            <dl className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-red-500/20 pt-2 font-mono text-[10px] leading-4 text-red-200/70">
              {error.code && (
                <div className="flex items-center gap-1.5">
                  <dt>Error code:</dt>
                  <dd className="select-all text-red-200/90">{error.code}</dd>
                </div>
              )}
              {error.referenceId && (
                <div className="flex items-center gap-1.5">
                  <dt>Reference ID:</dt>
                  <dd className="select-all break-all text-red-200/90">{error.referenceId}</dd>
                </div>
              )}
            </dl>
          )}

          {error.category && CATEGORY_LABEL[error.category] && (
            <p className="mt-1 text-[10px] uppercase tracking-wider text-red-200/50">
              {CATEGORY_LABEL[error.category]}
              {error.retryable === true ? " · retryable" : error.retryable === false ? " · requires attention" : ""}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
