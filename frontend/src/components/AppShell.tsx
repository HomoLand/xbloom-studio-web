import { NavLink, Outlet } from "react-router-dom";
import {
  Beaker,
  History as HistoryIcon,
  LayoutDashboard,
  Moon,
  Settings,
  Sparkles,
  Sun,
  Wrench,
} from "lucide-react";
import { useAuth } from "../auth/AuthContext";
import { useI18n } from "../i18n/I18nContext";
import { useMachine } from "../machine/MachineContext";
import { useTheme } from "../theme/ThemeContext";
import { Onboarding } from "./Onboarding";
import { cx } from "./ui";

export function AppShell() {
  const { session } = useAuth();
  const { driver, bleSnapshot } = useMachine();
  const { t, tPhase, tStatus } = useI18n();
  const { resolvedTheme, toggleLightDark } = useTheme();
  const themeToggleLabel =
    resolvedTheme === "dark"
      ? t("theme.switchToLight")
      : t("theme.switchToDark");

  const NAV_ITEMS = [
    { to: "/", label: t("nav.dashboard"), icon: LayoutDashboard, end: true as const },
    { to: "/design", label: t("nav.design"), icon: Sparkles, end: false as const },
    { to: "/recipes", label: t("nav.recipes"), icon: Beaker, end: false as const },
    { to: "/tools", label: t("nav.tools"), icon: Wrench, end: false as const },
    { to: "/history", label: t("nav.history"), icon: HistoryIcon, end: false as const },
    { to: "/settings", label: t("nav.settings"), icon: Settings, end: false as const },
  ];

  const showBleLiveBadge =
    driver === "web-bluetooth" &&
    bleSnapshot.phase !== "idle" &&
    bleSnapshot.phase !== "disconnected";

  return (
    <div className="flex h-full min-h-0 flex-col md:flex-row">
      <Onboarding />
      <aside className="hidden w-60 shrink-0 flex-col border-r border-line bg-surface/85 backdrop-blur-md md:flex">
        <div className="border-b border-line px-5 py-5">
          <div className="text-[17px] font-semibold tracking-tight text-ink">
            {t("app.name")}
          </div>
          {showBleLiveBadge ? (
            <div className="mt-2.5 rounded-xl border border-line/70 bg-surface-2 px-3 py-2 text-[11px] leading-snug text-ink-muted">
              <span className="font-medium text-brand">{tPhase(bleSnapshot.phase)}</span>
              {bleSnapshot.machineStateName &&
              !bleSnapshot.machineStateName.startsWith("status_0x") &&
              !bleSnapshot.machineStateName.startsWith("unknown")
                ? ` · ${tStatus(bleSnapshot.machineStateName)}`
                : ""}
              {bleSnapshot.scaleG != null
                ? ` · ${bleSnapshot.scaleG}g`
                : bleSnapshot.cupWeightG != null
                  ? ` · ${bleSnapshot.cupWeightG}g`
                  : ""}
              {bleSnapshot.dispensedWaterMl != null
                ? ` · ${Math.round(bleSnapshot.dispensedWaterMl)}ml`
                : ""}
            </div>
          ) : null}
        </div>
        <nav className="flex flex-1 flex-col gap-1 p-3" aria-label="Main">
          {NAV_ITEMS.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.end}
              className={({ isActive }) =>
                cx(
                  "flex items-center gap-3 rounded-xl px-3.5 py-2.5 text-sm transition-colors",
                  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40",
                  isActive
                    ? "bg-surface-2 font-medium text-ink shadow-[inset_0_0_0_1px_var(--color-line)]"
                    : "text-ink-muted hover:bg-surface-2/70 hover:text-ink",
                )
              }
            >
              <item.icon className="h-4 w-4 shrink-0 opacity-85" aria-hidden />
              {item.label}
            </NavLink>
          ))}
        </nav>
        <div className="border-t border-line px-3.5 py-3.5">
          <button
            type="button"
            onClick={toggleLightDark}
            aria-label={themeToggleLabel}
            title={themeToggleLabel}
            className={cx(
              "flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-xs font-medium text-ink-muted transition-colors",
              "hover:bg-surface-2 hover:text-ink",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40",
            )}
          >
            {resolvedTheme === "dark" ? (
              <Sun className="h-4 w-4 shrink-0" aria-hidden />
            ) : (
              <Moon className="h-4 w-4 shrink-0" aria-hidden />
            )}
            <span>{themeToggleLabel}</span>
          </button>
          {session?.client_label ? (
            <div className="mt-2 truncate px-3 text-[11px] text-ink-faint">
              {session.client_label}
            </div>
          ) : null}
        </div>
      </aside>

      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="flex items-center justify-between border-b border-line bg-surface/92 px-4 py-3 backdrop-blur-md md:hidden">
          <div className="text-[16px] font-semibold tracking-tight text-ink">
            {t("app.name")}
          </div>
          <button
            type="button"
            onClick={toggleLightDark}
            aria-label={themeToggleLabel}
            title={themeToggleLabel}
            className={cx(
              "inline-flex h-9 w-9 items-center justify-center rounded-full text-ink-muted transition-colors",
              "hover:bg-surface-2 hover:text-ink",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40",
            )}
          >
            {resolvedTheme === "dark" ? (
              <Sun className="h-4.5 w-4.5" aria-hidden />
            ) : (
              <Moon className="h-4.5 w-4.5" aria-hidden />
            )}
          </button>
        </div>

        <main className="min-h-0 flex-1 overflow-auto">
          <div className="mx-auto max-w-5xl px-4 py-6 pb-28 md:px-8 md:py-8 md:pb-10">
            <Outlet />
          </div>
        </main>

        <nav
          className="fixed inset-x-0 bottom-0 z-40 border-t border-line bg-surface/92 backdrop-blur-xl md:hidden"
          aria-label="Main"
          style={{ paddingBottom: "env(safe-area-inset-bottom, 0px)" }}
        >
          <div className="mx-auto grid max-w-lg grid-cols-6">
            {NAV_ITEMS.map((item) => (
              <NavLink
                key={item.to}
                to={item.to}
                end={item.end}
                className={({ isActive }) =>
                  cx(
                    "flex flex-col items-center gap-0.5 px-0.5 py-2 text-[11px] font-medium transition-colors",
                    "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand/40",
                    isActive ? "text-brand" : "text-ink-muted",
                  )
                }
              >
                <item.icon className="h-5 w-5" aria-hidden />
                <span className="max-w-full truncate">{item.label}</span>
              </NavLink>
            ))}
          </div>
        </nav>
      </div>
    </div>
  );
}
