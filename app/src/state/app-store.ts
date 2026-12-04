import type {
  AppConfig,
  AppStatus,
  ConflictDetail,
  LlmUsageSummary,
  PendingProposalBundle,
  RouterAvailability,
  VaultEntry,
} from '../types';
import {
  checkAppUpdate,
  getAppStatus,
  getConfig,
  getLlmUsage,
  listPendingProposals,
  syncListConflicts,
  syncNow,
  vaultListDir,
} from '../services/tauri-bridge';
import { getNativeRecorderStatus } from '../services/voice-native';

export type ViewId = 'dictaphone' | 'proposals' | 'explorer' | 'assistant' | 'settings';
export type ThemeFamily = 'classic' | 'neumorphism';
export type ThemeVariant = 'light' | 'dark';
export type ThemeId = 'dark' | 'light' | 'neumorphism' | 'neumorphism-dark';
export type ToastVariant = 'default' | 'success' | 'warning' | 'error';

export interface ThemeVariantOption {
  variant: ThemeVariant;
  themeId: ThemeId;
  label: string;
  description: string;
  swatches: [string, string, string];
}

export interface ThemeFamilyOption {
  family: ThemeFamily;
  label: string;
  description: string;
  variants: ThemeVariantOption[];
}

export const THEME_FAMILIES: ThemeFamilyOption[] = [
  {
    family: 'classic',
    label: 'Classique',
    description: 'Design net et contrasté, épuré et lisible.',
    variants: [
      {
        variant: 'light',
        themeId: 'light',
        label: 'Clair',
        description: 'Palette lumineuse adaptée au plein jour.',
        swatches: ['#ffffff', '#f1f5f9', '#2563eb'],
      },
      {
        variant: 'dark',
        themeId: 'dark',
        label: 'Sombre',
        description: 'Palette sombre contrastée pour limiter la fatigue visuelle.',
        swatches: ['#0b1120', '#182234', '#3b82f6'],
      },
    ],
  },
  {
    family: 'neumorphism',
    label: 'Neuromorphisme',
    description: 'Surfaces douces et aérées sculptées en relief léger.',
    variants: [
      {
        variant: 'light',
        themeId: 'neumorphism',
        label: 'Clair',
        description: 'Reliefs clairs très doux et lumineux.',
        swatches: ['#eef2f7', '#d1dbe8', '#6378f6'],
      },
      {
        variant: 'dark',
        themeId: 'neumorphism-dark',
        label: 'Sombre',
        description: 'Reliefs ardoise sombres doux et reposants.',
        swatches: ['#1e2430', '#2a3346', '#8195ff'],
      },
    ],
  },
];

export interface ThemeOption {
  id: ThemeId;
  label: string;
  description: string;
  swatches: [string, string, string];
}

export const THEME_OPTIONS: ThemeOption[] = THEME_FAMILIES.flatMap((fam) =>
  fam.variants.map((v) => ({
    id: v.themeId,
    label: `${fam.label} — ${v.label}`,
    description: v.description,
    swatches: v.swatches,
  })),
);

export function isValidTheme(value: string | null | undefined): value is ThemeId {
  return (
    value === 'dark' ||
    value === 'light' ||
    value === 'neumorphism' ||
    value === 'neumorphism-dark'
  );
}

export function getThemeFamily(theme: ThemeId): ThemeFamily {
  return theme === 'neumorphism' || theme === 'neumorphism-dark' ? 'neumorphism' : 'classic';
}

export function getThemeVariant(theme: ThemeId): ThemeVariant {
  return theme === 'light' || theme === 'neumorphism' ? 'light' : 'dark';
}

export function resolveThemeId(family: ThemeFamily, variant: ThemeVariant): ThemeId {
  if (family === 'neumorphism') {
    return variant === 'dark' ? 'neumorphism-dark' : 'neumorphism';
  }
  return variant === 'light' ? 'light' : 'dark';
}

export function getThemeLabel(theme: ThemeId): string {
  return THEME_OPTIONS.find((t) => t.id === theme)?.label ?? 'Classique — Sombre';
}

export interface ConfirmOptions {
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
}

export interface PendingAudioTranscription {
  relativePath: string;
  absolutePath: string;
  mimeType: string;
  sizeBytes: number;
  previewUrl: string | null;
}

