/**
 * Recipe browser — Bean Stash ("我的豆仓") + Active Library + Archive Restore.
 * Local-first; optional official account cloud sync & self-hosted bean inventory.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import {
  Archive,
  Cloud,
  CloudUpload,
  Dices,
  Download,
  Link2,
  MoreHorizontal,
  Pencil,
  Play,
  Plus,
  Radio,
  RefreshCw,
  RotateCcw,
  Share2,
  Trash2,
  Upload,
} from "lucide-react";
import {
  api,
  ApiError,
  type BeanRecord,
  type BeanStatus,
  type RecipeContent,
  type RecipeRecord,
  type RecipeRevision,
} from "../api";
import {
  BeanFormDialog,
  type BeanCreatePreset,
} from "../components/BeanFormDialog";
import { BeanStashPanel } from "../components/BeanStashPanel";
import {
  BrewConfirmDialog,
  type BrewTarget,
} from "../components/BrewConfirmDialog";
import { RandomRecipeDialog } from "../components/RandomRecipeDialog";
import { RecipeCard } from "../components/RecipeCard";
import { SlotProgrammer } from "../components/SlotProgrammer";
import {
  Alert,
  Button,
  Dialog,
  EmptyState,
  IconButton,
  PageHeader,
  Panel,
  Segmented,
  Select,
  Spinner,
  StatusPill,
  TextInput,
  cx,
} from "../components/ui";
import { useI18n } from "../i18n/I18nContext";
import { getAccountCredentials } from "../lib/accountPrefs";
import {
  buildBeanIndex,
  isBeanAvailable,
  isPackTrackedBean,
  recipeBeanId,
} from "../lib/beanDomain";
import { importShareLink } from "../lib/cloudCatalog";
import {
  formatTwoWaySyncSummary,
  syncCloudRecipesTwoWay,
} from "../lib/cloudRecipeSync";
import { isStaticDeploy } from "../lib/deploy";
import {
  deleteUserRecipe,
  getLocalRecipe,
  listAllLocalRecipes,
  promoteLocalToCloudOwned,
  saveUserRecipe,
  toLatestRevision,
  toRecipeRecord,
  type LocalRecipeEntry,
} from "../lib/localRecipes";
import {
  applyCoffeeGrinderRpm,
  isCoffeeContent,
  isNonExecutableXpodRecipe,
  isTeaContent,
  recipeDisplayName,
} from "../lib/recipeDomain";
import {
  extractXpodRecipeFromRecord,
  findBeanByXpodXid,
  normalizeWireXpodXid,
  xpodRecipeToCoffeeContent,
} from "../lib/nfcXpod";
import {
  downloadText,
  exportRecipesJson,
  exportSingleRecipeJson,
  importRecipesFromJson,
} from "../lib/recipeIo";
import { getRecipeCloudState, mergeRecipeLibrary } from "../lib/recipeLibrary";
import {
  CLOUD_DELETE_CONFIRM,
  CLOUD_WRITE_CONFIRM,
  CloudError,
  cloudErrorMessage,
  createCloudShareLink,
  deleteCloudRecipe,
  pushCloudRecipe,
  updateCloudRecipe,
} from "../lib/xbloomCloud";
import { useMachine } from "../machine/MachineContext";

type ViewMode = "beans" | "recipes" | "archived";

const HIDE_OFFICIAL_KEY = "xbloom.recipes.hideOfficial.v1";

function readHideOfficialPref(): boolean | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(HIDE_OFFICIAL_KEY);
    if (raw === "1") return true;
    if (raw === "0") return false;
    return null;
  } catch {
    return null;
  }
}

function writeHideOfficialPref(value: boolean): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(HIDE_OFFICIAL_KEY, value ? "1" : "0");
  } catch {
    /* ignore */
  }
}

