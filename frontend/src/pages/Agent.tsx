import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  ArrowRight,
  Check,
  CheckCircle2,
  Copy,
  FileCode2,
  KeyRound,
  Plug,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Trash2,
} from "lucide-react";
import {
  api,
  type AgentTokenRecord,
  type AgentTokenScope,
  type BeanRecord,
  type McpInfoResult,
  type RecipeContent,
} from "../api";
import { useAuth } from "../auth/AuthContext";
import { RecipeCard } from "../components/RecipeCard";
import {
  Alert,
  Button,
  Field,
  PageHeader,
  Panel,
  Segmented,
  Select,
  Spinner,
  StatusPill,
  TextArea,
  TextInput,
  cx,
} from "../components/ui";
import { useI18n } from "../i18n/I18nContext";
import {
  MAX_PASTE_BYTES,
  SAMPLE_COFFEE_YAML,
  SAMPLE_FLASH_YAML,
  SAMPLE_TEA_YAML,
  buildBeanPrompt,
  buildMcpConfigSnippets,
  buildMcpEndpointUrl,
  createValidationGuard,
  formatByteLimitInfo,
  formatResourceLabel,
  formatValidationErrorMessage,
  parseRecipePasteBasic,
  type McpClientId,
  type PromptStyle,
} from "../lib/agentHub";
import { saveUserRecipe } from "../lib/localRecipes";
import { recipeDisplayName, shortId } from "../lib/recipeDomain";

type ExpiryChoice = "never" | "30" | "90" | "365";

type ValidationOutcome = {
  source: "server" | "local";
  content: RecipeContent;
  kind: string;
  storageKind: string;
};

type SavedRecipeBanner = {
  name: string;
  recipeId: string;
  boundBeanName: string | null;
  remote: boolean;
};

function formatIsoTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function isTokenExpired(record: AgentTokenRecord): boolean {
  if (!record.expires_at) return false;
  const ms = Date.parse(record.expires_at);
  return Number.isFinite(ms) && ms <= Date.now();
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fallback below */
  }
  try {
    const el = document.createElement("textarea");
    el.value = text;
    el.setAttribute("readonly", "");
    el.style.position = "fixed";
    el.style.opacity = "0";
    document.body.appendChild(el);
    el.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(el);
    return ok;
  } catch {
    return false;
  }
}