export interface SharedAppState {
  activeView: ViewId;
  theme: ThemeId;
  railCollapsed: boolean;
  status: AppStatus | null;
  config: AppConfig | null;
  configError: string | null;
  llmUsage: LlmUsageSummary | null;
  proposals: PendingProposalBundle[];
  conflicts: ConflictDetail[];
  existingThemes: string[];
  nativeVoiceSupported: boolean;
  syncing: boolean;
  syncStatus: 'idle' | 'ok' | 'warning' | 'error';
  syncStatusMessage: string;
  pendingNoteToOpen: string | null;
  pendingAudioToTranscribe: PendingAudioTranscription | null;
  lastVaultRefreshToken: number;
}

type Listener = (state: SharedAppState) => void;

let initialTheme: ThemeId = 'dark';
let initialRailCollapsed = false;
try {
  const savedTheme = localStorage.getItem('v2n-theme');
  if (isValidTheme(savedTheme)) initialTheme = savedTheme;
  initialRailCollapsed = localStorage.getItem('v2n-rail-collapsed') === '1';
} catch {
  // Ignore storage restrictions
}

const state: SharedAppState = {
  activeView: 'dictaphone',
  theme: initialTheme,
  railCollapsed: initialRailCollapsed,
  status: null,
  config: null,
  configError: null,
  llmUsage: null,
  proposals: [],
  conflicts: [],
  existingThemes: [],
  nativeVoiceSupported: false,
  syncing: false,
  syncStatus: 'idle',
  syncStatusMessage: 'Aucune synchronisation effectuée',
  pendingNoteToOpen: null,
  pendingAudioToTranscribe: null,
  lastVaultRefreshToken: 0,
};

const listeners = new Set<Listener>();
let confirmResolver: ((ok: boolean) => void) | null = null;
let initialized = false;

function notify(): void {
  const snapshot: SharedAppState = { ...state };
  for (const fn of listeners) {
    fn(snapshot);
  }
}

export function getStoreState(): SharedAppState {
  return { ...state };
}

export function subscribeStore(fn: Listener): () => void {
  listeners.add(fn);
  fn({ ...state });
  return () => {
    listeners.delete(fn);
  };
}

export function isDesktopPlatform(): boolean {
  if (state.status?.platform) {
    return state.status.platform !== 'android' && state.status.platform !== 'ios';
  }
  return !state.nativeVoiceSupported;
}

export function isAiOffline(): boolean {
  return state.status?.llm_status === 'offline_or_exhausted';
}

export function extractThemeNames(rootEntries: VaultEntry[]): string[] {
  return rootEntries
    .filter(
      (e) =>
        e.kind === 'directory' &&
        !e.name.startsWith('.') &&
        e.name !== '_inbox' &&
        e.name !== '_recordings',
    )
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b, 'fr', { sensitivity: 'base' }));
}

export function setActiveView(view: ViewId): void {
  state.activeView = view;
  const sidebar = document.querySelector<HTMLDsSidebarElement>('#v2n-sidebar');
  void sidebar?.hide();
  notify();
  if (view === 'proposals') void refreshProposals();
  if (view === 'settings') void refreshConfigAndUsage();
}

export function setTheme(theme: ThemeId): void {
  if (!isValidTheme(theme)) return;
  state.theme = theme;
  document.documentElement.setAttribute('data-theme', theme);
  const link = document.querySelector<HTMLLinkElement>('#v2n-theme-css');
  if (link) link.setAttribute('href', `/css/${theme}.css`);
  try {
    localStorage.setItem('v2n-theme', theme);
  } catch {
    // Ignore
  }
  notify();
}

export function setThemeFamily(family: ThemeFamily): void {
  const variant = getThemeVariant(state.theme);
  setTheme(resolveThemeId(family, variant));
}

export function setThemeVariant(variant: ThemeVariant): void {
  const family = getThemeFamily(state.theme);
  setTheme(resolveThemeId(family, variant));
}

export function cycleTheme(): void {
  const idx = THEME_OPTIONS.findIndex((t) => t.id === state.theme);
  const next = THEME_OPTIONS[(idx + 1) % THEME_OPTIONS.length].id;
  setTheme(next);
}

export function toggleTheme(): void {
  cycleTheme();
}