export default function Recipes() {
  const navigate = useNavigate();
  const { t, locale } = useI18n();
  const { driver } = useMachine();
  const [searchParams, setSearchParams] = useSearchParams();
  const staticDeploy = isStaticDeploy();

  // Single source of truth (S4): raw host + local lists -> derived views
  const [allHostRecipes, setAllHostRecipes] = useState<RecipeRecord[]>([]);
  const [localRecipes, setLocalRecipes] = useState<RecipeRecord[]>([]);
  const [beans, setBeans] = useState<BeanRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [beansLoading, setBeansLoading] = useState(!staticDeploy);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  const [viewMode, setViewMode] = useState<ViewMode>("recipes");
  const initialViewPickedRef = useRef(false);

  const [hideOfficial, setHideOfficial] = useState<boolean>(
    () => readHideOfficialPref() ?? false,
  );
  const hideOfficialExplicitRef = useRef<boolean>(
    readHideOfficialPref() !== null,
  );
  const [inStockOnly, setInStockOnly] = useState(false);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<RecipeRecord | null>(null);
  const [latest, setLatest] = useState<RecipeRevision | null>(null);
  const [localEntry, setLocalEntry] = useState<LocalRecipeEntry | null>(null);
  const [brewTarget, setBrewTarget] = useState<BrewTarget | null>(null);
  const [randomOpen, setRandomOpen] = useState(false);
  const [detailMenuOpen, setDetailMenuOpen] = useState(false);
  const [cloudBusy, setCloudBusy] = useState<string | null>(null);
  const [kindFilter, setKindFilter] = useState<
    "all" | "coffee" | "tea" | "xpod"
  >("all");
  const [query, setQuery] = useState("");
  const [shareInput, setShareInput] = useState("");

  const [beanDialogOpen, setBeanDialogOpen] = useState(false);
  const [editingBean, setEditingBean] = useState<BeanRecord | null>(null);
  const [beanCreatePreset, setBeanCreatePreset] =
    useState<BeanCreatePreset | null>(null);
  const [xpodBindBeanId, setXpodBindBeanId] = useState("");
  const [xpodBindBusy, setXpodBindBusy] = useState(false);
  const [beanLinkBusy, setBeanLinkBusy] = useState(false);
  const [archiveBusyId, setArchiveBusyId] = useState<string | null>(null);

  const fileRef = useRef<HTMLInputElement>(null);
  const hostByIdRef = useRef(new Map<string, RecipeRecord>());
  const activeSelectedRef = useRef<string | null>(null);
  const cloudBusyRef = useRef<string | null>(null);
  cloudBusyRef.current = cloudBusy;

  const recipes = useMemo(
    () => mergeRecipeLibrary(allHostRecipes, localRecipes),
    [allHostRecipes, localRecipes],
  );
  const activeHostRecipes = useMemo(
    () => allHostRecipes.filter((r) => !r.archived_at),
    [allHostRecipes],
  );
  const archivedHostRecipes = useMemo(
    () => allHostRecipes.filter((r) => Boolean(r.archived_at)),
    [allHostRecipes],
  );
  const hostById = useMemo(
    () => new Map(allHostRecipes.map((r) => [r.recipe_id, r])),
    [allHostRecipes],
  );
  hostByIdRef.current = hostById;

  const beanIndex = useMemo(
    () => buildBeanIndex(beans, activeHostRecipes),
    [beans, activeHostRecipes],
  );

  const availableBeansCount = useMemo(
    () => beans.filter((b) => isBeanAvailable(b)).length,
    [beans],
  );

  const xpodRecipesCount = useMemo(
    () =>
      recipes.filter((r) => {
        const c =
          (r.latest_revision?.content as RecipeContent | undefined) ??
          getLocalRecipe(r.recipe_id)?.content;
        return isNonExecutableXpodRecipe(c, r.metadata);
      }).length,
    [recipes],
  );

  const randomPool = useMemo(
    () =>
      recipes.filter((r) => {
        const c = r.latest_revision?.content as RecipeContent | undefined;
        return !isNonExecutableXpodRecipe(c, r.metadata);
      }),
    [recipes],
  );

  const loadBeans = useCallback(async (opts?: { syncBrews?: boolean }) => {
    if (isStaticDeploy()) {
      setBeans([]);
      setBeansLoading(false);
      return [] as BeanRecord[];
    }
    setBeansLoading(true);
    try {
      if (opts?.syncBrews) {
        try {
          const synced = await api.syncBeanBrews();
          setBeans(synced.beans);
          if (synced.synced_count > 0) {
            setInfo(
              t("beans.autoDeducted").replace(
                "{n}",
                String(synced.synced_count),
              ),
            );
          }
          return synced.beans;
        } catch {
          // Fall back to read-only list if sync endpoint is unavailable.
        }
      }
      const listed = await api.listBeans();
      setBeans(listed.beans);
      return listed.beans;
    } catch {
      // Bean inventory failures must never break recipe browsing.
      return [] as BeanRecord[];
    } finally {
      setBeansLoading(false);
    }
  }, [t]);

  const loadList = useCallback(async () => {
    setError(null);
    setLoading(true);
    try {
      const list = listAllLocalRecipes().map(toRecipeRecord);
      const remote: RecipeRecord[] = [];
      if (!isStaticDeploy()) {
        for (let offset = 0; ; offset += 500) {
          const page = await api.listRecipes({
            limit: 500,
            offset,
            include_archived: true,
          });
          remote.push(...page.recipes);
          if (page.recipes.length < 500) break;
        }
      }
      hostByIdRef.current = new Map(remote.map((r) => [r.recipe_id, r]));
      setLocalRecipes(list);
      setAllHostRecipes(remote);

      if (!hideOfficialExplicitRef.current) {
        const merged = mergeRecipeLibrary(remote, list);
        const hasNonOfficial = merged.some((r) => r.source !== "official");
        setHideOfficial(hasNonOfficial);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  const refreshAll = useCallback(
    async (opts?: { syncBrews?: boolean }) => {
      await Promise.all([loadList(), loadBeans(opts)]);
    },
    [loadList, loadBeans],
  );

  const openDetail = useCallback(
    (recipeId: string, opts?: { quietMissing?: boolean }) => {
      setRandomOpen(false);
      activeSelectedRef.current = recipeId;
      setSelectedId(recipeId);
      const remote = hostByIdRef.current.get(recipeId);
      if (remote) {
        setDetail(remote);
        setLatest(remote.latest_revision ?? null);
        setLocalEntry(null);
        setError(null);
        return;
      }
      const entry = getLocalRecipe(recipeId);
      if (!entry) {
        activeSelectedRef.current = null;
        setSelectedId(null);
        setDetail(null);
        setLatest(null);
        setLocalEntry(null);
        if (!opts?.quietMissing) {
          setError(t("recipes.notFound"));
        }
        return;
      }
      setDetail(toRecipeRecord(entry));
      setLatest(toLatestRevision(entry));
      setLocalEntry(entry);
      setError(null);
    },
    [t],
  );

  useEffect(() => {
    void refreshAll({ syncBrews: !isStaticDeploy() });
  }, [refreshAll]);

  // Default to "beans" view once after initial load if self-hosted and beans exist.
  useEffect(() => {
    if (loading || beansLoading || initialViewPickedRef.current) return;
    initialViewPickedRef.current = true;
    if (
      !staticDeploy &&
      beans.length > 0 &&
      !searchParams.has("selected")
    ) {
      setViewMode("beans");
    }
  }, [loading, beansLoading, staticDeploy, beans.length, searchParams]);

  // URL ?selected= / ?random=1 handling — wait for both recipes AND beans.
  useEffect(() => {
    if (loading || beansLoading) return;
    const sel = searchParams.get("selected");
    if (sel) {
      setRandomOpen(false);
      openDetail(sel);
      if (searchParams.has("random")) {
        const next = new URLSearchParams(searchParams);
        next.delete("random");
        setSearchParams(next, { replace: true });
      }
      return;
    }
    if (searchParams.get("random") === "1") {
      const next = new URLSearchParams(searchParams);
      next.delete("random");
      setSearchParams(next, { replace: true });
      if (randomPool.length > 0 && cloudBusyRef.current == null) {
        activeSelectedRef.current = null;
        setSelectedId(null);
        setDetail(null);
        setLatest(null);
        setLocalEntry(null);
        setDetailMenuOpen(false);
        setBrewTarget(null);
        setRandomOpen(true);
      }
    }
  }, [
    searchParams,
    loading,
    beansLoading,
    openDetail,
    setSearchParams,
    recipes.length,
    randomPool.length,
  ]);

  const content: RecipeContent | null = latest?.content ?? null;
  const detailIsXpod =
    detail != null && isNonExecutableXpodRecipe(content, detail.metadata);
  const detailXpodExtracted = useMemo(
    () => (detail && detailIsXpod ? extractXpodRecipeFromRecord(detail) : null),
    [detail, detailIsXpod],
  );
  const detailXpodMatchedBean = useMemo(() => {
    if (!detailXpodExtracted) return null;
    const byXid = findBeanByXpodXid(beans, detailXpodExtracted.xpod_xid);
    if (byXid) return byXid;
    return (
      beans.find(
        (b) => b.xpod_recipe?.name === detailXpodExtracted.xpod_recipe.name,
      ) ?? null
    );
  }, [beans, detailXpodExtracted]);

  useEffect(() => {
    if (!detail || !detailIsXpod) {
      setXpodBindBeanId("");
      return;
    }
    if (detailXpodMatchedBean) {
      setXpodBindBeanId(detailXpodMatchedBean.bean_id);
    } else {
      setXpodBindBeanId((prev) =>
        prev && beans.some((b) => b.bean_id === prev) ? prev : "",
      );
    }
  }, [detail, detailIsXpod, detailXpodMatchedBean, beans]);

  const closeDetail = () => {
    activeSelectedRef.current = null;
    setSelectedId(null);
    setDetail(null);
    setLatest(null);
    setLocalEntry(null);
    setDetailMenuOpen(false);
    if (searchParams.has("selected")) setSearchParams({}, { replace: true });
  };
  const openRandom = () => {
    closeDetail();
    setBrewTarget(null);
    setRandomOpen(true);
  };

  const canBrewContent =
    content != null &&
    !detailIsXpod &&
    (isCoffeeContent(content) || isTeaContent(content));
  const canBrew =
    canBrewContent && (driver === "web-bluetooth" || driver === "bridge");

  const effectiveInStockFilter =
    !staticDeploy &&
    inStockOnly &&
    kindFilter !== "tea" &&
    kindFilter !== "xpod" &&
    beanIndex.inStockRecipeIds.size > 0;

  const filteredRecipes = useMemo(() => {
    const q = query.trim().toLowerCase();
    return recipes.filter((r) => {
      const c =
        (r.latest_revision?.content as RecipeContent | undefined) ??
        getLocalRecipe(r.recipe_id)?.content;
      const isXpod = isNonExecutableXpodRecipe(c, r.metadata);
      // Selecting xPod explicitly bypasses hideOfficial so synced official
      // capsule recipes are immediately discoverable.
      if (kindFilter === "xpod") {
        if (!isXpod) return false;
      } else {
        if (hideOfficial && r.source === "official") return false;
        if (
          effectiveInStockFilter &&
          !beanIndex.inStockRecipeIds.has(r.recipe_id)
        ) {
          return false;
        }
        if (kindFilter === "tea") {
          if (!c || !isTeaContent(c)) return false;
        } else if (kindFilter === "coffee") {
          if (!c || !isCoffeeContent(c)) return false;
        }
      }
      if (!q) return true;
      const name = (r.name || (c ? recipeDisplayName(c) : "")).toLowerCase();
      const id = r.recipe_id.toLowerCase();
      const kind = String(r.kind || "").toLowerCase();
      const note =
        c && isCoffeeContent(c) && c.note ? String(c.note).toLowerCase() : "";
      return (
        name.includes(q) || id.includes(q) || kind.includes(q) || note.includes(q)
      );
    });
  }, [
    recipes,
    hideOfficial,
    effectiveInStockFilter,
    beanIndex.inStockRecipeIds,
    kindFilter,
    query,
  ]);

  const handleToggleHideOfficial = () => {
    hideOfficialExplicitRef.current = true;
    setHideOfficial((prev) => {
      const next = !prev;
      writeHideOfficialPref(next);
      return next;
    });
  };

  const requireCreds = async () => {
    const creds = await getAccountCredentials();
    if (!creds) throw new CloudError(t("cloud.needSettings"));
    return creds;
  };

  const detailCloud = getRecipeCloudState(detail, localEntry);
  const detailHostRecord = detail ? hostById.get(detail.recipe_id) : undefined;
  const detailIsHost = Boolean(detailHostRecord);
  const detailIsArchived = Boolean(detail?.archived_at);
  const detailCanLinkBean =
    !staticDeploy &&
    detail != null &&
    detailIsHost &&
    !detailIsArchived &&
    !detailIsXpod &&
    detail.source !== "official" &&
    content != null &&
    isCoffeeContent(content);

  const runCloud = async (label: string, fn: () => Promise<void>) => {
    setError(null);
    setInfo(null);
    setCloudBusy(label);
    try {
      await fn();
      await loadList();
      const activeId = activeSelectedRef.current;
      if (
        activeId &&
        (hostByIdRef.current.has(activeId) || getLocalRecipe(activeId))
      ) {
        openDetail(activeId, { quietMissing: true });
      } else if (activeId) {
        activeSelectedRef.current = null;
        setSelectedId(null);
        setDetail(null);
        setLatest(null);
        setLocalEntry(null);
      }
    } catch (e) {
      if (e instanceof CloudError && e.code === "not_on_account") {
        setError(t("cloud.notOnAccount"));
      } else {
        setError(
          e instanceof CloudError
            ? cloudErrorMessage(e, t)
            : e instanceof Error
              ? e.message
              : String(e),
        );
      }
    } finally {
      setCloudBusy(null);
    }
  };

  const onSync = () =>
    void runCloud("sync", async () => {
      const creds = await requireCreds();
      const stats = await syncCloudRecipesTwoWay({
        creds,
        includeHistory: true,
        staticMode: isStaticDeploy(),
      });
      setInfo(formatTwoWaySyncSummary(stats, t));
    });

  const onPush = () =>
    void runCloud("push", async () => {
      const creds = await requireCreds();
      if (!content) throw new CloudError(t("cloud.noRecipe"));
      const normalizedContent = isCoffeeContent(content)
        ? applyCoffeeGrinderRpm(content)
        : content;
      const result = await pushCloudRecipe({
        email: creds.email,
        password: creds.password,
        region: creds.region,
        content: normalizedContent,
        confirmWrite: CLOUD_WRITE_CONFIRM,
        languageType: creds.languageType,
      });
      const baseMsg =
        result.status === "already-present"
          ? t("cloud.alreadyPresentSimple")
          : t("cloud.createdSimple");
      setInfo(baseMsg);

      if (result.remote_table_id != null && result.remote_table_id > 0) {
        if (detail && hostByIdRef.current.has(detail.recipe_id)) {
          await api.setRecipeCloudMeta(detail.recipe_id, {
            table_id: result.remote_table_id,
            region: creds.region,
            share_link: detailCloud.shareLink,
          });
          deleteUserRecipe(`cloud:${creds.region}:${result.remote_table_id}`);
        } else if (localEntry) {
          const promoted = promoteLocalToCloudOwned(localEntry.recipe_id, {
            content: normalizedContent,
            tableId: result.remote_table_id,
            region: creds.region,
            shareLink: localEntry.share_link,
            shareAuthor: localEntry.share_author,
          });
          openDetail(promoted.recipe_id);
        }
      }
    });

  const onDeleteCloud = () =>
    void runCloud("delete", async () => {
      const creds = await requireCreds();
      const tableId = detailCloud.ownedTableId;
      if (tableId == null || !detailCloud.isOwned) {
        throw new CloudError(t("cloud.needTableId"));
      }
      if (
        typeof window !== "undefined" &&
        !window.confirm(t("cloud.deleteConfirm"))
      ) {
        return;
      }
      const isHostDetail = Boolean(
        detail && hostByIdRef.current.has(detail.recipe_id),
      );
      const cloudRegion = detailCloud.region ?? creds.region;
      try {
        await deleteCloudRecipe({
          email: creds.email,
          password: creds.password,
          region: cloudRegion,
          tableId,
          confirmDelete: CLOUD_DELETE_CONFIRM,
          expectedName: isHostDetail ? undefined : localEntry?.name,
          languageType: creds.languageType,
        });
      } catch (e) {
        if (
          e instanceof CloudError &&
          e.code === "not_on_account" &&
          isHostDetail &&
          detail
        ) {
          await api.setRecipeCloudMeta(detail.recipe_id, {
            table_id: null,
            region: null,
            share_link: null,
          });
          deleteUserRecipe(`cloud:${cloudRegion}:${tableId}`);
          setInfo(t("cloud.deletedUnlinkedHost"));
          return;
        }
        throw e;
      }
      if (isHostDetail && detail) {
        await api.setRecipeCloudMeta(detail.recipe_id, {
          table_id: null,
          region: null,
          share_link: null,
        });
        deleteUserRecipe(`cloud:${cloudRegion}:${tableId}`);
        setInfo(t("cloud.deletedUnlinkedHost"));
        return;
      }
      setInfo(t("cloud.deleted"));
      if (localEntry) {
        deleteUserRecipe(localEntry.recipe_id);
        activeSelectedRef.current = null;
        setSelectedId(null);
        setDetail(null);
        setLatest(null);
        setLocalEntry(null);
      }
    });

  const onImportShare = () =>
    void runCloud("share-import", async () => {
      const entry = await importShareLink(shareInput.trim());
      setShareInput("");
      setInfo(
        t("share.importDone").replace("{name}", entry.name) +
          (entry.share_author
            ? ` · ${t("share.fromAuthor").replace("{author}", entry.share_author)}`
            : ""),
      );
      openDetail(entry.recipe_id);
    });

  const onCreateShare = () =>
    void runCloud("share-create", async () => {
      const creds = await requireCreds();
      const tableId = detailCloud.ownedTableId;
      if (tableId == null) throw new CloudError(t("share.needTableId"));
      const region = detailCloud.region ?? creds.region;
      const result = await createCloudShareLink({
        email: creds.email,
        password: creds.password,
        region,
        tableId,
        existingShareLink: detailCloud.shareLink,
        languageType: creds.languageType,
      });
      if (
        detail &&
        hostByIdRef.current.has(detail.recipe_id) &&
        detailCloud.isOwned
      ) {
        await api.setRecipeCloudMeta(detail.recipe_id, {
          table_id: tableId,
          region,
          share_link: result.share_link,
        });
      } else if (localEntry) {
        saveUserRecipe(localEntry.content, {
          recipeId: localEntry.recipe_id,
          source: localEntry.source,
          tableId,
          region,
          origin: localEntry.origin,
          shareLink: result.share_link,
          shareAuthor: localEntry.share_author,
        });
        openDetail(localEntry.recipe_id);
      }
      try {
        await navigator.clipboard.writeText(result.share_link);
        setInfo(
          t("share.createDoneCopied").replace("{link}", result.share_link),
        );
      } catch {
        setInfo(t("share.createDone").replace("{link}", result.share_link));
      }
    });

  const onCopyShare = async () => {
    const link = detailCloud.shareLink;
    if (!link) {
      setError(t("share.noLinkYet"));
      return;
    }
    try {
      await navigator.clipboard.writeText(link);
      setInfo(t("share.copied"));
    } catch {
      setInfo(link);
    }
  };

  const onUpdateCloud = () =>
    void runCloud("update", async () => {
      const creds = await requireCreds();
      if (!content) throw new CloudError(t("cloud.noRecipe"));
      const tableId = detailCloud.ownedTableId;
      if (tableId == null || !detailCloud.isOwned) {
        throw new CloudError(t("cloud.needTableId"));
      }
      if (
        typeof window !== "undefined" &&
        !window.confirm(t("cloud.updateConfirm"))
      ) {
        return;
      }
      const isHostDetail = Boolean(
        detail && hostByIdRef.current.has(detail.recipe_id),
      );
      const cloudRegion = detailCloud.region ?? creds.region;
      const normalizedContent = isCoffeeContent(content)
        ? applyCoffeeGrinderRpm(content)
        : content;
      const result = await updateCloudRecipe({
        email: creds.email,
        password: creds.password,
        region: cloudRegion,
        tableId,
        content: normalizedContent,
        expectedName: isHostDetail ? undefined : localEntry?.name,
        languageType: creds.languageType,
      });
      setInfo(t("cloud.updated"));
      if (
        isHostDetail &&
        detail &&
        result.remote_table_id != null &&
        result.remote_table_id > 0
      ) {
        await api.setRecipeCloudMeta(detail.recipe_id, {
          table_id: result.remote_table_id,
          region: cloudRegion,
          share_link: null,
        });
        deleteUserRecipe(`cloud:${cloudRegion}:${tableId}`);
        deleteUserRecipe(`cloud:${cloudRegion}:${result.remote_table_id}`);
      } else if (localEntry) {
        if (result.remote_table_id != null && result.remote_table_id > 0) {
          const promoted = promoteLocalToCloudOwned(localEntry.recipe_id, {
            content: normalizedContent,
            tableId: result.remote_table_id,
            region: cloudRegion,
            shareLink: null,
            shareAuthor: localEntry.share_author,
          });
          openDetail(promoted.recipe_id);
        } else {
          saveUserRecipe(normalizedContent, {
            recipeId: localEntry.recipe_id,
            source:
              localEntry.source === "official" ? "user" : localEntry.source,
            tableId: result.remote_table_id,
            region: cloudRegion,
            origin: "created",
            shareLink: null,
          });
        }
      }
    });

  const onDeleteLocal = () => {
    if (!localEntry || localEntry.source === "official") return;
    if (
      typeof window !== "undefined" &&
      !window.confirm(t("recipes.deleteLocalConfirm"))
    ) {
      return;
    }
    deleteUserRecipe(localEntry.recipe_id);
    setError(null);
    setInfo(t("recipes.deletedLocal"));
    activeSelectedRef.current = null;
    setSelectedId(null);
    setDetail(null);
    setLatest(null);
    setLocalEntry(null);
    void loadList();
  };

  const archiveRecipeRecord = async (recipe: RecipeRecord) => {
    const rev = recipe.latest_revision;
    if (!rev) return;
    setError(null);
    setArchiveBusyId(recipe.recipe_id);
    try {
      await api.archiveRecipe(recipe.recipe_id, rev.revision_id);
      deleteUserRecipe(recipe.recipe_id);
      if (selectedId === recipe.recipe_id) {
        closeDetail();
      }
      setInfo(t("recipes.archivedToast").replace("{name}", recipe.name));
      await loadList();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setArchiveBusyId(null);
    }
  };

  const restoreRecipeRecord = async (recipe: RecipeRecord) => {
    const rev = recipe.latest_revision;
    if (!rev) return;
    setError(null);
    setArchiveBusyId(recipe.recipe_id);
    try {
      await api.restoreRecipe(recipe.recipe_id, rev.revision_id);
      if (selectedId === recipe.recipe_id) {
        closeDetail();
      }
      setInfo(t("recipes.restoredToast").replace("{name}", recipe.name));
      await loadList();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setArchiveBusyId(null);
    }
  };

  const handleLinkRecipeBean = async (
    recipeId: string,
    beanId: string | null,
  ) => {
    setError(null);
    setBeanLinkBusy(true);
    try {
      const res = await api.setRecipeBean(recipeId, beanId);
      const updated = res?.recipe;
      if (updated) {
        hostByIdRef.current.set(updated.recipe_id, updated);
        setAllHostRecipes((prev) =>
          prev.map((r) => (r.recipe_id === updated.recipe_id ? updated : r)),
        );
        if (activeSelectedRef.current === updated.recipe_id) {
          setDetail(updated);
          if (updated.latest_revision) setLatest(updated.latest_revision);
        }
      }
      await refreshAll();
      if (activeSelectedRef.current === recipeId) {
        openDetail(recipeId, { quietMissing: true });
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBeanLinkBusy(false);
    }
  };

  const handleQuickBeanStatus = async (
    bean: BeanRecord,
    status: BeanStatus,
  ) => {
    setError(null);
    try {
      await api.updateBean(bean.bean_id, { status });
      await loadBeans();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleQuickBeanConsume = async (bean: BeanRecord, grams: number) => {
    setError(null);
    try {
      const res = await api.consumeBean(bean.bean_id, { grams });
      setBeans((prev) =>
        prev.map((b) => (b.bean_id === res.bean.bean_id ? res.bean : b)),
      );
      if (!res.skipped_untracked && res.deducted_g > 0) {
        if (isPackTrackedBean(bean) && grams === bean.pack_size_g) {
          setInfo(
            t("beans.deductedPackToast")
              .replace("{name}", bean.name)
              .replace("{unit}", bean.pack_unit!.trim()),
          );
        } else {
          setInfo(
            t("beans.deductedToast")
              .replace("{name}", bean.name)
              .replace("{g}", String(res.deducted_g)),
          );
        }
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const onImportFile = async (file: File) => {
    setError(null);
    setInfo(null);
    try {
      const text = await file.text();
      const result = importRecipesFromJson(text);
      if (result.errors.length) {
        setError(result.errors.slice(0, 3).join("; "));
      }
      setInfo(
        t("recipes.importDone").replace("{n}", String(result.imported)),
      );
      void loadList();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const findMatchedBeanForXpodRecipe = useCallback(
    (recipe: RecipeRecord): BeanRecord | null => {
      const extracted = extractXpodRecipeFromRecord(recipe);
      if (!extracted) return null;
      const byXid = findBeanByXpodXid(beans, extracted.xpod_xid);
      if (byXid) return byXid;
      return (
        beans.find((b) => b.xpod_recipe?.name === extracted.xpod_recipe.name) ??
        null
      );
    },
    [beans],
  );

  const openXpodBeanBrew = useCallback((bean: BeanRecord) => {
    if (!bean.xpod_recipe) return;
    setBrewTarget({
      recipeRevisionId: `xpod:${bean.bean_id}:rev1`,
      content: xpodRecipeToCoffeeContent(bean.xpod_recipe),
      recipeName: bean.xpod_recipe.name,
      beanId: bean.bean_id,
      metadata: { executable: false, xpod_xid: bean.xpod_xid },
      defaultUseXpodCup: true,
    });
  }, []);

  const openXpodRecipeBrew = useCallback(
    (recipe: RecipeRecord, targetContent?: RecipeContent) => {
      const rev = recipe.latest_revision;
      const c = targetContent ?? rev?.content;
      if (!c) return;
      const matchedBean = findMatchedBeanForXpodRecipe(recipe);
      setBrewTarget({
        recipeRevisionId: rev?.revision_id ?? `xpod:${recipe.recipe_id}:rev1`,
        content: c,
        recipeName: recipe.name,
        beanId: matchedBean?.bean_id ?? null,
        metadata: recipe.metadata,
        defaultUseXpodCup: true,
      });
    },
    [findMatchedBeanForXpodRecipe],
  );

  const openBrew = (recipe: RecipeRecord, targetContent?: RecipeContent) => {
    const rev = recipe.latest_revision;
    const c = targetContent ?? rev?.content;
    if (!rev || !c) return;
    if (isNonExecutableXpodRecipe(c, recipe.metadata)) {
      openXpodRecipeBrew(recipe, c);
      return;
    }
    const linkedBeanId = recipeBeanId(recipe);
    const linkedBean = linkedBeanId ? beanIndex.byId.get(linkedBeanId) : null;
    setBrewTarget({
      recipeRevisionId: rev.revision_id,
      content: c,
      recipeName: recipe.name,
      beanId: linkedBeanId,
      metadata: recipe.metadata,
      defaultUseXpodCup: Boolean(
        linkedBean?.xpod_xid || linkedBean?.xpod_recipe,
      ),
    });
  };

  const handleBindXpodToBean = async () => {
    if (!detailXpodExtracted || !xpodBindBeanId || xpodBindBusy) return;
    const targetBean = beans.find((b) => b.bean_id === xpodBindBeanId);
    if (!targetBean) return;
    setError(null);
    setInfo(null);
    setXpodBindBusy(true);
    const validXid = normalizeWireXpodXid(detailXpodExtracted.xpod_xid);
    const includeXid = Boolean(validXid && !targetBean.xpod_xid);
    try {
      await api.updateBean(targetBean.bean_id, {
        xpod_recipe: detailXpodExtracted.xpod_recipe,
        ...(includeXid && validXid ? { xpod_xid: validXid } : {}),
      });
      setInfo(
        t("recipes.xpodBoundToast").replace("{name}", targetBean.name),
      );
      await loadBeans();
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && includeXid && validXid) {
        try {
          await api.updateBean(targetBean.bean_id, {
            xpod_recipe: detailXpodExtracted.xpod_recipe,
          });
          setInfo(
            t("recipes.xpodBoundXidConflictToast")
              .replace("{name}", targetBean.name)
              .replace("{xid}", validXid),
          );
          await loadBeans();
        } catch (retryErr) {
          setError(
            retryErr instanceof Error ? retryErr.message : String(retryErr),
          );
        }
      } else {
        setError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      setXpodBindBusy(false);
    }
  };

  const handleCreateXpodBean = () => {
    if (!detailXpodExtracted) return;
    const preset: BeanCreatePreset = {
      name: detailXpodExtracted.xpod_recipe.name,
      pack_unit: locale === "en" ? "pod" : "发",
      pack_size_g: detailXpodExtracted.defaultPackSizeG,
      xpod_xid: detailXpodExtracted.xpod_xid,
      xpod_recipe: detailXpodExtracted.xpod_recipe,
    };
    closeDetail();
    setEditingBean(null);
    setBeanCreatePreset(preset);
    setBeanDialogOpen(true);
  };

  const renderBadges = (r: RecipeRecord, local?: LocalRecipeEntry | null) => {
    const source =
      r.source === "web-design" ||
      r.latest_revision?.provenance?.source === "design"
        ? "design"
        : String(r.source ?? "");
    const cloudState = getRecipeCloudState(r, local);
    const linkedBeanId = recipeBeanId(r);
    const linkedBean = linkedBeanId ? beanIndex.byId.get(linkedBeanId) : null;
    const badgeContent =
      (r.latest_revision?.content as RecipeContent | undefined) ??
      local?.content;
    const isXpodBadge = isNonExecutableXpodRecipe(badgeContent, r.metadata);
    return (
      <div className="flex flex-wrap items-center gap-1.5">
        <StatusPill
          tone={
            source === "official"
              ? "blue"
              : source === "shared"
                ? "amber"
                : source === "design"
                  ? "green"
                  : "neutral"
          }
        >
          {source === "official"
            ? t("recipes.official")
            : source === "shared"
              ? t("recipes.shared")
              : source === "design"
                ? t("recipes.design")
                : t("recipes.user")}
        </StatusPill>
        {isXpodBadge ? (
          <StatusPill tone="amber">xPod</StatusPill>
        ) : null}
        {source !== "official" && cloudState.isOwned ? (
          <StatusPill tone="blue">{t("recipes.syncedApp")}</StatusPill>
        ) : null}
        {linkedBean ? (
          <StatusPill tone={isBeanAvailable(linkedBean) ? "green" : "neutral"}>
            <span className="max-w-28 truncate">{linkedBean.name}</span>
          </StatusPill>
        ) : null}
      </div>
    );
  };

  const viewOptions: Array<{ value: ViewMode; label: string }> = [
    {
      value: "beans",
      label: `${t("beans.tabTitle")} (${availableBeansCount})`,
    },
    { value: "recipes", label: t("recipes.tabAll") },
    ...(!staticDeploy
      ? [
          {
            value: "archived" as const,
            label: `${t("recipes.tabArchived")} (${archivedHostRecipes.length})`,
          },
        ]
      : []),
  ];

  return (
    <div className="min-w-0">
      <PageHeader
        title={t("recipes.title")}
        description={t("recipes.desc")}
        actions={
          <div className="flex flex-wrap items-center gap-1">
            <Button
              size="sm"
              variant="brand"
              data-testid="recipes-random-btn"
              disabled={
                loading || cloudBusy != null || randomPool.length === 0
              }
              onClick={openRandom}
            >
              <Dices className="h-3.5 w-3.5" aria-hidden />
              {t("recipes.random")}
            </Button>
            <Link
              to="/recipes/edit"
              className="inline-flex h-8 items-center gap-1.5 rounded-full bg-[var(--color-cta-bg)] px-3 text-xs font-medium text-[var(--color-cta-fg)] hover:bg-[var(--color-cta-hover)]"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden />
              {t("recipes.new")}
            </Link>
            <IconButton
              label={t("recipes.refresh")}
              onClick={() => void refreshAll({ syncBrews: !staticDeploy })}
            >
              <RefreshCw className="h-4 w-4" aria-hidden />
            </IconButton>
          </div>
        }
      />

      {error ? (
        <Alert tone="red" className="mb-4 break-words">
          {error}
        </Alert>
      ) : null}
      {info ? (
        <Alert tone="green" className="mb-4 break-words">
          {info}
        </Alert>
      ) : null}

      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <div data-testid="recipes-view-tabs" className="max-w-full">
          <Segmented
            ariaLabel={t("recipes.viewTabsLabel")}
            value={viewMode}
            onChange={(next) => {
              initialViewPickedRef.current = true;
              setViewMode(next);
            }}
            options={viewOptions}
          />
        </div>
      </div>

      {viewMode === "beans" ? (
        <BeanStashPanel
          beans={beans}
          activeHostRecipes={activeHostRecipes}
          loading={beansLoading}
          isStatic={staticDeploy}
          onCreateBean={() => {
            setEditingBean(null);
            setBeanCreatePreset(null);
            setBeanDialogOpen(true);
          }}
          onEditBean={(bean) => {
            setEditingBean(bean);
            setBeanCreatePreset(null);
            setBeanDialogOpen(true);
          }}
          onQuickStatus={handleQuickBeanStatus}
          onQuickConsume={handleQuickBeanConsume}
          onLinkRecipe={handleLinkRecipeBean}
          onBrewRecipe={(r) => openBrew(r)}
          onBrewXpodBean={openXpodBeanBrew}
          onOpenRecipeDetail={(rid) => openDetail(rid)}
        />
      ) : viewMode === "archived" ? (
        <Panel
          title={`${t("recipes.tabArchived")} (${archivedHostRecipes.length})`}
        >
          {loading ? (
            <Spinner label={t("common.loading")} />
          ) : archivedHostRecipes.length === 0 ? (
            <EmptyState
              title={t("recipes.archivedEmpty")}
              description={t("recipes.archivedEmptyHint")}
              showMachine={false}
            />
          ) : (
            <ul
              className="grid items-stretch gap-4 sm:grid-cols-2 xl:grid-cols-3"
              data-testid="archived-recipe-grid"
            >
              {archivedHostRecipes.map((r) => {
                const c = r.latest_revision?.content as
                  | RecipeContent
                  | undefined;
                return (
                  <li key={r.recipe_id} className="min-w-0">
                    {c ? (
                      <RecipeCard
                        name={r.name}
                        content={c}
                        compact
                        badge={
                          <StatusPill tone="neutral">
                            {t("recipes.archivedBadge")}
                          </StatusPill>
                        }
                      >
                        <div className="flex flex-wrap gap-2">
                          <Button
                            variant="primary"
                            size="sm"
                            data-testid="restore-recipe-btn"
                            disabled={
                              !r.latest_revision ||
                              archiveBusyId === r.recipe_id
                            }
                            onClick={() => void restoreRecipeRecord(r)}
                          >
                            <RotateCcw className="h-3.5 w-3.5" aria-hidden />
                            {t("recipes.restore")}
                          </Button>
                          <Button
                            size="sm"
                            onClick={() => openDetail(r.recipe_id)}
                          >
                            {t("recipeCard.details")}
                          </Button>
                        </div>
                      </RecipeCard>
                    ) : (
                      <Panel title={r.name}>
                        <Button
                          size="sm"
                          onClick={() => openDetail(r.recipe_id)}
                        >
                          {t("recipeCard.details")}
                        </Button>
                      </Panel>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </Panel>
      ) : (
        <>
          <div className="mb-4 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant="secondary"
                disabled={cloudBusy != null}
                onClick={onSync}
              >
                <Cloud className="h-3.5 w-3.5" aria-hidden />
                {cloudBusy === "sync" ? t("common.loading") : t("cloud.sync")}
              </Button>
              <Button
                size="sm"
                variant="secondary"
                onClick={() =>
                  downloadText(
                    `xbloom-recipes-${new Date().toISOString().slice(0, 10)}.json`,
                    exportRecipesJson(
                      recipes
                        .filter(
                          (recipe) =>
                            recipe.source !== "official" &&
                            recipe.latest_revision,
                        )
                        .map((recipe) => ({
                          recipe_id: recipe.recipe_id,
                          name: recipe.name,
                          kind: recipe.kind,
                          source: recipe.source,
                          content: recipe.latest_revision!.content,
                        })),
                    ),
                  )
                }
              >
                <Download className="h-3.5 w-3.5" aria-hidden />
                {t("recipes.exportAll")}
              </Button>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => fileRef.current?.click()}
              >
                <Upload className="h-3.5 w-3.5" aria-hidden />
                {t("recipes.import")}
              </Button>
              <input
                ref={fileRef}
                type="file"
                accept="application/json,.json"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void onImportFile(f);
                  e.target.value = "";
                }}
              />
            </div>

            <div className="flex min-w-0 flex-1 items-center gap-2 sm:max-w-md">
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <Link2 className="h-4 w-4 shrink-0 text-ink-faint" aria-hidden />
                <TextInput
                  className="min-w-0 flex-1"
                  value={shareInput}
                  onChange={(e) => setShareInput(e.target.value)}
                  placeholder={t("share.importPlaceholder")}
                  aria-label={t("share.importPlaceholder")}
                />
              </div>
              <Button
                size="sm"
                variant="brand"
                disabled={cloudBusy != null || !shareInput.trim()}
                onClick={onImportShare}
              >
                {cloudBusy === "share-import"
                  ? t("common.loading")
                  : t("share.import")}
              </Button>
            </div>
          </div>

          <div className="mb-4 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
            <div className="flex flex-wrap items-center gap-2">
              <Segmented
                ariaLabel={t("recipes.filterKind")}
                value={kindFilter === "xpod" ? "all" : kindFilter}
                onChange={(val) => setKindFilter(val)}
                options={[
                  { value: "all", label: t("recipes.filterAll") },
                  { value: "coffee", label: t("recipes.filterCoffee") },
                  { value: "tea", label: t("recipes.filterTea") },
                ]}
              />
              {xpodRecipesCount > 0 ? (
                <button
                  type="button"
                  aria-pressed={kindFilter === "xpod"}
                  data-testid="recipes-filter-xpod"
                  onClick={() =>
                    setKindFilter((prev) => (prev === "xpod" ? "all" : "xpod"))
                  }
                  className={cx(
                    "inline-flex h-8 items-center gap-1 rounded-full border px-3 text-xs font-medium transition-colors",
                    "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40",
                    kindFilter === "xpod"
                      ? "border-brand/50 bg-brand/15 text-brand-soft"
                      : "border-line bg-surface-2 text-ink-muted hover:text-ink",
                  )}
                >
                  <Radio className="h-3 w-3" aria-hidden />
                  {t("recipes.filterXpod").replace(
                    "{n}",
                    String(xpodRecipesCount),
                  )}
                </button>
              ) : null}
              <button
                type="button"
                aria-pressed={hideOfficial}
                data-testid="recipes-hide-official"
                onClick={handleToggleHideOfficial}
                className={cx(
                  "inline-flex h-8 items-center rounded-full border px-3 text-xs font-medium transition-colors",
                  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40",
                  hideOfficial
                    ? "border-brand/50 bg-brand/15 text-brand-soft"
                    : "border-line bg-surface-2 text-ink-muted hover:text-ink",
                )}
              >
                {t("recipes.hideOfficial")}
              </button>
              {!staticDeploy &&
              beanIndex.inStockRecipeIds.size > 0 &&
              kindFilter !== "tea" &&
              kindFilter !== "xpod" ? (
                <button
                  type="button"
                  aria-pressed={inStockOnly}
                  data-testid="recipes-instock-only"
                  onClick={() => setInStockOnly((v) => !v)}
                  className={cx(
                    "inline-flex h-8 items-center rounded-full border px-3 text-xs font-medium transition-colors",
                    "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40",
                    inStockOnly
                      ? "border-accent-green/50 bg-accent-green/15 text-accent-green"
                      : "border-line bg-surface-2 text-ink-muted hover:text-ink",
                  )}
                >
                  {t("recipes.inStockOnly")}
                </button>
              ) : null}
            </div>
            <TextInput
              className="sm:max-w-xs"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("recipes.searchPlaceholder")}
              aria-label={t("recipes.searchPlaceholder")}
            />
          </div>

          <div className="space-y-4">
            <Panel
              title={`${t("recipes.title")}${
                filteredRecipes.length !== recipes.length
                  ? ` (${filteredRecipes.length}/${recipes.length})`
                  : ""
              }`}
            >
              {loading ? (
                <Spinner label={t("common.loading")} />
              ) : recipes.length === 0 ? (
                <EmptyState title={t("recipes.empty")} showMachine={false} />
              ) : filteredRecipes.length === 0 ? (
                <EmptyState
                  title={t("recipes.filterEmpty")}
                  description={t("recipes.filterEmptyHint")}
                  showMachine={false}
                />
              ) : (
                <ul
                  className="grid items-stretch gap-4 sm:grid-cols-2 xl:grid-cols-3"
                  data-testid="recipe-grid"
                >
                  {filteredRecipes.map((r) => {
                    const entry = getLocalRecipe(r.recipe_id);
                    const c = (r.latest_revision?.content ??
                      entry?.content) as RecipeContent | null;
                    const canQuickArchive =
                      !staticDeploy &&
                      hostById.has(r.recipe_id) &&
                      !r.archived_at &&
                      Boolean(r.latest_revision) &&
                      r.source !== "official";
                    const cardIsXpod = isNonExecutableXpodRecipe(c, r.metadata);
                    return (
                      <li key={r.recipe_id} className="min-w-0">
                        {c ? (
                          <RecipeCard
                            name={r.name}
                            content={c}
                            compact
                            badge={renderBadges(r, entry)}
                          >
                            <div className="flex flex-wrap items-center gap-2">
                              {cardIsXpod ? (
                                <>
                                  <Button
                                    variant="primary"
                                    size="sm"
                                    data-testid="card-xpod-brew-btn"
                                    onClick={() => openXpodRecipeBrew(r, c)}
                                  >
                                    <Play size={14} aria-hidden />
                                    {t("recipes.xpodBrewCup")}
                                  </Button>
                                  <StatusPill tone="amber">
                                    <Radio className="mr-1 h-3 w-3" aria-hidden />
                                    {t("recipes.xpodNfcBrew")}
                                  </StatusPill>
                                </>
                              ) : (
                                <Button
                                  variant="primary"
                                  size="sm"
                                  disabled={!r.latest_revision}
                                  onClick={() => openBrew(r, c)}
                                >
                                  <Play size={14} aria-hidden />
                                  {t("design.use")}
                                </Button>
                              )}
                              <Button
                                size="sm"
                                onClick={() => openDetail(r.recipe_id)}
                              >
                                {t("recipeCard.details")}
                              </Button>
                              {canQuickArchive ? (
                                <IconButton
                                  label={t("recipes.archive")}
                                  className="ml-auto h-8 w-8 text-ink-faint hover:text-accent-red"
                                  data-testid="card-archive-btn"
                                  disabled={archiveBusyId === r.recipe_id}
                                  onClick={() => void archiveRecipeRecord(r)}
                                >
                                  <Archive className="h-3.5 w-3.5" aria-hidden />
                                </IconButton>
                              ) : null}
                            </div>
                          </RecipeCard>
                        ) : (
                          <Panel title={r.name}>
                            <Button
                              size="sm"
                              onClick={() => openDetail(r.recipe_id)}
                            >
                              {t("recipeCard.details")}
                            </Button>
                          </Panel>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </Panel>

            <SlotProgrammer recipes={randomPool} />
          </div>
        </>
      )}

      <Dialog
        open={selectedId != null}
        title={t("recipeCard.details")}
        onClose={closeDetail}
        busy={
          cloudBusy != null ||
          beanLinkBusy ||
          xpodBindBusy ||
          archiveBusyId != null
        }
        size="lg"
      >
        {!detail || !latest || !content ? (
          <p className="text-sm text-ink-muted">
            {selectedId ? t("common.loading") : t("recipes.selectHint")}
          </p>
        ) : (
          <RecipeCard
            content={content}
            name={detail.name}
            badge={
              detailIsArchived ? (
                <StatusPill tone="neutral">
                  {t("recipes.archivedBadge")}
                </StatusPill>
              ) : (
                renderBadges(detail, localEntry)
              )
            }
          >
            {detailIsArchived ? (
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <Button
                  variant="primary"
                  size="sm"
                  disabled={archiveBusyId === detail.recipe_id}
                  onClick={() => void restoreRecipeRecord(detail)}
                >
                  <RotateCcw className="h-3.5 w-3.5" aria-hidden />
                  {t("recipes.restoreRecipe")}
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() =>
                    downloadText(
                      `${detail.name.replace(/\s+/g, "-")}.json`,
                      exportSingleRecipeJson(content),
                    )
                  }
                >
                  <Download className="h-3.5 w-3.5" aria-hidden />
                  {t("recipes.exportJson")}
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  className="ml-auto"
                  onClick={closeDetail}
                >
                  {t("common.close")}
                </Button>
              </div>
            ) : (
              <>
                {!staticDeploy && detailIsXpod && detailXpodExtracted ? (
                  <div className="space-y-2.5 rounded-xl border border-brand/30 bg-brand/8 p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 text-xs font-medium text-ink">
                        <Radio className="h-3.5 w-3.5 text-brand" aria-hidden />
                        <span>{t("recipes.xpodBindSection")}</span>
                      </div>
                      {detailXpodExtracted.xpod_xid ? (
                        <StatusPill tone="amber">
                          <span className="font-mono">
                            {t("recipes.xpodXidTag").replace(
                              "{xid}",
                              detailXpodExtracted.xpod_xid,
                            )}
                          </span>
                        </StatusPill>
                      ) : null}
                    </div>
                    <p className="text-xs text-ink-muted">
                      {t("recipes.xpodBindHint")}
                    </p>
                    {detailXpodMatchedBean ? (
                      <p className="text-xs text-accent-green">
                        {t("recipes.xpodBindMatched").replace(
                          "{name}",
                          detailXpodMatchedBean.name,
                        )}
                      </p>
                    ) : null}
                    <div className="flex flex-wrap items-center gap-2">
                      {beans.length > 0 ? (
                        <>
                          <Select
                            aria-label={t("recipes.xpodBindSection")}
                            className="h-8 min-w-[160px] flex-1 text-xs"
                            value={xpodBindBeanId}
                            disabled={xpodBindBusy}
                            onChange={(e) => setXpodBindBeanId(e.target.value)}
                          >
                            <option value="">
                              {t("recipes.xpodBindSelectPlaceholder")}
                            </option>
                            {beans.map((b) => (
                              <option key={b.bean_id} value={b.bean_id}>
                                {b.name}
                                {b.xpod_xid ? ` (${b.xpod_xid})` : ""}
                              </option>
                            ))}
                          </Select>
                          <Button
                            size="sm"
                            variant="primary"
                            disabled={!xpodBindBeanId || xpodBindBusy}
                            onClick={() => void handleBindXpodToBean()}
                          >
                            {xpodBindBusy
                              ? t("common.loading")
                              : t("recipes.xpodBindAction")}
                          </Button>
                        </>
                      ) : null}
                      <Button
                        size="sm"
                        variant="brand"
                        disabled={xpodBindBusy}
                        onClick={handleCreateXpodBean}
                      >
                        <Plus className="h-3.5 w-3.5" aria-hidden />
                        {t("recipes.xpodCreateAndBind")}
                      </Button>
                    </div>
                  </div>
                ) : null}

                {detailCanLinkBean && beans.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-2 rounded-xl border border-line bg-surface-2 px-3 py-2">
                    <label
                      htmlFor="detail-bean-select"
                      className="shrink-0 text-xs font-medium text-ink-muted"
                    >
                      {t("beans.linkedBeanLabel")}
                    </label>
                    <Select
                      id="detail-bean-select"
                      className="h-8 min-w-[180px] flex-1 text-xs"
                      value={recipeBeanId(detail) ?? ""}
                      disabled={beanLinkBusy}
                      onChange={(e) =>
                        void handleLinkRecipeBean(
                          detail.recipe_id,
                          e.target.value || null,
                        )
                      }
                    >
                      <option value="">{t("beans.unlinkedOption")}</option>
                      {beans.map((b) => (
                        <option key={b.bean_id} value={b.bean_id}>
                          {b.name}
                        </option>
                      ))}
                    </Select>
                  </div>
                ) : null}

                {detailCloud.shareAuthor || detailCloud.shareLink ? (
                  <div className="rounded-xl border border-line bg-surface-2 px-3 py-2 text-xs text-ink-muted">
                    {detailCloud.shareAuthor ? (
                      <div>
                        {t("share.fromAuthor").replace(
                          "{author}",
                          detailCloud.shareAuthor,
                        )}
                      </div>
                    ) : null}
                    {detailCloud.shareLink ? (
                      <div className="mt-0.5 break-all">
                        <a
                          href={detailCloud.shareLink}
                          target="_blank"
                          rel="noreferrer"
                          className="text-brand hover:underline"
                        >
                          {detailCloud.shareLink}
                        </a>
                      </div>
                    ) : null}
                  </div>
                ) : null}

                <div className="relative flex flex-wrap items-center gap-2 pt-1">
                  {detailIsXpod ? (
                    <>
                      <Button
                        variant="primary"
                        size="sm"
                        data-testid="detail-xpod-brew-btn"
                        disabled={beanLinkBusy || xpodBindBusy}
                        onClick={() => {
                          setBrewTarget({
                            recipeRevisionId: latest.revision_id,
                            content,
                            recipeName: detail.name,
                            beanId: detailXpodMatchedBean?.bean_id ?? null,
                            metadata: detail.metadata,
                            defaultUseXpodCup: true,
                          });
                          closeDetail();
                        }}
                      >
                        <Play className="h-3.5 w-3.5" aria-hidden />
                        {t("recipes.xpodBrewCup")}
                      </Button>
                      <StatusPill tone="amber">
                        <Radio className="mr-1 h-3 w-3" aria-hidden />
                        {t("recipes.xpodNfcBrew")}
                      </StatusPill>
                    </>
                  ) : (
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={!canBrew || beanLinkBusy}
                      onClick={() => {
                        setBrewTarget({
                          recipeRevisionId: latest.revision_id,
                          content,
                          recipeName: detail.name,
                          beanId: recipeBeanId(detail),
                          metadata: detail.metadata,
                        });
                        closeDetail();
                      }}
                    >
                      <Play className="h-3.5 w-3.5" aria-hidden />
                      {t("recipes.brew")}
                    </Button>
                  )}
                  <Link
                    to={`/recipes/edit?id=${encodeURIComponent(detail.recipe_id)}${detailIsHost ? "&host=1" : ""}`}
                    className="inline-flex h-8 items-center gap-1.5 rounded-full border border-line bg-surface-2 px-3 text-xs font-medium text-ink hover:bg-surface-3"
                  >
                    <Pencil className="h-3.5 w-3.5" aria-hidden />
                    {t("recipes.edit")}
                  </Link>
                  {detailCloud.shareLink ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => void onCopyShare()}
                    >
                      <Share2 className="h-3.5 w-3.5" aria-hidden />
                      {t("recipes.copyShareLink")}
                    </Button>
                  ) : detailCloud.ownedTableId != null ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={cloudBusy != null}
                      onClick={onCreateShare}
                    >
                      <Share2 className="h-3.5 w-3.5" aria-hidden />
                      {cloudBusy === "share-create"
                        ? t("common.loading")
                        : t("share.create")}
                    </Button>
                  ) : (
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={cloudBusy != null || !content}
                      onClick={onPush}
                    >
                      <CloudUpload className="h-3.5 w-3.5" aria-hidden />
                      {cloudBusy === "push"
                        ? t("common.loading")
                        : t("recipes.syncToCloud")}
                    </Button>
                  )}

                  <div className="relative ml-auto">
                    <Button
                      variant="secondary"
                      size="sm"
                      aria-label={t("recipes.moreActions")}
                      aria-expanded={detailMenuOpen}
                      onClick={() => setDetailMenuOpen((open) => !open)}
                    >
                      <MoreHorizontal className="h-3.5 w-3.5" aria-hidden />
                    </Button>
                    {detailMenuOpen ? (
                      <div className="absolute bottom-full right-0 z-20 mb-2 min-w-48 max-w-[calc(100vw-3rem)] rounded-2xl border border-line bg-surface p-1.5 shadow-xl">
                        {(detailCloud.shareLink ||
                          detailCloud.ownedTableId != null) &&
                        content ? (
                          <button
                            type="button"
                            disabled={cloudBusy != null}
                            onClick={() => {
                              setDetailMenuOpen(false);
                              onPush();
                            }}
                            className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-xs text-ink hover:bg-surface-2 disabled:opacity-50"
                          >
                            <CloudUpload
                              className="h-3.5 w-3.5 text-ink-muted"
                              aria-hidden
                            />
                            {t("recipes.syncToCloud")}
                          </button>
                        ) : null}
                        {detailCloud.shareLink &&
                        detailCloud.ownedTableId != null ? (
                          <button
                            type="button"
                            disabled={cloudBusy != null}
                            onClick={() => {
                              setDetailMenuOpen(false);
                              onCreateShare();
                            }}
                            className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-xs text-ink hover:bg-surface-2 disabled:opacity-50"
                          >
                            <Share2
                              className="h-3.5 w-3.5 text-ink-muted"
                              aria-hidden
                            />
                            {t("share.create")}
                          </button>
                        ) : null}
                        {detailCloud.isOwned ? (
                          <button
                            type="button"
                            disabled={cloudBusy != null}
                            onClick={() => {
                              setDetailMenuOpen(false);
                              onUpdateCloud();
                            }}
                            className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-xs text-ink hover:bg-surface-2 disabled:opacity-50"
                          >
                            <Cloud
                              className="h-3.5 w-3.5 text-ink-muted"
                              aria-hidden
                            />
                            {t("recipes.updateCloud")}
                          </button>
                        ) : null}
                        <button
                          type="button"
                          onClick={() => {
                            setDetailMenuOpen(false);
                            downloadText(
                              `${detail.name.replace(/\s+/g, "-")}.json`,
                              exportSingleRecipeJson(content),
                            );
                          }}
                          className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-xs text-ink hover:bg-surface-2"
                        >
                          <Download
                            className="h-3.5 w-3.5 text-ink-muted"
                            aria-hidden
                          />
                          {t("recipes.exportJson")}
                        </button>
                        {detailIsHost ? (
                          <button
                            type="button"
                            onClick={() => {
                              setDetailMenuOpen(false);
                              void archiveRecipeRecord(detail);
                            }}
                            className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-xs text-ink hover:bg-surface-2"
                          >
                            <Archive
                              className="h-3.5 w-3.5 text-ink-muted"
                              aria-hidden
                            />
                            {t("recipes.archive")}
                          </button>
                        ) : null}
                        {localEntry && localEntry.source !== "official" ? (
                          <button
                            type="button"
                            onClick={() => {
                              setDetailMenuOpen(false);
                              onDeleteLocal();
                            }}
                            className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-xs text-ink hover:bg-surface-2"
                          >
                            <Trash2
                              className="h-3.5 w-3.5 text-ink-muted"
                              aria-hidden
                            />
                            {t("recipes.deleteLocal")}
                          </button>
                        ) : null}
                        {detailCloud.isOwned ? (
                          <button
                            type="button"
                            disabled={cloudBusy != null}
                            onClick={() => {
                              setDetailMenuOpen(false);
                              onDeleteCloud();
                            }}
                            className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-xs text-accent-red hover:bg-surface-2 disabled:opacity-50"
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden />
                            {cloudBusy === "delete"
                              ? t("recipes.deleting")
                              : t("recipes.deleteCloud")}
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>

                  {!detailIsXpod && !canBrew && !canBrewContent ? (
                    <span className="text-xs text-ink-muted">
                      {t("recipes.needBrewable")}
                    </span>
                  ) : null}
                  {isCoffeeContent(content) && content.kind === "flash-brew" ? (
                    <p className="w-full text-xs text-ink-faint">
                      {t("recipes.flashHint")
                        .replace("{ice}", String(content.ice_g ?? "—"))
                        .replace(
                          "{hot}",
                          String(content.hot_water_ml ?? content.water_ml),
                        )}
                    </p>
                  ) : null}
                </div>
              </>
            )}
          </RecipeCard>
        )}
      </Dialog>

      <BeanFormDialog
        open={beanDialogOpen}
        bean={editingBean}
        preset={beanCreatePreset}
        onClose={() => {
          setBeanDialogOpen(false);
          setEditingBean(null);
          setBeanCreatePreset(null);
        }}
        onSaved={() => {
          setBeanDialogOpen(false);
          setEditingBean(null);
          setBeanCreatePreset(null);
          void refreshAll();
        }}
        onDeleted={() => {
          setBeanDialogOpen(false);
          setEditingBean(null);
          setBeanCreatePreset(null);
          void refreshAll();
        }}
      />

      <RandomRecipeDialog
        open={randomOpen}
        recipes={randomPool}
        inStockRecipeIds={beanIndex.inStockRecipeIds}
        initialMode={kindFilter === "xpod" ? "all" : kindFilter}
        initialQuery={query}
        renderBadge={(r) => renderBadges(r, getLocalRecipe(r.recipe_id))}
        onClose={() => setRandomOpen(false)}
        onBrew={(recipe, c) => {
          setRandomOpen(false);
          openBrew(recipe, c);
        }}
        onViewDetails={(recipeId) => {
          setRandomOpen(false);
          openDetail(recipeId);
        }}
      />

      <BrewConfirmDialog
        open={brewTarget != null}
        target={brewTarget}
        onClose={() => setBrewTarget(null)}
        onStarted={() => {
          setBrewTarget(null);
          navigate("/");
        }}
      />
    </div>
  );
}