export default function Agent() {
  const { mode } = useAuth();
  const { t, locale } = useI18n();
  const isStatic = mode === "static";
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // -------------------------------------------------------------------------
  // Transient copy indicator
  // -------------------------------------------------------------------------
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const handleCopy = useCallback(async (key: string, text: string) => {
    const ok = await copyText(text);
    if (!ok || !mountedRef.current) return;
    setCopiedKey(key);
    if (copyTimerRef.current != null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      if (mountedRef.current) setCopiedKey(null);
    }, 1800);
  }, []);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current != null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  // -------------------------------------------------------------------------
  // Remote MCP Connect Center (server mode)
  // -------------------------------------------------------------------------
  const [mcpInfo, setMcpInfo] = useState<McpInfoResult | null>(null);
  const [mcpInfoError, setMcpInfoError] = useState<string | null>(null);
  const [mcpLoading, setMcpLoading] = useState(false);

  const [tokens, setTokens] = useState<AgentTokenRecord[]>([]);
  const [tokensLoading, setTokensLoading] = useState(false);
  const [tokensError, setTokensError] = useState<string | null>(null);
  const [tokenLabel, setTokenLabel] = useState("");
  const [tokenScope, setTokenScope] = useState<AgentTokenScope>("library");
  const [tokenExpiry, setTokenExpiry] = useState<ExpiryChoice>("90");
  const [creatingToken, setCreatingToken] = useState(false);
  const [createTokenError, setCreateTokenError] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  /** In-memory only: never persisted to localStorage/sessionStorage. */
  const [mintedToken, setMintedToken] = useState<{
    token: string;
    record: AgentTokenRecord;
  } | null>(null);
  const [activeClientTab, setActiveClientTab] =
    useState<McpClientId>("antigravity");

  const loadMcpInfo = useCallback(async () => {
    if (isStatic) return;
    setMcpLoading(true);
    setMcpInfoError(null);
    try {
      const info = await api.mcpInfo();
      if (mountedRef.current) setMcpInfo(info);
    } catch (e) {
      if (mountedRef.current) {
        setMcpInfoError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (mountedRef.current) setMcpLoading(false);
    }
  }, [isStatic]);

  const loadTokens = useCallback(async () => {
    if (isStatic) return;
    setTokensLoading(true);
    setTokensError(null);
    try {
      const res = await api.listAgentTokens();
      if (mountedRef.current) setTokens(res.tokens ?? []);
    } catch (e) {
      if (mountedRef.current) {
        setTokensError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (mountedRef.current) setTokensLoading(false);
    }
  }, [isStatic]);

  useEffect(() => {
    if (isStatic) return;
    void loadMcpInfo();
    void loadTokens();
  }, [isStatic, loadMcpInfo, loadTokens]);

  const origin =
    typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:8787";
  const endpointUrl = useMemo(
    () => buildMcpEndpointUrl(origin, mcpInfo?.endpoint || "/api/mcp"),
    [origin, mcpInfo?.endpoint],
  );
  const snippets = useMemo(
    () =>
      buildMcpConfigSnippets({
        endpointUrl,
        token: mintedToken?.token ?? null,
      }),
    [endpointUrl, mintedToken],
  );
  const currentSnippet = snippets[activeClientTab];

  const handleCreateToken = async () => {
    const trimmed = tokenLabel.trim();
    if (!trimmed) {
      setCreateTokenError(t("agent.tokenLabelRequired"));
      return;
    }
    setCreatingToken(true);
    setCreateTokenError(null);
    try {
      const expiresInDays =
        tokenExpiry === "never" ? null : Number(tokenExpiry);
      const res = await api.createAgentToken({
        label: trimmed,
        scope: tokenScope,
        expires_in_days: expiresInDays,
      });
      if (!mountedRef.current) return;
      setMintedToken({ token: res.token, record: res.record });
      setTokenLabel("");
      await loadTokens();
    } catch (e) {
      if (mountedRef.current) {
        setCreateTokenError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (mountedRef.current) setCreatingToken(false);
    }
  };

  const handleRevokeToken = async (tokenId: string) => {
    setRevokingId(tokenId);
    setTokensError(null);
    try {
      await api.revokeAgentToken(tokenId);
      if (!mountedRef.current) return;
      if (mintedToken?.record.token_id === tokenId) {
        setMintedToken(null);
      }
      await loadTokens();
    } catch (e) {
      if (mountedRef.current) {
        setTokensError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (mountedRef.current) setRevokingId(null);
    }
  };

  // -------------------------------------------------------------------------
  // Beans for Prompt Builder & Optional Import Binding
  // -------------------------------------------------------------------------
  const [beans, setBeans] = useState<BeanRecord[]>([]);
  useEffect(() => {
    if (isStatic) {
      setBeans([]);
      return;
    }
    let cancelled = false;
    void api
      .listBeans()
      .then((res) => {
        if (!cancelled) {
          setBeans((res.beans ?? []).filter((b) => b.status !== "finished"));
        }
      })
      .catch(() => {
        if (!cancelled) setBeans([]);
      });
    return () => {
      cancelled = true;
    };
  }, [isStatic]);

  const [promptBeanId, setPromptBeanId] = useState<string>("");
  const [promptStyle, setPromptStyle] = useState<PromptStyle>("hot");
  const selectedPromptBean = useMemo(
    () => beans.find((b) => b.bean_id === promptBeanId) ?? null,
    [beans, promptBeanId],
  );
  const generatedPrompt = useMemo(
    () => buildBeanPrompt(selectedPromptBean, promptStyle, locale),
    [selectedPromptBean, promptStyle, locale],
  );

  // -------------------------------------------------------------------------
  // Smart Paste Import with Astra O3 Stale-Validation Sequence Guard
  // -------------------------------------------------------------------------
  const [rawPaste, setRawPaste] = useState("");
  const [validating, setValidating] = useState(false);
  const [validation, setValidation] = useState<ValidationOutcome | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [saveBeanId, setSaveBeanId] = useState<string>("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedBanner, setSavedBanner] = useState<SavedRecipeBanner | null>(null);

  const validationGuardRef = useRef(createValidationGuard());
  const debounceTimerRef = useRef<number | null>(null);

  const byteInfo = useMemo(() => formatByteLimitInfo(rawPaste), [rawPaste]);

  const runValidate = useCallback(
    async (text: string) => {
      const trimmed = text.trim();
      if (!trimmed) {
        validationGuardRef.current.invalidate();
        setValidating(false);
        setValidation(null);
        setValidationError(null);
        return;
      }

      const seq = validationGuardRef.current.next();
      const size = formatByteLimitInfo(text);
      if (size.exceeded) {
        if (!validationGuardRef.current.isCurrent(seq)) return;
        setValidating(false);
        setValidation(null);
        setValidationError(
          `Input exceeds ${MAX_PASTE_BYTES.toLocaleString()} UTF-8 bytes (${size.bytes.toLocaleString()} bytes)`,
        );
        return;
      }

      if (isStatic) {
        const res = parseRecipePasteBasic(text);
        if (!validationGuardRef.current.isCurrent(seq)) return;
        setValidating(false);
        if (res.ok) {
          setValidation({
            source: "local",
            content: res.content,
            kind: res.summary.kind,
            storageKind: res.summary.storageKind,
          });
          setValidationError(null);
        } else {
          setValidation(null);
          setValidationError(res.error);
        }
        return;
      }

      setValidating(true);
      setValidationError(null);
      try {
        const res = await api.validateRecipe(text);
        if (!mountedRef.current || !validationGuardRef.current.isCurrent(seq)) {
          return;
        }
        if (res.valid) {
          setValidation({
            source: "server",
            content: res.content,
            kind: res.kind,
            storageKind: res.storage_kind,
          });
          setValidationError(null);
        } else {
          setValidation(null);
          setValidationError(formatValidationErrorMessage(res.error));
        }
      } catch (e) {
        if (!mountedRef.current || !validationGuardRef.current.isCurrent(seq)) {
          return;
        }
        setValidation(null);
        setValidationError(e instanceof Error ? e.message : String(e));
      } finally {
        if (mountedRef.current && validationGuardRef.current.isCurrent(seq)) {
          setValidating(false);
        }
      }
    },
    [isStatic],
  );

  const handlePasteChange = useCallback(
    (next: string) => {
      // Astra O3: immediately invalidate any previous result and bump seq.
      validationGuardRef.current.invalidate();
      setValidating(false);
      setRawPaste(next);
      setValidation(null);
      setValidationError(null);
      setSaveError(null);
      setSavedBanner(null);

      if (debounceTimerRef.current != null) {
        window.clearTimeout(debounceTimerRef.current);
      }
      if (!next.trim()) {
        setValidating(false);
        return;
      }
      debounceTimerRef.current = window.setTimeout(() => {
        void runValidate(next);
      }, 420);
    },
    [runValidate],
  );

  useEffect(() => {
    return () => {
      if (debounceTimerRef.current != null) {
        window.clearTimeout(debounceTimerRef.current);
      }
      validationGuardRef.current.invalidate();
    };
  }, []);

  const loadSample = (sample: string) => {
    handlePasteChange(sample);
    if (debounceTimerRef.current != null) {
      window.clearTimeout(debounceTimerRef.current);
    }
    void runValidate(sample);
  };

  const handleSaveRecipe = async () => {
    if (!validation || saving) return;
    setSaving(true);
    setSaveError(null);
    setSavedBanner(null);
    try {
      const boundBean =
        saveBeanId && validation.storageKind === "coffee"
          ? (beans.find((b) => b.bean_id === saveBeanId) ?? null)
          : null;
      if (isStatic) {
        const entry = saveUserRecipe(validation.content, { source: "user" });
        if (!mountedRef.current) return;
        setSavedBanner({
          name: entry.name,
          recipeId: entry.recipe_id,
          boundBeanName: null,
          remote: false,
        });
      } else {
        const created = await api.createRecipe({
          content: validation.content,
          name: recipeDisplayName(validation.content),
          bean_id: boundBean?.bean_id ?? null,
          provenance: {
            creation_channel: "agent_import",
            validation_source: "server",
          },
        });
        if (!mountedRef.current) return;
        setSavedBanner({
          name: created.recipe.name,
          recipeId: created.recipe.recipe_id,
          boundBeanName: boundBean?.name ?? null,
          remote: true,
        });
      }
    } catch (e) {
      if (mountedRef.current) {
        setSaveError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  const clientTabs: Array<{ id: McpClientId; label: string; hint: string }> = [
    {
      id: "antigravity",
      label: t("agent.tabAntigravity"),
      hint: t("agent.tabHintAntigravity"),
    },
    {
      id: "claude-code",
      label: t("agent.tabClaudeCode"),
      hint: t("agent.tabHintClaudeCode"),
    },
    {
      id: "codex",
      label: t("agent.tabCodex"),
      hint: t("agent.tabHintCodex"),
    },
    {
      id: "generic",
      label: t("agent.tabGeneric"),
      hint: t("agent.tabHintGeneric"),
    },
  ];
  const activeTabMeta =
    clientTabs.find((tab) => tab.id === activeClientTab) ?? clientTabs[0]!;

  return (
    <div className="space-y-6">
      <PageHeader
        title={t("agent.title")}
        description={t("agent.desc")}
      />

      {/* ------------------------------------------------------------------ */}
      {/* Section 1: Remote MCP Connect Center                               */}
      {/* ------------------------------------------------------------------ */}
      <section aria-labelledby="agent-mcp-heading" className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2
              id="agent-mcp-heading"
              className="flex items-center gap-2 text-base font-semibold tracking-tight text-ink"
            >
              <Plug className="h-4 w-4 text-brand" aria-hidden />
              {t("agent.mcpTitle")}
            </h2>
            <p className="mt-0.5 text-xs leading-relaxed text-ink-muted">
              {t("agent.mcpDesc")}
            </p>
          </div>
          {!isStatic ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={mcpLoading || tokensLoading}
              onClick={() => {
                void loadMcpInfo();
                void loadTokens();
              }}
            >
              <RefreshCw
                className={cx(
                  "h-3.5 w-3.5",
                  (mcpLoading || tokensLoading) && "animate-spin",
                )}
                aria-hidden
              />
              {t("dashboard.refresh")}
            </Button>
          ) : null}
        </div>

        {isStatic ? (
          <Alert tone="blue" title={t("agent.mcpStaticTitle")}>
            {t("agent.mcpStaticDesc")}
          </Alert>
        ) : (
          <div className="space-y-4">
            {/* Endpoint + Knowledge Resources Card */}
            <Panel>
              <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-medium text-ink-muted">
                      {t("agent.mcpEndpoint")}
                    </span>
                    <StatusPill tone="blue">{t("agent.mcpTransport")}</StatusPill>
                    {mcpInfo ? (
                      <StatusPill
                        tone={mcpInfo.knowledge_loaded ? "green" : "amber"}
                      >
                        {mcpInfo.knowledge_loaded
                          ? mcpInfo.knowledge_version
                            ? t("agent.mcpKnowledgeVersion").replace(
                                "{v}",
                                mcpInfo.knowledge_version,
                              )
                            : t("agent.mcpKnowledgeLoaded")
                          : t("agent.mcpKnowledgeMissing")}
                      </StatusPill>
                    ) : null}
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <code className="min-w-0 flex-1 break-all rounded-xl border border-line bg-surface-2 px-3 py-2 font-mono text-xs text-ink sm:text-[13px]">
                      {endpointUrl}
                    </code>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => void handleCopy("endpoint", endpointUrl)}
                    >
                      {copiedKey === "endpoint" ? (
                        <Check className="h-3.5 w-3.5 text-accent-green" aria-hidden />
                      ) : (
                        <Copy className="h-3.5 w-3.5" aria-hidden />
                      )}
                      {copiedKey === "endpoint"
                        ? t("agent.copied")
                        : t("agent.copy")}
                    </Button>
                  </div>
                </div>
              </div>

              {mcpInfoError ? (
                <Alert tone="amber" className="mt-3">
                  {t("agent.mcpInfoError").replace("{msg}", mcpInfoError)}
                </Alert>
              ) : null}

              {mcpInfo && mcpInfo.resources.length > 0 ? (
                <div className="mt-4 border-t border-line pt-3.5">
                  <div className="mb-2 text-[11px] font-medium uppercase tracking-wider text-ink-faint">
                    {t("agent.mcpResources")}
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {mcpInfo.resources.map((uri) => (
                      <span
                        key={uri}
                        title={uri}
                        className="inline-flex items-center gap-1 rounded-full border border-line bg-surface-2 px-2.5 py-1 font-mono text-[11px] text-ink-muted"
                      >
                        <span
                          className="h-1.5 w-1.5 rounded-full bg-brand/80"
                          aria-hidden
                        />
                        {formatResourceLabel(uri)}
                      </span>
                    ))}
                  </div>
                </div>
              ) : null}
            </Panel>

            {/* Token Management + Client Snippets */}
            <div className="grid gap-4 lg:grid-cols-12">
              <Panel
                title={t("agent.tokensTitle")}
                className="lg:col-span-6"
                action={
                  <KeyRound className="h-4 w-4 text-ink-faint" aria-hidden />
                }
              >
                <p className="mb-4 text-xs leading-relaxed text-ink-muted">
                  {t("agent.tokensDesc")}
                </p>

                <div className="space-y-3">
                  <Field label={t("agent.tokenLabel")} htmlFor="agent-token-label">
                    <TextInput
                      id="agent-token-label"
                      maxLength={80}
                      value={tokenLabel}
                      onChange={(e) => {
                        setTokenLabel(e.target.value);
                        if (createTokenError) setCreateTokenError(null);
                      }}
                      placeholder={t("agent.tokenLabelPlaceholder")}
                    />
                  </Field>

                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="flex flex-col gap-1">
                      <span className="text-xs font-medium text-ink-muted">
                        {t("agent.tokenScope")}
                      </span>
                      <Segmented<AgentTokenScope>
                        ariaLabel={t("agent.tokenScope")}
                        value={tokenScope}
                        onChange={setTokenScope}
                        options={[
                          { value: "library", label: t("agent.scopeLibraryBadge") },
                          { value: "control", label: t("agent.scopeControlBadge") },
                        ]}
                      />
                    </div>
                    <Field label={t("agent.tokenExpiry")} htmlFor="agent-token-expiry">
                      <Select
                        id="agent-token-expiry"
                        value={tokenExpiry}
                        onChange={(e) =>
                          setTokenExpiry(e.target.value as ExpiryChoice)
                        }
                      >
                        <option value="90">{t("agent.expiry90")}</option>
                        <option value="30">{t("agent.expiry30")}</option>
                        <option value="365">{t("agent.expiry365")}</option>
                        <option value="never">{t("agent.expiryNever")}</option>
                      </Select>
                    </Field>
                  </div>

                  {tokenScope === "control" ? (
                    <Alert tone="amber" className="flex items-start gap-2">
                      <span className="inline-flex items-start gap-1.5">
                        <ShieldAlert
                          className="mt-0.5 h-4 w-4 shrink-0"
                          aria-hidden
                        />
                        <span>{t("agent.scopeControlWarn")}</span>
                      </span>
                    </Alert>
                  ) : (
                    <p className="text-[11px] text-ink-faint">
                      {t("agent.scopeLibrary")}
                    </p>
                  )}

                  {createTokenError ? (
                    <Alert tone="red">{createTokenError}</Alert>
                  ) : null}

                  <div>
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={creatingToken}
                      onClick={() => void handleCreateToken()}
                    >
                      <KeyRound className="h-3.5 w-3.5" aria-hidden />
                      {creatingToken
                        ? t("agent.creatingToken")
                        : t("agent.createToken")}
                    </Button>
                  </div>
                </div>

                {/* One-time plaintext reveal banner */}
                {mintedToken ? (
                  <div className="mt-4 rounded-2xl border border-accent-amber/25 bg-accent-amber/8 p-3.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-accent-amber">
                        {t("agent.tokenCreatedTitle")}
                      </span>
                      <StatusPill
                        tone={
                          mintedToken.record.scope === "control"
                            ? "amber"
                            : "green"
                        }
                      >
                        {mintedToken.record.scope}
                      </StatusPill>
                    </div>
                    <p className="mt-1 text-xs leading-relaxed text-ink-muted">
                      {t("agent.tokenCreatedHint")}
                    </p>
                    <div className="mt-2.5 flex flex-wrap items-center gap-2">
                      <code className="min-w-0 flex-1 break-all rounded-xl border border-line bg-surface px-2.5 py-2 font-mono text-xs text-ink">
                        {mintedToken.token}
                      </code>
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() =>
                          void handleCopy("minted-token", mintedToken.token)
                        }
                      >
                        {copiedKey === "minted-token" ? (
                          <Check className="h-3.5 w-3.5 text-accent-green" aria-hidden />
                        ) : (
                          <Copy className="h-3.5 w-3.5" aria-hidden />
                        )}
                        {copiedKey === "minted-token"
                          ? t("agent.copied")
                          : t("agent.copy")}
                      </Button>
                    </div>
                    <div className="mt-2.5">
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => setMintedToken(null)}
                      >
                        {t("agent.tokenDismiss")}
                      </Button>
                    </div>
                  </div>
                ) : null}

                {/* Token List */}
                <div className="mt-5 border-t border-line pt-4">
                  {tokensError ? (
                    <Alert tone="red" className="mb-3">
                      {t("agent.tokensLoadError").replace("{msg}", tokensError)}
                    </Alert>
                  ) : null}
                  {tokensLoading && tokens.length === 0 ? (
                    <Spinner label={t("common.loading")} />
                  ) : tokens.length === 0 ? (
                    <p className="text-xs text-ink-faint">
                      {t("agent.tokensEmpty")}
                    </p>
                  ) : (
                    <ul className="divide-y divide-line">
                      {tokens.map((tok) => {
                        const revoked = Boolean(tok.revoked_at);
                        const expired = !revoked && isTokenExpired(tok);
                        return (
                          <li
                            key={tok.token_id}
                            className={cx(
                              "flex flex-wrap items-center justify-between gap-2 py-2.5 first:pt-0 last:pb-0",
                              (revoked || expired) && "opacity-65",
                            )}
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="truncate text-sm font-medium text-ink">
                                  {tok.label}
                                </span>
                                <StatusPill
                                  tone={
                                    tok.scope === "control" ? "amber" : "blue"
                                  }
                                >
                                  {tok.scope}
                                </StatusPill>
                                <StatusPill
                                  tone={
                                    revoked
                                      ? "red"
                                      : expired
                                        ? "amber"
                                        : "green"
                                  }
                                >
                                  {revoked
                                    ? t("agent.tokenRevoked")
                                    : expired
                                      ? t("agent.tokenExpired")
                                      : t("agent.tokenActive")}
                                </StatusPill>
                              </div>
                              <div className="mt-0.5 flex flex-wrap gap-x-2 gap-y-0.5 text-[11px] text-ink-faint">
                                <span className="font-mono">
                                  {shortId(tok.token_id, 12)}
                                </span>
                                <span>
                                  {tok.last_used_at
                                    ? t("agent.tokenLastUsed").replace(
                                        "{time}",
                                        formatIsoTime(tok.last_used_at),
                                      )
                                    : t("agent.tokenNeverUsed")}
                                </span>
                                {tok.expires_at ? (
                                  <span>
                                    {t("agent.tokenExpiresAt").replace(
                                      "{time}",
                                      formatIsoTime(tok.expires_at),
                                    )}
                                  </span>
                                ) : null}
                              </div>
                            </div>
                            {!revoked ? (
                              <Button
                                size="sm"
                                variant="danger"
                                disabled={revokingId === tok.token_id}
                                onClick={() =>
                                  void handleRevokeToken(tok.token_id)
                                }
                              >
                                <Trash2 className="h-3.5 w-3.5" aria-hidden />
                                {t("agent.tokenRevoke")}
                              </Button>
                            ) : null}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              </Panel>

              {/* One-Click Client Config Tabs */}
              <Panel
                title={t("agent.snippetsTitle")}
                className="flex flex-col lg:col-span-6"
                action={
                  <StatusPill
                    tone={currentSnippet.usesLiveToken ? "green" : "neutral"}
                  >
                    {currentSnippet.usesLiveToken
                      ? t("agent.snippetsLiveToken")
                      : "<YOUR_XBLOOM_TOKEN>"}
                  </StatusPill>
                }
              >
                <div
                  role="tablist"
                  aria-label={t("agent.snippetsTitle")}
                  className="mb-3 flex flex-wrap gap-1.5 rounded-2xl border border-line bg-surface-2 p-1"
                >
                  {clientTabs.map((tab) => {
                    const selected = tab.id === activeClientTab;
                    return (
                      <button
                        key={tab.id}
                        type="button"
                        role="tab"
                        aria-selected={selected}
                        onClick={() => setActiveClientTab(tab.id)}
                        className={cx(
                          "rounded-xl px-2.5 py-1.5 text-xs font-medium transition-colors",
                          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40",
                          selected
                            ? "bg-surface text-ink shadow-sm"
                            : "text-ink-muted hover:text-ink",
                        )}
                      >
                        {tab.label}
                      </button>
                    );
                  })}
                </div>

                <p className="mb-2.5 text-xs text-ink-muted">
                  {activeTabMeta.hint}
                </p>

                <div className="relative flex-1">
                  <pre className="max-h-72 overflow-auto rounded-2xl border border-line bg-surface-2 p-3.5 font-mono text-xs leading-relaxed text-ink">
                    <code>{currentSnippet.code}</code>
                  </pre>
                  <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[11px] text-ink-faint">
                      {currentSnippet.usesLiveToken
                        ? t("agent.snippetsLiveToken")
                        : t("agent.snippetsPlaceholderToken")}
                    </span>
                    <Button
                      size="sm"
                      variant="primary"
                      onClick={() =>
                        void handleCopy(
                          `snippet-${activeClientTab}`,
                          currentSnippet.code,
                        )
                      }
                    >
                      {copiedKey === `snippet-${activeClientTab}` ? (
                        <Check className="h-3.5 w-3.5" aria-hidden />
                      ) : (
                        <Copy className="h-3.5 w-3.5" aria-hidden />
                      )}
                      {copiedKey === `snippet-${activeClientTab}`
                        ? t("agent.copied")
                        : t("agent.copy")}
                    </Button>
                  </div>
                </div>
              </Panel>
            </div>
          </div>
        )}
      </section>

      {/* ------------------------------------------------------------------ */}
      {/* Section 2: Smart Paste Import & Bean Prompt Workbench              */}
      {/* ------------------------------------------------------------------ */}
      <section aria-labelledby="agent-workbench-heading" className="space-y-4">
        <div>
          <h2
            id="agent-workbench-heading"
            className="flex items-center gap-2 text-base font-semibold tracking-tight text-ink"
          >
            <FileCode2 className="h-4 w-4 text-brand" aria-hidden />
            {t("agent.workbenchTitle")}
          </h2>
          <p className="mt-0.5 text-xs leading-relaxed text-ink-muted">
            {t("agent.workbenchDesc")}
          </p>
        </div>

        <div className="grid gap-4 lg:grid-cols-12">
          {/* Bean Context Prompt Builder */}
          <Panel
            title={t("agent.promptTitle")}
            className="flex flex-col lg:col-span-5"
            action={<Sparkles className="h-4 w-4 text-brand" aria-hidden />}
          >
            <div className="space-y-3.5">
              <Field label={t("agent.promptBean")} htmlFor="prompt-bean">
                <Select
                  id="prompt-bean"
                  value={promptBeanId}
                  onChange={(e) => setPromptBeanId(e.target.value)}
                  disabled={promptStyle === "tea"}
                >
                  <option value="">{t("agent.promptBeanGeneric")}</option>
                  {beans.map((b) => (
                    <option key={b.bean_id} value={b.bean_id}>
                      {b.roaster ? `${b.roaster} · ${b.name}` : b.name}
                      {b.remaining_g != null ? ` (${b.remaining_g}g)` : ""}
                    </option>
                  ))}
                </Select>
              </Field>

              <div className="flex flex-col gap-1">
                <span className="text-xs font-medium text-ink-muted">
                  {t("agent.promptStyle")}
                </span>
                <Segmented<PromptStyle>
                  ariaLabel={t("agent.promptStyle")}
                  value={promptStyle}
                  onChange={setPromptStyle}
                  options={[
                    { value: "hot", label: t("agent.styleHot") },
                    { value: "flash-brew", label: t("agent.styleFlash") },
                    { value: "tea", label: t("agent.styleTea") },
                  ]}
                />
              </div>

              <Button
                variant="brand"
                className="w-full"
                onClick={() => void handleCopy("bean-prompt", generatedPrompt)}
              >
                {copiedKey === "bean-prompt" ? (
                  <Check className="h-4 w-4" aria-hidden />
                ) : (
                  <Copy className="h-4 w-4" aria-hidden />
                )}
                {copiedKey === "bean-prompt"
                  ? t("agent.promptCopied")
                  : t("agent.copyPrompt")}
              </Button>

              <details className="group rounded-xl border border-line bg-surface-2">
                <summary className="cursor-pointer px-3 py-2 text-xs font-medium text-ink-muted hover:text-ink">
                  {t("agent.promptPreview")}
                </summary>
                <pre className="max-h-72 overflow-auto border-t border-line p-3 font-mono text-[11px] leading-relaxed text-ink-muted">
                  <code>{generatedPrompt}</code>
                </pre>
              </details>
            </div>
          </Panel>

          {/* YAML / JSON Paste Import */}
          <Panel title={t("agent.importTitle")} className="lg:col-span-7">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex flex-wrap items-center gap-1.5 text-ink-faint">
                <span>{t("agent.loadSample")}</span>
                <button
                  type="button"
                  onClick={() => loadSample(SAMPLE_COFFEE_YAML)}
                  className="rounded-full border border-line bg-surface-2 px-2.5 py-0.5 text-[11px] text-ink-muted transition-colors hover:bg-surface-3 hover:text-ink"
                >
                  {t("agent.styleHot")}
                </button>
                <button
                  type="button"
                  onClick={() => loadSample(SAMPLE_FLASH_YAML)}
                  className="rounded-full border border-line bg-surface-2 px-2.5 py-0.5 text-[11px] text-ink-muted transition-colors hover:bg-surface-3 hover:text-ink"
                >
                  {t("agent.styleFlash")}
                </button>
                <button
                  type="button"
                  onClick={() => loadSample(SAMPLE_TEA_YAML)}
                  className="rounded-full border border-line bg-surface-2 px-2.5 py-0.5 text-[11px] text-ink-muted transition-colors hover:bg-surface-3 hover:text-ink"
                >
                  {t("agent.styleTea")}
                </button>
              </div>
              <span
                className={cx(
                  "font-mono text-[11px] tabular-nums",
                  byteInfo.exceeded ? "text-accent-red" : "text-ink-faint",
                )}
              >
                {t("agent.bytesCounter")
                  .replace("{n}", byteInfo.bytes.toLocaleString())
                  .replace("{max}", MAX_PASTE_BYTES.toLocaleString())}
              </span>
            </div>

            <Field label={t("agent.importLabel")} htmlFor="agent-paste-input">
              <TextArea
                id="agent-paste-input"
                value={rawPaste}
                onChange={(e) => handlePasteChange(e.target.value)}
                placeholder={t("agent.importPlaceholder")}
                className="min-h-[210px] font-mono text-xs leading-relaxed"
                spellCheck={false}
              />
            </Field>

            <div className="mt-3 flex flex-wrap items-center gap-2">
              <Button
                variant="primary"
                size="sm"
                disabled={!rawPaste.trim() || validating || byteInfo.exceeded}
                onClick={() => {
                  if (debounceTimerRef.current != null) {
                    window.clearTimeout(debounceTimerRef.current);
                  }
                  void runValidate(rawPaste);
                }}
              >
                {validating ? (
                  <>
                    <span
                      className="h-3 w-3 animate-spin rounded-full border-2 border-current border-t-transparent"
                      aria-hidden
                    />
                    {t("agent.validating")}
                  </>
                ) : (
                  t("agent.validate")
                )}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={!rawPaste}
                onClick={() => handlePasteChange("")}
              >
                {t("agent.clear")}
              </Button>
              {isStatic ? (
                <StatusPill tone="amber">{t("agent.validLocal")}</StatusPill>
              ) : null}
            </div>

            {isStatic ? (
              <p className="mt-2 text-[11px] text-ink-faint">
                {t("agent.validLocalNote")}
              </p>
            ) : null}

            {validationError ? (
              <Alert
                tone="red"
                title={t("agent.invalidTitle")}
                className="mt-4"
              >
                <span className="font-mono text-xs">{validationError}</span>
              </Alert>
            ) : null}

            {validation ? (
              <div className="mt-5 space-y-4 border-t border-line pt-4">
                <RecipeCard
                  content={validation.content}
                  badge={
                    <StatusPill
                      tone={validation.source === "server" ? "green" : "amber"}
                    >
                      <CheckCircle2 className="mr-1 h-3 w-3" aria-hidden />
                      {validation.source === "server"
                        ? t("agent.validServer")
                        : t("agent.validLocal")}
                    </StatusPill>
                  }
                >
                  <div className="flex flex-col gap-3 border-t border-line pt-4 sm:flex-row sm:items-end">
                    {!isStatic && validation.storageKind === "coffee" ? (
                      <Field
                        label={t("agent.saveBean")}
                        htmlFor="agent-save-bean"
                        className="flex-1"
                      >
                        <Select
                          id="agent-save-bean"
                          value={saveBeanId}
                          onChange={(e) => setSaveBeanId(e.target.value)}
                        >
                          <option value="">{t("agent.saveBeanNone")}</option>
                          {beans.map((b) => (
                            <option key={b.bean_id} value={b.bean_id}>
                              {b.roaster ? `${b.roaster} · ${b.name}` : b.name}
                            </option>
                          ))}
                        </Select>
                      </Field>
                    ) : null}
                    <Button
                      variant="primary"
                      disabled={saving}
                      onClick={() => void handleSaveRecipe()}
                      className="sm:shrink-0"
                    >
                      {saving ? t("agent.savingRecipe") : t("agent.saveRecipe")}
                    </Button>
                  </div>
                </RecipeCard>

                {saveError ? <Alert tone="red">{saveError}</Alert> : null}

                {savedBanner ? (
                  <Alert tone="green">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span>
                        {savedBanner.boundBeanName
                          ? `${t("agent.savedWithBean").replace("{name}", savedBanner.name)} (${savedBanner.boundBeanName})`
                          : t("agent.savedBanner").replace(
                              "{name}",
                              savedBanner.name,
                            )}
                      </span>
                      <Link
                        to={`/recipes?selected=${encodeURIComponent(savedBanner.recipeId)}`}
                        className="inline-flex items-center gap-1 font-medium underline underline-offset-2"
                      >
                        {t("agent.openRecipes")}
                        <ArrowRight className="h-3.5 w-3.5" aria-hidden />
                      </Link>
                    </div>
                  </Alert>
                ) : null}
              </div>
            ) : null}
          </Panel>
        </div>
      </section>
    </div>
  );
}