export function toggleRail(): void {
  state.railCollapsed = !state.railCollapsed;
  try {
    localStorage.setItem('v2n-rail-collapsed', state.railCollapsed ? '1' : '0');
  } catch {
    // Ignore
  }
  notify();
}

export function showToast(message: string, variant: ToastVariant = 'default'): void {
  const toaster = document.querySelector<HTMLDsToasterElement>('#v2n-toaster');
  if (!toaster) return;
  toaster.mods = variant === 'default' ? [] : [variant];
  toaster.messages = [message];
  void toaster.displayToast();
}

export function resolveConfirmModal(confirmed: boolean): void {
  const r = confirmResolver;
  confirmResolver = null;
  const modal = document.querySelector<HTMLDsModalElement>('#v2n-confirm-modal');
  if (modal && modal.shown) modal.shown = false;
  r?.(confirmed);
}

export function confirmAction(opts: ConfirmOptions): Promise<boolean> {
  if (confirmResolver) resolveConfirmModal(false);
  const modal = document.querySelector<HTMLDsModalElement>('#v2n-confirm-modal');
  const titleEl = document.querySelector<HTMLElement>('#v2n-confirm-title');
  const msgEl = document.querySelector<HTMLElement>('#v2n-confirm-message');
  const okBtn = document.querySelector<HTMLDsTriggerElement>('#v2n-confirm-ok');
  const cancelBtn = document.querySelector<HTMLDsTriggerElement>('#v2n-confirm-cancel');

  if (!modal || !titleEl || !msgEl || !okBtn || !cancelBtn) {
    return Promise.resolve(window.confirm(`${opts.title}\n\n${opts.message}`));
  }

  const okLabelEl = document.querySelector<HTMLElement>('#v2n-confirm-ok-label');
  const cancelLabelEl = document.querySelector<HTMLElement>('#v2n-confirm-cancel-label');
  titleEl.textContent = opts.title;
  msgEl.textContent = opts.message;
  const okText = opts.confirmLabel ?? 'Confirmer';
  const cancelText = opts.cancelLabel ?? 'Annuler';
  if (okLabelEl) {
    okLabelEl.textContent = okText;
  } else {
    const inner = okBtn.querySelector('button');
    if (inner) inner.textContent = okText;
  }
  if (cancelLabelEl) {
    cancelLabelEl.textContent = cancelText;
  } else {
    const inner = cancelBtn.querySelector('button');
    if (inner) inner.textContent = cancelText;
  }
  okBtn.mods = opts.danger ? ['sm', 'stl-1', 'danger'] : ['sm', 'stl-1'];
  modal.shown = true;

  return new Promise<boolean>((resolve) => {
    confirmResolver = resolve;
  });
}

export function setConfigState(cfg: AppConfig | null, error: string | null = null): void {
  state.config = cfg;
  state.configError = error;
  notify();
}

export function setLlmUsageState(usage: LlmUsageSummary | null): void {
  state.llmUsage = usage;
  notify();
}

export function setProposalsState(proposals: PendingProposalBundle[]): void {
  state.proposals = proposals;
  notify();
}

export function setConflictsState(conflicts: ConflictDetail[]): void {
  state.conflicts = conflicts;
  notify();
}

export function notifyVaultMutated(): void {
  state.lastVaultRefreshToken += 1;
  notify();
}

export function openNoteInExplorer(relPath: string): void {
  state.pendingNoteToOpen = relPath;
  state.activeView = 'explorer';
  notify();
}

export function consumePendingNoteToOpen(): string | null {
  const p = state.pendingNoteToOpen;
  state.pendingNoteToOpen = null;
  return p;
}

export function openAudioInDictaphone(audio: PendingAudioTranscription): void {
  state.pendingAudioToTranscribe = audio;
  state.activeView = 'dictaphone';
  notify();
}

export function consumePendingAudioToTranscribe(): PendingAudioTranscription | null {
  const a = state.pendingAudioToTranscribe;
  state.pendingAudioToTranscribe = null;
  return a;
}

export async function refreshStatus(): Promise<void> {
  try {
    state.status = await getAppStatus();
    notify();
  } catch {
    // Garde le dernier statut connu
  }
}

export async function refreshThemes(): Promise<string[]> {
  try {
    const entries = await vaultListDir(null);
    state.existingThemes = extractThemeNames(entries);
    notify();
  } catch {
    // Garde la liste connue
  }
  return state.existingThemes;
}

export async function refreshProposals(): Promise<void> {
  try {
    state.proposals = await listPendingProposals();
    notify();
  } catch (err) {
    showToast(`Erreur propositions : ${String(err)}`, 'error');
  }
  void refreshStatus();
}

export async function refreshConfigAndUsage(): Promise<void> {
  state.configError = null;
  const [cfgRes, usageRes] = await Promise.allSettled([getConfig(), getLlmUsage()]);
  if (cfgRes.status === 'fulfilled') {
    state.config = cfgRes.value;
  } else {
    state.configError = String(cfgRes.reason);
  }
  if (usageRes.status === 'fulfilled') {
    state.llmUsage = usageRes.value;
  }
  notify();
}

export async function refreshLlmUsage(): Promise<void> {
  try {
    state.llmUsage = await getLlmUsage();
    notify();
  } catch {
    // Ignore
  }
}

export async function triggerSyncNow(): Promise<void> {
  if (state.syncing) return;
  const ok = await confirmAction({
    title: 'Synchroniser toutes les sources ?',
    message:
      'Le stockage local sera synchronisé avec toutes les sources de stockage activées.',
    confirmLabel: 'Synchroniser',
  });
  if (!ok) return;
  state.syncing = true;
  notify();
  try {
    const report = await syncNow();
    state.conflicts = await syncListConflicts();
    notifyVaultMutated();
    const warnings = report.warnings ?? [];
    if (warnings.length > 0 || state.conflicts.length > 0) {
      state.syncStatus = 'warning';
      state.syncStatusMessage = [
        ...warnings,
        ...(state.conflicts.length > 0 ? [`${state.conflicts.length} conflit(s)`] : []),
      ].join(' · ');
    } else {
      state.syncStatus = 'ok';
      state.syncStatusMessage = `Dernière synchro : ${new Date().toLocaleTimeString('fr-FR')}`;
    }
    showToast(
      state.syncStatus === 'ok' ? 'Synchronisation terminée' : `Synchro : ${state.syncStatusMessage}`,
      state.syncStatus === 'ok' ? 'success' : 'warning',
    );
  } catch (err) {
    state.syncStatus = 'error';
    state.syncStatusMessage = String(err);
    showToast(`Erreur synchro : ${String(err)}`, 'error');
  } finally {
    state.syncing = false;
    notify();
  }
}

export function badgeForAvailability(avail: RouterAvailability | null): {
  type: 'success' | 'warning' | 'neutral';
  text: string;
} {
  switch (avail) {
    case 'primary_local_ready':
      return { type: 'success', text: 'IA : Local' };
    case 'backup_server_active':
      return { type: 'warning', text: 'IA : Externe / Backup' };
    case 'offline_or_exhausted':
      return { type: 'neutral', text: 'IA : Hors-ligne' };
    default:
      return { type: 'neutral', text: 'IA : Vérification…' };
  }
}

export async function bootstrapStore(): Promise<void> {
  if (initialized) return;
  initialized = true;

  const results = await Promise.allSettled([
    getConfig(),
    listPendingProposals(),
    vaultListDir(null),
    syncListConflicts(),
    getNativeRecorderStatus(),
    getLlmUsage(),
  ]);

  if (results[0].status === 'fulfilled') {
    state.config = results[0].value;
    state.configError = null;
  } else {
    state.configError = String(results[0].reason);
  }
  if (results[1].status === 'fulfilled') state.proposals = results[1].value;
  if (results[2].status === 'fulfilled') {
    state.existingThemes = extractThemeNames(results[2].value);
  }
  if (results[3].status === 'fulfilled') state.conflicts = results[3].value;
  if (results[4].status === 'fulfilled') {
    state.nativeVoiceSupported = results[4].value.platformSupported;
  }
  if (results[5].status === 'fulfilled') {
    state.llmUsage = results[5].value;
  }

  notify();
  void refreshStatus();
  void checkAppUpdate()
    .then((u) => {
      if (u.update_available) {
        showToast(
          `Mise à jour v${u.latest_version} disponible (Paramètres › Apparence & Voix)`,
          'success',
        );
      }
    })
    .catch(() => {
      // Vérification silencieuse : ignore si hors-ligne
    });
}
